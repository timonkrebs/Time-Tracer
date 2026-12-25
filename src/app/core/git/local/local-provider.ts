import { Injectable, inject } from '@angular/core';

import {
  CommitFileChange,
  CommitInfo,
  ParsedRepoUrl,
  RepoBranchList,
  RepoFile,
  RepoMetadata,
  RepoProviderError,
  RepoSlug,
  RepoTag,
  RepoTagList,
  RepoTree,
  TreeEntry,
  toRepoProviderError,
} from '../../models';
import { bytesToUtf8, isProbablyBinary } from '../../util/decode';
import { FileContent, findRenames } from '../../util/renames';
import { GitProvider, RepoWebLinks } from '../git-provider';
import { FsLike } from './fsa-fs';
import { LocalRepos } from './local-repos';

/** Files above this size are not decoded into the viewer. */
const MAX_FILE_SIZE_BYTES = 2_000_000;
/** Parallel `stat` calls when sizing a tree — overlaps the FS metadata reads. */
const SIZE_STAT_CONCURRENCY = 48;
/** Tags returned per listing, newest-tagged commits first. */
const MAX_TAGS = 500;
/** Hard bound on tag-target resolves per listing (each is a ref resolve +
 * object read) — a guard for pathological repos, far above real tag counts. */
const MAX_TAG_RESOLVES = 2000;
/** Parallel subtree reads during a tree walk — overlaps the FS round trips
 * without flooding the File System Access queue on wide trees. */
const TREE_WALK_CONCURRENCY = 24;

/** Minimal counting semaphore: bounds concurrent reads in recursive walks. */
class Semaphore {
  private available: number;
  private readonly waiters: (() => void)[] = [];

  constructor(slots: number) {
    this.available = slots;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.available > 0) this.available--;
    else await new Promise<void>((resolve) => this.waiters.push(resolve));
    try {
      return await task();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.available++;
    }
  }
}

export type GitApi = typeof import('isomorphic-git').default;

/**
 * isomorphic-git's hashing stack (sha.js/safe-buffer) expects Node's
 * `Buffer` global, which browsers lack — install the polyfill before the
 * library loads. No-ops in Node (tests) where Buffer already exists.
 */
async function ensureBuffer(): Promise<void> {
  const g = globalThis as { Buffer?: unknown };
  if (g.Buffer) return;
  const mod = (await import('buffer')) as {
    Buffer?: unknown;
    default?: { Buffer?: unknown };
  };
  g.Buffer = mod.Buffer ?? mod.default?.Buffer;
}

/** isomorphic-git is ~300 kB — load it only when a local repo is opened. */
let gitModule: Promise<GitApi> | null = null;
export function loadGit(): Promise<GitApi> {
  gitModule ??= importGit().catch(() => {
    gitModule = null; // the next attempt may succeed
    throw new RepoProviderError(
      'The part of Time Tracer that reads local folders could not be loaded. Check your connection, then reload the page.',
      'network',
    );
  });
  return gitModule;
}

async function importGit(): Promise<GitApi> {
  await ensureBuffer();
  const m = await import('isomorphic-git');
  return (m as { default?: GitApi }).default ?? (m as unknown as GitApi);
}

interface ReadCommitResult {
  oid: string;
  commit: {
    message: string;
    parent: string[];
    author: { name: string; email: string; timestamp: number; timezoneOffset?: number };
  };
}

/** A {@link ReadCommitResult} that also carries the root tree oid `log` returns. */
interface LogCommitResult extends ReadCommitResult {
  commit: ReadCommitResult['commit'] & { tree: string };
}

/** One entry of a git tree, as returned by isomorphic-git's `readTree`. */
interface TreeChild {
  path: string;
  oid: string;
  type: 'blob' | 'tree' | 'commit';
}

/** A file that differs between two trees, with the oid it has (or last had). */
interface TreeChange extends FileContent {
  readonly status: 'added' | 'modified' | 'removed';
}

/** A memoised commit-log walk: the commits seen so far, newest first. */
interface CommitLogCache {
  readonly commits: readonly CommitInfo[];
  /** True when the walk reached the end of history (no deeper page exists). */
  readonly complete: boolean;
}

/** What the walk over the whole history of a ref has found out. */
interface PrimedWalk {
  /** The commit the ref names. */
  readonly tip: CommitInfo;
  readonly commits: ReadonlyMap<string, CommitInfo>;
  /**
   * Per commit, the paths that differ from its first parent: null for a change
   * of its own, else the parent a merge has that version from.
   */
  readonly sources: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
}

/** Joins ref and path for the commit-log cache; NUL can't occur in either. */
const CACHE_KEY_SEP = String.fromCharCode(0);
const logCacheKey = (ref: string, path: string): string => `${ref}${CACHE_KEY_SEP}${path}`;

/** Commits between macrotask yields during a prime walk — a fully cached
 * re-walk suspends only into microtasks, which would starve rendering. */
const PRIME_YIELD_INTERVAL = 1024;
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

/**
 * Reads repositories straight from a local folder (File System Access API)
 * by parsing the `.git` directory with isomorphic-git — no server, no
 * network, full history. Everything is read-only.
 */
@Injectable({ providedIn: 'root' })
export class LocalGitProvider implements GitProvider {
  readonly id = 'local';
  readonly label = 'Local folder';

  private readonly repos = inject(LocalRepos);

  /**
   * Commit-log walks memoised per filesystem, then per `<ref>\0<path>`.
   * isomorphic-git's `log` can neither resume nor page — it re-walks from the
   * tip on every call. The repo is read-only for the session, so the ordered
   * walk is stable and safe to reuse. Keying by the fs object — a re-picked or
   * reconnected folder gets a fresh one — keeps the cache from going stale; a
   * WeakMap lets it die with the fs.
   */
  private readonly logCache = new WeakMap<FsLike, Map<string, CommitLogCache>>();

  /**
   * Refs whose *every* path history has been precomputed in one pass (see
   * {@link primeHistories}), per fs. Once a ref is here, a path missing from
   * {@link logCache} has genuinely no history — no per-file walk is needed.
   */
  private readonly primedRefs = new WeakMap<FsLike, Map<string, PrimedWalk>>();

  /**
   * In-flight prime walks per fs+ref, so concurrent path-history requests —
   * a History click racing the folder-ownership scan, or blame prefetching
   * several files at once — share one full-history walk instead of each
   * starting their own.
   */
  private readonly primeRuns = new WeakMap<FsLike, Map<string, Promise<PrimedWalk>>>();

  /**
   * Working-tree `stat` sizes per fs (`path → size`, null when absent from
   * the working tree). The folder is read-only for the session, so repeated
   * tree loads — branch switches, the rename search's per-sha trees — skip
   * the two FS round trips per file after the first walk.
   */
  private readonly workingSizes = new WeakMap<FsLike, Map<string, number | null>>();

  /**
   * Tree entries by oid, per fs. Tree oids are content-addressed and immutable,
   * so a walk that revisits the same subtree across adjacent commits (the common
   * case) reads it once instead of re-parsing it. Dies with the fs via WeakMap.
   */
  private readonly treeCache = new WeakMap<FsLike, Map<string, readonly TreeChild[]>>();

  /**
   * isomorphic-git's own object cache, per fs. Without it every `readBlob`/
   * `readCommit`/`readTree`/`log` call re-reads and re-parses the packfile
   * index from scratch — and blame, trace and the Age walk issue one such call
   * per commit. The library never evicts from this cache, but everything it
   * holds is content-addressed and immutable, and the WeakMap lets the whole
   * cache die with the fs when the folder is re-picked or disconnected.
   */
  private readonly gitCaches = new WeakMap<FsLike, object>();

  private gitCache(fs: FsLike): object {
    let cache = this.gitCaches.get(fs);
    if (!cache) this.gitCaches.set(fs, (cache = {}));
    return cache;
  }

  /** Local repos are opened via the folder picker, never via URL input. */
  canHandle(): boolean {
    return false;
  }

  parseUrl(): ParsedRepoUrl | null {
    return null;
  }

  private fs(slug: RepoSlug): FsLike {
    return this.repos.fsFor(slug.repo);
  }

  sourceOf(slug: RepoSlug): object | null {
    return this.repos.isConnected(slug.repo) ? this.fs(slug) : null;
  }

  async getMetadata(slug: RepoSlug): Promise<RepoMetadata> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const branch = await git.currentBranch({ fs, dir: '/', fullname: false });
      return {
        owner: 'local',
        name: slug.repo,
        fullName: slug.repo,
        description: null,
        defaultBranch: branch ?? 'HEAD',
        htmlUrl: '',
        starCount: 0,
        isFork: false,
      };
    } catch (error) {
      throw this.mapError(error, 'Could not read the local repository.');
    }
  }

  async listBranches(slug: RepoSlug): Promise<RepoBranchList> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const names = await git.listBranches({ fs, dir: '/' });
      return { names, truncated: false };
    } catch (error) {
      throw this.mapError(error, 'Could not read the branches of the local repository.');
    }
  }

  async listTags(slug: RepoSlug): Promise<RepoTagList> {
    const fs = this.fs(slug);
    const cache = this.gitCache(fs);
    try {
      const git = await loadGit();
      // listTags returns names alphabetically — useless as a recency cut
      // ("v9.9" sorts after "v10.0"). Resolve the targets (bounded for
      // pathological repos), then keep the newest-tagged commits, so the
      // chips cover the recent graph window like the hosted providers do.
      const names = await git.listTags({ fs, dir: '/' });
      const resolvable = names.slice(0, MAX_TAG_RESOLVES);
      const resolved: { name: string; sha: string; when: number }[] = [];
      for (const name of resolvable) {
        try {
          const oid = await git.resolveRef({ fs, dir: '/', ref: `refs/tags/${name}` });
          // readCommit peels annotated tags; the returned oid is the commit's.
          const { oid: commitOid, commit } = await git.readCommit({ fs, dir: '/', oid, cache });
          resolved.push({ name, sha: commitOid, when: commit.author?.timestamp ?? 0 });
        } catch {
          // Git allows tagging trees and blobs; readCommit rejects those.
          // A non-commit (or broken) tag has no place on a commit graph —
          // skip it instead of losing every other tag with it.
        }
      }
      resolved.sort((a, b) => b.when - a.when);
      const tags: RepoTag[] = resolved.slice(0, MAX_TAGS).map(({ name, sha }) => ({ name, sha }));
      return {
        tags,
        truncated: names.length > resolvable.length || resolved.length > tags.length,
      };
    } catch (error) {
      throw this.mapError(error, 'Could not read the tags of the local repository.');
    }
  }

  async getTree(slug: RepoSlug, ref: string): Promise<RepoTree> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const commitOid = await git.resolveRef({ fs, dir: '/', ref });
      const { commit } = await git.readCommit({
        fs,
        dir: '/',
        oid: commitOid,
        cache: this.gitCache(fs),
      });
      const gate = new Semaphore(TREE_WALK_CONCURRENCY);
      const entries = await this.walkTree(git, fs, commit.tree, '', gate);
      return { entries: await this.withSizes(fs, entries), truncated: false };
    } catch (error) {
      throw this.mapError(error, `Ref "${ref}" was not found in this repository.`, 'invalid-ref');
    }
  }

  /**
   * Fills in file sizes by statting the working tree. isomorphic-git's tree
   * walk yields no blob size (unlike the hosted providers, whose tree APIs
   * include it), so the treemap rectangles and the Insights size filter would
   * otherwise have nothing to scale by. A working-tree `stat` is cheap metadata
   * — no blob inflation — and reflects the checked-out files; entries absent
   * from the working tree (e.g. when viewing a ref other than the checkout)
   * keep an undefined size. Bounded concurrency overlaps the FS reads, and
   * results are memoised per fs ({@link workingSizes}) so only paths never
   * statted before pay a round trip.
   */
  private async withSizes(
    fs: FsLike,
    entries: readonly TreeEntry[],
  ): Promise<readonly TreeEntry[]> {
    const files = entries.filter((entry) => entry.kind === 'file');
    if (files.length === 0) return entries;
    let cached = this.workingSizes.get(fs);
    if (!cached) this.workingSizes.set(fs, (cached = new Map()));
    const sizes = cached;
    const pending = files.filter((entry) => !sizes.has(entry.path));
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < pending.length) {
        const entry = pending[next++];
        try {
          const stat = await fs.promises.stat(entry.path);
          sizes.set(entry.path, stat.isFile() ? stat.size : null);
        } catch {
          // Not in the working tree — remembered so it isn't re-asked.
          sizes.set(entry.path, null);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SIZE_STAT_CONCURRENCY, pending.length) }, worker),
    );
    return entries.map((entry) => {
      if (entry.kind !== 'file') return entry;
      const size = sizes.get(entry.path);
      return size == null ? entry : { ...entry, size };
    });
  }

  /**
   * Recursive tree walk in depth-first order. Sibling subtrees load
   * concurrently — a cold walk is bound by FS round trips, not CPU — but the
   * shared `gate` caps how many tree reads are in flight, so a wide monorepo
   * cannot flood the File System Access queue. Blob entries are assembled
   * synchronously (no promise per file), and each level's results keep their
   * order, so the listing stays deterministic. Trees go through
   * {@link readTreeCached}: the same subtrees back the commit-diff walks, so a
   * later prime/rename search reuses them for free.
   */
  private async walkTree(
    git: GitApi,
    fs: FsLike,
    treeOid: string,
    prefix: string,
    gate: Semaphore,
  ): Promise<TreeEntry[]> {
    const children = await gate.run(() => this.readTreeCached(git, fs, treeOid));
    const parts = children.map((entry): TreeEntry[] | Promise<TreeEntry[]> => {
      const path = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === 'tree') {
        return this.walkTree(git, fs, entry.oid, path, gate).then((sub) => [
          { path, name: entry.path, kind: 'dir', sha: entry.oid },
          ...sub,
        ]);
      }
      const kind: TreeEntry['kind'] = entry.type === 'blob' ? 'file' : 'submodule';
      return [{ path, name: entry.path, kind, sha: entry.oid }];
    });
    return (await Promise.all(parts)).flat();
  }

  async getFile(slug: RepoSlug, entry: TreeEntry): Promise<RepoFile> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const { blob } = await git.readBlob({
        fs,
        dir: '/',
        oid: entry.sha,
        cache: this.gitCache(fs),
      });
      return this.toRepoFile(entry.path, entry.sha, blob);
    } catch (error) {
      throw this.mapError(error, `File "${entry.path}" was not found.`);
    }
  }

  async getFileAtRef(slug: RepoSlug, path: string, ref: string): Promise<RepoFile> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const commitOid = await git.resolveRef({ fs, dir: '/', ref });
      const { blob, oid } = await git.readBlob({
        fs,
        dir: '/',
        oid: commitOid,
        filepath: path,
        cache: this.gitCache(fs),
      });
      return this.toRepoFile(path, oid, blob);
    } catch (error) {
      throw this.mapError(
        error,
        `"${path}" does not exist at ${ref.slice(0, 7)} — it may have been added later or deleted by this commit.`,
      );
    }
  }

  private toRepoFile(path: string, sha: string, blob: Uint8Array): RepoFile {
    if (blob.length > MAX_FILE_SIZE_BYTES) {
      return { kind: 'too-large', path, sha, size: blob.length };
    }
    if (isProbablyBinary(blob)) {
      return { kind: 'binary', path, sha, size: blob.length };
    }
    return { kind: 'text', path, sha, size: blob.length, text: bytesToUtf8(blob) };
  }

  async listCommits(
    slug: RepoSlug,
    options: { ref?: string; path?: string; perPage?: number; page?: number } = {},
  ): Promise<CommitInfo[]> {
    const fs = this.fs(slug);
    const perPage = options.perPage ?? 30;
    const page = options.page ?? 1;
    try {
      const commits = await this.commitLog(fs, options.ref ?? 'HEAD', options.path, page * perPage);
      return commits.slice((page - 1) * perPage, page * perPage);
    } catch (error) {
      throw this.mapError(error, 'No commit history found for this ref or path.');
    }
  }

  /**
   * At least `wanted` commits reachable from `ref` (optionally only those that
   * touched `path`), newest first, memoised per fs so repeated paging never
   * re-walks.
   *
   * A path filter has no shallow form — any answer requires walking the full
   * history. isomorphic-git's own `log({ filepath })` does that walk *and*
   * re-resolves the file's path from the root tree for every commit visited,
   * once per file asked about. The one-pass prime walk ({@link primeHistories})
   * answers the same question for *every* path at once, for about the price
   * isomorphic-git charges for a single file — so the first path history primes
   * the ref and every later one (and every later page) is a cache slice.
   *
   * An unfiltered walk grows the cached prefix on demand; each extension at
   * least doubles the depth because `log` cannot resume — it re-walks from the
   * tip on every call, and per-page growth would make paging the whole history
   * (the Age and co-change walks) quadratic in commits.
   */
  private async commitLog(
    fs: FsLike,
    ref: string,
    path: string | undefined,
    wanted: number,
  ): Promise<readonly CommitInfo[]> {
    let perFs = this.logCache.get(fs);
    if (!perFs) {
      perFs = new Map();
      this.logCache.set(fs, perFs);
    }
    const key = logCacheKey(ref, path ?? '');
    const cached = perFs.get(key);
    if (cached && (cached.complete || cached.commits.length >= wanted)) {
      return cached.commits;
    }

    if (path) {
      let history = await this.historyWithin(fs, ref, path);
      if (!history) {
        await this.ensurePrimed(fs, ref);
        // After the prime every touched path is cached; a miss is truly empty.
        history = perFs.get(key)?.commits ?? [];
      }
      perFs.set(key, { commits: history, complete: true });
      return history;
    }

    const git = await loadGit();
    const depth = Math.max(wanted, cached ? cached.commits.length * 2 : 0);
    const log = (await git.log({
      fs,
      dir: '/',
      ref,
      cache: this.gitCache(fs),
      depth,
    })) as ReadCommitResult[];
    const commits = log.map(mapCommit);
    perFs.set(key, { commits, complete: commits.length < depth });
    return commits;
  }

  /**
   * A path's history from `ref`, taken from an already primed ref that has `ref`
   * in its own history (a file followed to before its rename, an older tag);
   * null when there is none. Whether a commit is part of a path's history does
   * not depend on where the walk started, so nothing has to be walked again.
   */
  private async historyWithin(
    fs: FsLike,
    ref: string,
    path: string,
  ): Promise<readonly CommitInfo[] | null> {
    const logs = this.logCache.get(fs);
    const primed = this.primedRefs.get(fs);
    if (!logs || !primed) return null;
    const git = await loadGit();
    const start = await git.resolveRef({ fs, dir: '/', ref });
    for (const [tip, walk] of primed) {
      const reachable = reachableFrom(start, walk.commits);
      if (reachable.size === 0) continue;
      const history = logs.get(logCacheKey(tip, path))?.commits ?? [];
      return history.filter(({ sha }) => reachable.has(sha));
    }
    return null;
  }

  /**
   * The newest entry of a path's history need not be what `ref` has: it can be
   * an edit that a merge discarded, or that two branches made alike.
   */
  async lastChange(slug: RepoSlug, path: string, ref: string): Promise<CommitInfo | null> {
    try {
      const walk = await this.walkWith(this.fs(slug), ref);
      let at: CommitInfo | undefined = walk.commits.get(ref) ?? walk.tip;
      while (at) {
        const source = walk.sources.get(at.sha)?.get(path);
        if (source === null) return at;
        at = walk.commits.get(source ?? at.parentShas[0]);
      }
      return null;
    } catch (error) {
      throw this.mapError(error, 'No commit history found for this ref or path.');
    }
  }

  /** A prime walk that has come across the commit `ref` names. */
  private async walkWith(fs: FsLike, ref: string): Promise<PrimedWalk> {
    for (const walk of this.primedRefs.get(fs)?.values() ?? []) {
      if (walk.commits.has(ref)) return walk;
    }
    return this.ensurePrimed(fs, ref);
  }

  /**
   * Precomputes the full commit history of *every* path reachable from `ref` in
   * a single walk, then serves all later `listCommits({ path })` calls from the
   * cache. isomorphic-git's per-path `log` re-walks the whole repository for
   * each file — an O(files × commits) storm for bulk consumers like the folder
   * ownership scan, and a full-history walk per file even for a single History
   * click. Here the history is walked once and each commit is diffed against
   * its parents with oid-pruned tree comparison (identical subtrees are
   * skipped), so the cost is ~O(commits + changes) for the entire repository.
   * Path histories follow `git log --full-history -- <path>` semantics: a
   * commit (merges included) is part of a path's history exactly when the
   * path differs from every parent. Git's *default* mode would additionally
   * prune a side branch whose edit a merge discarded — that pruning needs
   * per-path graph state and would forfeit the one-pass walk, and the
   * discarded edit is still a real version of the file worth travelling to.
   * Idempotent and cached per fs+ref; safe because the repo is read-only for
   * the session.
   */
  async primeHistories(slug: RepoSlug, ref: string): Promise<void> {
    await this.ensurePrimed(this.fs(slug), ref);
  }

  /** The prime walk for fs+ref, started at most once and shared by concurrent
   * callers; a failed walk clears its slot so a retry can walk again. */
  private ensurePrimed(fs: FsLike, ref: string): Promise<PrimedWalk> {
    const done = this.primedRefs.get(fs)?.get(ref);
    if (done) return Promise.resolve(done);
    let perFs = this.primeRuns.get(fs);
    if (!perFs) this.primeRuns.set(fs, (perFs = new Map()));
    const runs = perFs;
    let run = runs.get(ref);
    if (!run) {
      run = this.primeAllHistories(fs, ref).finally(() => runs.delete(ref));
      runs.set(ref, run);
    }
    return run;
  }

  private async primeAllHistories(fs: FsLike, ref: string): Promise<PrimedWalk> {
    const git = await loadGit();
    const log = (await git.log({
      fs,
      dir: '/',
      ref,
      cache: this.gitCache(fs),
    })) as LogCommitResult[];
    const infos = log.map(mapCommit);
    const treeOf = new Map(log.map((entry) => [entry.oid, entry.commit.tree]));
    const readTree = (oid: string): Promise<readonly TreeChild[]> =>
      this.readTreeCached(git, fs, oid);

    // The log is newest-first, so appending keeps each path's history newest-first.
    const histories = new Map<string, CommitInfo[]>();
    const sources = new Map<string, ReadonlyMap<string, string | null>>();
    for (let i = 0; i < log.length; i++) {
      const entry = log[i];
      const parents = entry.commit.parent;
      const firstParentTree = parents[0] ? (treeOf.get(parents[0]) ?? null) : null;
      const changed: TreeChange[] = [];
      await this.diffTrees(readTree, firstParentTree, entry.commit.tree, '', changed);
      let touched: readonly TreeChange[] = changed;
      const sourceOf = new Map<string, string | null>(changed.map(({ path }) => [path, null]));
      if (changed.length > 0) sources.set(entry.oid, sourceOf);
      if (parents.length > 1 && changed.length > 0) {
        // `--full-history` parent simplification: a merge belongs to a path's
        // history only when the path differs from EVERY parent. A change
        // arriving unmodified from a side branch is that branch's own
        // commit's, not the merge's.
        const keep = new Map(changed.map((change) => [change.path, change]));
        for (let p = 1; p < parents.length && keep.size > 0; p++) {
          const parentTree = treeOf.get(parents[p]) ?? null;
          const other: TreeChange[] = [];
          await this.diffTrees(readTree, parentTree, entry.commit.tree, '', other);
          const differing = new Set(other.map((change) => change.path));
          for (const path of keep.keys()) {
            if (differing.has(path)) continue;
            keep.delete(path);
            sourceOf.set(path, parents[p]);
          }
        }
        touched = [...keep.values()];
      }
      for (const change of touched) {
        let arr = histories.get(change.path);
        if (!arr) histories.set(change.path, (arr = []));
        arr.push(infos[i]);
      }
      if (i % PRIME_YIELD_INTERVAL === PRIME_YIELD_INTERVAL - 1) await yieldToEventLoop();
    }

    let perFs = this.logCache.get(fs);
    if (!perFs) {
      perFs = new Map();
      this.logCache.set(fs, perFs);
    }
    // The walk visited every reachable commit, so the *unfiltered* log is now
    // complete too — the Age/co-change history read becomes a cache slice.
    perFs.set(logCacheKey(ref, ''), { commits: infos, complete: true });
    for (const [p, commits] of histories) {
      perFs.set(logCacheKey(ref, p), { commits, complete: true });
    }
    let primed = this.primedRefs.get(fs);
    if (!primed) this.primedRefs.set(fs, (primed = new Map()));
    const commits = new Map(infos.map((commit) => [commit.sha, commit]));
    const walk: PrimedWalk = { tip: infos[0], commits, sources };
    primed.set(ref, walk);
    return walk;
  }

  /** A tree's entries, memoised per fs+oid (see {@link treeCache}). */
  private async readTreeCached(
    git: GitApi,
    fs: FsLike,
    oid: string,
  ): Promise<readonly TreeChild[]> {
    let perFs = this.treeCache.get(fs);
    if (!perFs) this.treeCache.set(fs, (perFs = new Map()));
    let entries = perFs.get(oid);
    if (!entries) {
      entries = (await git.readTree({ fs, dir: '/', oid, cache: this.gitCache(fs) }))
        .tree as TreeChild[];
      perFs.set(oid, entries);
    }
    return entries;
  }

  /**
   * Collects the file changes between two trees (a commit vs its parent),
   * recursing only into subtrees whose oids differ — identical subtrees are
   * pruned, so the work is proportional to what changed, not to the tree size.
   * A null tree means "absent" (root commit, or an added/removed subtree).
   */
  private async diffTrees(
    readTree: (oid: string) => Promise<readonly TreeChild[]>,
    aTree: string | null,
    bTree: string | null,
    prefix: string,
    out: TreeChange[],
  ): Promise<void> {
    if (aTree === bTree) return;
    const before = new Map<string, TreeChild>();
    if (aTree) for (const e of await readTree(aTree)) before.set(e.path, e);
    const after = bTree ? await readTree(bTree) : [];

    for (const e of after) {
      const path = prefix ? `${prefix}/${e.path}` : e.path;
      const prev = before.get(e.path);
      before.delete(e.path);
      if (e.type === 'tree') {
        // A blob replaced by a directory: the old blob is gone, its files are new.
        if (prev?.type === 'blob') out.push({ path, status: 'removed', oid: prev.oid });
        await this.diffTrees(readTree, prev?.type === 'tree' ? prev.oid : null, e.oid, path, out);
      } else if (e.type === 'blob') {
        if (prev?.type === 'tree') {
          // A directory replaced by a blob: its files are gone, the blob is new.
          await this.diffTrees(readTree, prev.oid, null, path, out);
          out.push({ path, status: 'added', oid: e.oid });
        } else if (!prev || prev.type !== 'blob') {
          out.push({ path, status: 'added', oid: e.oid }); // new blob (or a gitlink turned into a file)
        } else if (prev.oid !== e.oid) {
          out.push({ path, status: 'modified', oid: e.oid });
        }
      } else {
        // `e` is a gitlink (submodule): not a tracked file itself, so it is never
        // emitted. But if it replaced a tracked blob or directory, that prior
        // content is gone — still record its removal.
        if (prev?.type === 'blob') out.push({ path, status: 'removed', oid: prev.oid });
        else if (prev?.type === 'tree') await this.diffTrees(readTree, prev.oid, null, path, out);
      }
    }
    // Whatever is left in `before` was removed by this commit.
    for (const e of before.values()) {
      const path = prefix ? `${prefix}/${e.path}` : e.path;
      if (e.type === 'tree') await this.diffTrees(readTree, e.oid, null, path, out);
      else if (e.type === 'blob') out.push({ path, status: 'removed', oid: e.oid });
      // a removed gitlink (submodule) is likewise skipped.
    }
  }

  async getCommit(slug: RepoSlug, sha: string): Promise<CommitInfo> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const result = (await git.readCommit({
        fs,
        dir: '/',
        oid: sha,
        cache: this.gitCache(fs),
      })) as ReadCommitResult;
      return mapCommit(result);
    } catch (error) {
      throw this.mapError(error, `Commit ${sha.slice(0, 7)} was not found in this repository.`);
    }
  }

  async getCommitFiles(slug: RepoSlug, sha: string): Promise<CommitFileChange[]> {
    const fs = this.fs(slug);
    try {
      const git = await loadGit();
      const cache = this.gitCache(fs);
      const { commit } = await git.readCommit({ fs, dir: '/', oid: sha, cache });
      const parentOid = commit.parent[0];
      // Diff the two root trees with oid pruning (identical subtrees are skipped),
      // so the cost is proportional to what the commit changed — not to the whole
      // tree, as a full `git.walk` of both trees would be. This is the per-commit
      // primitive the co-change and Age walks call for every commit.
      const parentTree = parentOid
        ? (await git.readCommit({ fs, dir: '/', oid: parentOid, cache })).commit.tree
        : null;
      const readTree = (oid: string): Promise<readonly TreeChild[]> =>
        this.readTreeCached(git, fs, oid);
      const changes: TreeChange[] = [];
      await this.diffTrees(readTree, parentTree, commit.tree, '', changes);

      const renames = await findRenames(
        changes.filter(({ status }) => status === 'removed'),
        changes.filter(({ status }) => status === 'added'),
        async (oid) => {
          const { blob } = await git.readBlob({ fs, dir: '/', oid, cache });
          const comparable = blob.length <= MAX_FILE_SIZE_BYTES && !isProbablyBinary(blob);
          return comparable ? bytesToUtf8(blob) : null;
        },
      );
      const vacated = new Set(renames.values());
      return changes
        .filter(({ path, status }) => status !== 'removed' || !vacated.has(path))
        .map(({ path, status }) => {
          const previousPath = renames.get(path);
          return previousPath ? { path, status: 'renamed', previousPath } : { path, status };
        });
    } catch (error) {
      throw this.mapError(error, `Commit ${sha.slice(0, 7)} was not found in this repository.`);
    }
  }

  /** Local repositories have no web pendant. */
  webLinks(): RepoWebLinks | null {
    return null;
  }

  private mapError(
    error: unknown,
    notFoundMessage: string,
    notFoundKind: 'not-found' | 'invalid-ref' = 'not-found',
  ): RepoProviderError {
    if (error instanceof RepoProviderError) return error;
    const name = (error as { code?: string; name?: string }).name ?? '';
    if (name === 'NotFoundError' || name === 'ResolveRefError') {
      return new RepoProviderError(notFoundMessage, notFoundKind);
    }
    return toRepoProviderError(error);
  }
}

/** Those of `commits` that `start` has in its history, itself included. */
function reachableFrom(
  start: string,
  commits: ReadonlyMap<string, CommitInfo>,
): ReadonlySet<string> {
  const reachable = new Set<string>();
  const open = [start];
  while (open.length > 0) {
    const sha = open.pop()!;
    const commit = commits.get(sha);
    if (!commit || reachable.has(sha)) continue;
    reachable.add(sha);
    open.push(...commit.parentShas);
  }
  return reachable;
}

function mapCommit(result: ReadCommitResult): CommitInfo {
  const message = result.commit.message;
  return {
    sha: result.oid,
    message,
    summary: message.split('\n', 1)[0],
    authorName: result.commit.author.name,
    authorEmail: result.commit.author.email || null,
    authoredAt: authorTime(result.commit.author.timestamp, result.commit.author.timezoneOffset),
    htmlUrl: '',
    parentShas: result.commit.parent,
  };
}

/**
 * A git author time as ISO 8601 in the author's own UTC offset, e.g.
 * `2026-07-01T17:30:00+02:00`, so the wall-clock analyses (punch card, work
 * rhythm) see the hour the author worked rather than the UTC hour
 * `toISOString()` would write. isomorphic-git reports the offset the way
 * `Date#getTimezoneOffset` does: minutes from local time to UTC, so a
 * `+0200` commit carries -120.
 */
export function authorTime(timestamp: number, timezoneOffset = 0): string {
  if (!Number.isFinite(timestamp)) return '';
  const offset = Number.isFinite(timezoneOffset) ? -timezoneOffset : 0;
  const local = new Date((timestamp + offset * 60) * 1000).toISOString().slice(0, 19);
  const abs = Math.abs(offset);
  const hours = String(Math.floor(abs / 60)).padStart(2, '0');
  const minutes = String(abs % 60).padStart(2, '0');
  return `${local}${offset < 0 ? '-' : '+'}${hours}:${minutes}`;
}
