import { Injectable, inject } from '@angular/core';

import {
  CommitFileChange,
  CommitInfo,
  FullCommit,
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
} from '../../models';
import { bytesToUtf8, isProbablyBinary } from '../../util/decode';
import { FileContent, LineBag, findRenames } from '../../util/renames';
import { GitProvider, RepoWebLinks } from '../git-provider';
import { FsLike } from './fsa-fs';
import { TreeChild, parseTree } from './git-tree';
import { LocalRepos } from './local-repos';

/** Files above this size are not decoded into the viewer. */
const MAX_FILE_SIZE_BYTES = 2_000_000;
/** How much of the files that are gone is kept to find renamed ones, in characters. */
const MAX_COMPARED_LENGTH = 50_000_000;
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
 * isomorphic-git expects Node's `Buffer` global, which browsers lack — install
 * the polyfill before the library loads. No-ops in Node (tests) where Buffer
 * already exists.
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

/** What a call into isomorphic-git needs to know about the repository. */
interface GitRepo {
  readonly fs: FsLike;
  readonly dir: string;
  readonly cache: object;
}

interface ReadCommitResult {
  oid: string;
  commit: {
    message: string;
    /** The oid of the root tree. */
    tree: string;
    parent: string[];
    author: { name: string; email: string; timestamp: number; timezoneOffset?: number };
    committer: { timestamp: number };
  };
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
  readonly tip: FullCommit;
  readonly commits: ReadonlyMap<string, FullCommit>;
  /**
   * Per commit, the paths that differ from its first parent: null for a change
   * of its own, else the parent a merge has that version from.
   */
  readonly sources: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
}

const SHA_PATTERN = /^[0-9a-f]{40}$/;

/** Joins ref and path for the commit-log cache; NUL can't occur in either. */
const CACHE_KEY_SEP = String.fromCharCode(0);
const logCacheKey = (ref: string, path: string): string => `${ref}${CACHE_KEY_SEP}${path}`;

/** How many milliseconds the page may wait for its turn, see {@link LocalGitProvider.giveTurn}. */
const MAX_WAIT = 10;

/** After how many milliseconds without a read the open folder makes way for one that was left. */
const QUIET = 100;

/** Not with a timer: a tab in the background gets those only once a second. */
const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });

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
   * What each ref named when it was first asked for, per fs. A commit made in the
   * terminal moves its branch while the folder is open: without this, the files
   * would be those of one commit and the history that of another. A folder that is
   * picked again or reconnected gets a fresh fs, and with it the refs of then.
   */
  private readonly refs = new WeakMap<FsLike, Map<string, Promise<string>>>();

  /**
   * Commit-log walks memoised per filesystem, then per `<ref>\0<path>`.
   * {@link log} can neither resume nor page — it re-walks from the tip on every
   * call. A ref keeps its commit (see {@link refs}), so the ordered
   * walk is stable and safe to reuse; a WeakMap lets it die with the fs.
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
   * the working tree), as of when the folder was opened. Repeated tree loads —
   * branch switches, the rename search's per-sha trees — skip the two FS round
   * trips per file after the first walk.
   */
  private readonly workingSizes = new WeakMap<FsLike, Map<string, number | null>>();

  /**
   * Tree entries by oid. Tree oids are content-addressed and immutable, so a
   * walk that revisits the same subtree across adjacent commits (the common
   * case) reads it once instead of re-parsing it. That holds for any folder: one
   * that is opened again, to see new commits, only has to read what is new.
   */
  private readonly treeCache = new Map<string, readonly TreeChild[]>();

  /**
   * isomorphic-git's own object cache, per fs. Without it every `readBlob`/
   * `readCommit`/`readObject` call re-reads and re-parses the packfile index
   * from scratch — and blame, trace and the Age walk issue one such call per
   * commit. The library never evicts anything from it, but objects never
   * change, and it lists the object files anew before it calls one missing. The
   * WeakMap lets the whole cache die with the fs when the folder is re-picked or
   * disconnected.
   */
  private readonly gitCaches = new WeakMap<FsLike, object>();

  /**
   * What was read to find renamed files, by blob. When a commit has moved many files, each of
   * them is compared with all that are gone, and most of the time goes into reading those.
   */
  private compared = new Map<string, LineBag | null>();

  /** See {@link leftOut}, per fs. */
  private readonly leftOutParents = new WeakMap<FsLike, ReadonlySet<string>>();

  /** Those of them that were looked for and are not there, per fs. */
  private readonly absentParents = new WeakMap<FsLike, Set<string>>();

  /** The name of the folder that was opened last, and when it was last read. */
  private opened: string | null = null;
  private openedReadAt = 0;

  /** When the page last had a turn. */
  private lastTurn = 0;

  /**
   * Comes before every read. Lets the page draw and answer clicks when it has waited for
   * long: what comes from a pack or from memory is there without a real pause, so a walk
   * through the history would freeze the page until it is done.
   *
   * That walk goes on when the reader opens another folder, for they may come back. But
   * it waits as long as the open one is being read, which has to ask the disk many small
   * questions and would wait for the walk at each of them.
   */
  private async giveTurn(fs: FsLike): Promise<void> {
    const now = performance.now();
    // By name, for a folder that is connected anew is read through another fs.
    const isLeft = () => this.opened !== null && this.repos.fsFor(this.opened) !== fs;
    if (!isLeft()) this.openedReadAt = now;
    while (isLeft() && performance.now() - this.openedReadAt < QUIET) {
      await new Promise((resolve) => setTimeout(resolve, QUIET));
    }
    if (now - this.lastTurn < MAX_WAIT) return;
    await nextTask();
    this.lastTurn = performance.now();
  }

  private gitCache(fs: FsLike): object {
    let cache = this.gitCaches.get(fs);
    if (!cache) this.gitCaches.set(fs, (cache = {}));
    return cache;
  }

  /**
   * The one way into isomorphic-git. What cannot be opened counts as missing: a
   * withdrawn permission, an unplugged drive and a pack that `git gc` has just
   * replaced all look like an object that does not exist. So a failed call is
   * repeated once with nothing remembered about the object files, and its error
   * only stands while the folder itself can be read.
   *
   * `notFound` tells what to say when the caller has asked for something by name that
   * does not exist. Any other missing object is a hole in the clone.
   */
  private async read<T>(
    fs: FsLike,
    call: (git: GitApi, repo: GitRepo) => Promise<T>,
    notFound?: () => string | Promise<string>,
  ): Promise<T> {
    const git = await loadGit();
    await this.giveTurn(fs);
    for (let repeated = false; ; repeated = true) {
      try {
        return await call(git, { fs, dir: '/', cache: this.gitCache(fs) });
      } catch (error) {
        await this.checkFolder(fs);
        const { name } = error as Error;
        if (repeated || name === 'ObjectTypeError') throw gitError(error, await notFound?.());
        const hasPackChanged = await fs.refresh?.();
        // Also when this call began with an earlier cache, for no other call is told.
        if (hasPackChanged) this.gitCaches.delete(fs);
      }
    }
  }

  /** {@link read} for branches and tags: the library passes over those it cannot read. */
  private async readRefs<T>(
    fs: FsLike,
    call: (git: GitApi, repo: GitRepo) => Promise<T>,
    notFound?: () => string,
  ): Promise<T> {
    const answer = await this.read(fs, call, notFound);
    await this.checkFolder(fs);
    return answer;
  }

  /** Rejects when the folder can no longer be read. */
  private async checkFolder(fs: FsLike): Promise<void> {
    try {
      await fs.promises.stat('/.git/HEAD');
    } catch {
      throw new RepoProviderError(
        'This folder can no longer be read: it was moved, its drive is not connected, or its permission was withdrawn. Reconnect or reload it once that is solved. If it was moved, you can then choose its new place.',
        'disconnected',
      );
    }
  }

  /** The commit (or annotated tag) that `ref` names, see {@link refs}. */
  private resolve(fs: FsLike, ref: string): Promise<string> {
    if (SHA_PATTERN.test(ref)) return Promise.resolve(ref);
    let known = this.refs.get(fs);
    if (!known) this.refs.set(fs, (known = new Map()));
    const refs = known;
    let oid = refs.get(ref);
    if (!oid) {
      oid = this.readRefs(
        fs,
        (git, repo) => git.resolveRef({ ...repo, ref }),
        () => `Ref "${ref}" was not found in this repository.`,
      );
      refs.set(ref, oid);
      oid.catch(() => refs.delete(ref));
    }
    return oid;
  }

  private async commitAt(fs: FsLike, ref: string): Promise<ReadCommitResult> {
    const oid = await this.resolve(fs, ref);
    return this.read(
      fs,
      (git, repo) => git.readCommit({ ...repo, oid }),
      () => this.noCommit(fs, oid),
    );
  }

  /** The full id of the commit whose id begins with `short`. That of a file can do so, too. */
  private async expand(fs: FsLike, short: string): Promise<string> {
    const ids = await this.read(
      fs,
      async (git, repo) => {
        try {
          return [await git.expandOid({ ...repo, oid: short })];
        } catch (error) {
          const matches = (error as { data?: { matches?: string[] } }).data?.matches;
          if (!matches) throw error;
          const objects = matches.map((oid) => git.readObject({ ...repo, oid, format: 'content' }));
          const isCommit = (await Promise.all(objects)).map(({ type }) => type === 'commit');
          return matches.filter((_, i) => isCommit[i]);
        }
      },
      () => this.noCommit(fs, short),
    );
    if (ids.length === 1) return ids[0];
    const problem = `More than one object in this repository has an id that begins with ${short}.`;
    throw new RepoProviderError(problem, 'invalid-ref');
  }

  /** What to say of a commit that is not there: a shallow clone was made without many. */
  private async noCommit(fs: FsLike, sha: string): Promise<string> {
    const commit = `Commit ${sha.slice(0, 7)}`;
    return (await this.oldestCloned(fs)).size === 0
      ? `${commit} was not found in this repository.`
      : `${commit} is not part of this shallow clone. To get the whole history, run "git fetch --unshallow" and reload the folder.`;
  }

  /**
   * {@link commitAt}, or null for a commit that a shallow clone was made without. The history
   * of every file ends at one of those, and looking for it means going through all the packs.
   * So that is done only once.
   */
  private async commitIfCloned(fs: FsLike, ref: string): Promise<ReadCommitResult | null> {
    let absent = this.absentParents.get(fs);
    if (!absent) this.absentParents.set(fs, (absent = new Set()));
    if (absent.has(ref)) return null;
    try {
      return await this.commitAt(fs, ref);
    } catch (error) {
      const missing = (error as RepoProviderError).kind === 'invalid-ref';
      if (!missing || !(await this.leftOut(fs)).has(ref)) throw error;
      absent.add(ref);
      return null;
    }
  }

  /** The commits at which a shallow clone (`git clone --depth`) ends, else none. */
  private async oldestCloned(fs: FsLike): Promise<ReadonlySet<string>> {
    const list = (await fs.promises.readFile('/.git/shallow', 'utf8').catch(() => '')) as string;
    return new Set(list.split('\n').filter((line) => line !== ''));
  }

  /**
   * The parents that the oldest commits of a shallow clone still name. The clone was
   * made without them, unless another branch brought one along.
   */
  private async leftOut(fs: FsLike): Promise<ReadonlySet<string>> {
    let parents = this.leftOutParents.get(fs);
    if (!parents) {
      const oldest = [...(await this.oldestCloned(fs))];
      const commits = await Promise.all(oldest.map((oid) => this.commitAt(fs, oid)));
      parents = new Set(commits.flatMap(({ commit }) => commit.parent));
      // No parents can also mean that the file could not be read.
      if (parents.size > 0) this.leftOutParents.set(fs, parents);
    }
    return parents;
  }

  /**
   * At most `depth` of the commits reachable from `ref`, in the order of `git log`.
   * The library's own log goes through a part of the history again whenever a commit
   * is dated before its parent, which can take forever.
   */
  private async log(fs: FsLike, ref: string, depth = Infinity): Promise<ReadCommitResult[]> {
    const oldest = await this.oldestCloned(fs);
    const open = [await this.commitAt(fs, ref)]; // by date, the newest last
    const met = new Set([open[0].oid]);
    const log: ReadCommitResult[] = [];
    for (let next = open.pop(); next; next = open.pop()) {
      log.push(next);
      if (log.length === depth) break;
      if (oldest.has(next.oid)) continue;
      for (const oid of next.commit.parent) {
        if (met.has(oid)) continue;
        met.add(oid);
        const parent = await this.read(fs, (git, repo) => git.readCommit({ ...repo, oid }));
        const date = parent.commit.committer.timestamp;
        const later = open.findIndex(({ commit }) => commit.committer.timestamp >= date);
        open.splice(later < 0 ? open.length : later, 0, parent);
      }
    }
    return log;
  }

  private async readBlob(fs: FsLike, oid: string): Promise<Uint8Array> {
    return (await this.read(fs, (git, repo) => git.readBlob({ ...repo, oid }))).blob;
  }

  /**
   * The blob at `path` below a tree, null when there is no such file. Only trees
   * that were read decide this, because the history walks take a missing file for
   * the beginning of its history.
   */
  private async blobAt(fs: FsLike, tree: string, path: string): Promise<string | null> {
    let entry: Omit<TreeChild, 'path'> | undefined = { oid: tree, type: 'tree' };
    for (const name of path.split('/')) {
      if (entry?.type !== 'tree') return null;
      entry = (await this.readTreeCached(fs, entry.oid)).find((child) => child.path === name);
    }
    return entry?.type === 'blob' ? entry.oid : null;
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
    this.opened = slug.repo; // what the store asks for first
    const branch = await this.read(fs, (git, repo) => git.currentBranch(repo));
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
  }

  async listBranches(slug: RepoSlug): Promise<RepoBranchList> {
    const names = await this.readRefs(this.fs(slug), (git, repo) => git.listBranches(repo));
    return { names, truncated: false };
  }

  async listTags(slug: RepoSlug): Promise<RepoTagList> {
    const fs = this.fs(slug);
    // listTags returns names alphabetically — useless as a recency cut
    // ("v9.9" sorts after "v10.0"). Resolve the targets (bounded for
    // pathological repos), then keep the newest-tagged commits, so the
    // chips cover the recent graph window like the hosted providers do.
    const names = await this.readRefs(fs, (git, repo) => git.listTags(repo));
    const resolvable = names.slice(0, MAX_TAG_RESOLVES);
    const resolved: { name: string; sha: string; when: number }[] = [];
    for (const name of resolvable) {
      try {
        // Reading a commit peels annotated tags; the returned oid is the commit's.
        const { oid, commit } = await this.commitAt(fs, `refs/tags/${name}`);
        resolved.push({ name, sha: oid, when: commit.author?.timestamp ?? 0 });
      } catch (error) {
        if ((error as RepoProviderError).kind === 'disconnected') throw error;
        // Git allows tagging trees and blobs, which cannot be read as a commit.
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
  }

  async getTree(slug: RepoSlug, ref: string): Promise<RepoTree> {
    const fs = this.fs(slug);
    const at = await this.commitAt(fs, ref);
    const gate = new Semaphore(TREE_WALK_CONCURRENCY);
    const entries = await this.withSizes(fs, await this.walkTree(fs, at.commit.tree, '', gate));
    await this.checkFolder(fs); // a size that could not be read looks like a deleted file
    return { entries, truncated: false, commit: at.oid };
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
        await this.giveTurn(fs);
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
    fs: FsLike,
    treeOid: string,
    prefix: string,
    gate: Semaphore,
  ): Promise<TreeEntry[]> {
    const children = await gate.run(() => this.readTreeCached(fs, treeOid));
    const parts = children.map((entry): TreeEntry[] | Promise<TreeEntry[]> => {
      const path = prefix ? `${prefix}/${entry.path}` : entry.path;
      if (entry.type === 'tree') {
        return this.walkTree(fs, entry.oid, path, gate).then((sub) => [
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
    const blob = await this.readBlob(this.fs(slug), entry.sha);
    return this.toRepoFile(entry.path, entry.sha, blob);
  }

  async getFileAtRef(slug: RepoSlug, path: string, ref: string): Promise<RepoFile> {
    const fs = this.fs(slug);
    const at = await this.commitIfCloned(fs, ref);
    if (!at) throw new RepoProviderError(await this.noCommit(fs, ref), 'not-found');
    const oid = await this.blobAt(fs, at.commit.tree, path);
    if (!oid) {
      throw new RepoProviderError(
        `"${path}" does not exist at ${ref.slice(0, 7)} — it may have been added later or deleted by this commit.`,
        'not-found',
      );
    }
    return this.toRepoFile(path, oid, await this.readBlob(fs, oid));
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
    const commits = await this.commitLog(fs, options.ref ?? 'HEAD', options.path, page * perPage);
    return commits.slice((page - 1) * perPage, page * perPage);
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
   * least doubles the depth because {@link log} cannot resume — it re-walks from the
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

    const depth = Math.max(wanted, cached ? cached.commits.length * 2 : 0);
    const commits = (await this.log(fs, ref, depth)).map(mapCommit);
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
    const start = await this.resolve(fs, ref);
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
    const walk = await this.walkWith(this.fs(slug), ref);
    let at: FullCommit | undefined = walk.commits.get(ref) ?? walk.tip;
    while (at) {
      const source = walk.sources.get(at.sha)?.get(path);
      if (source === null) return at;
      at = walk.commits.get(source ?? at.parentShas[0]);
    }
    return null;
  }

  /** A prime walk that has come across the commit `ref` names. */
  private async walkWith(fs: FsLike, ref: string): Promise<PrimedWalk> {
    const atHand = (): PrimedWalk | undefined =>
      [...(this.primedRefs.get(fs)?.values() ?? [])].find((walk) => walk.commits.has(ref));
    if (!atHand() && SHA_PATTERN.test(ref)) {
      await Promise.allSettled(this.primeRuns.get(fs)?.values() ?? []); // one of them may
    }
    return atHand() ?? this.ensurePrimed(fs, ref);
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
   * Idempotent and cached per fs+ref; safe because a ref keeps its commit
   * while the folder is open (see {@link refs}).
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
    const log = await this.log(fs, ref);
    const infos = log.map(mapCommit);
    const treeOf = new Map(log.map((entry) => [entry.oid, entry.commit.tree]));

    // The log is newest-first, so appending keeps each path's history newest-first.
    const histories = new Map<string, CommitInfo[]>();
    const sources = new Map<string, ReadonlyMap<string, string | null>>();
    for (let i = 0; i < log.length; i++) {
      const entry = log[i];
      const parents = entry.commit.parent;
      const firstParentTree = parents[0] ? (treeOf.get(parents[0]) ?? null) : null;
      const changed: TreeChange[] = [];
      await this.diffTrees(fs, firstParentTree, entry.commit.tree, '', changed);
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
          await this.diffTrees(fs, parentTree, entry.commit.tree, '', other);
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
      await this.giveTurn(fs); // a walk through known trees reads nothing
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

  /** A tree's entries, memoised by oid (see {@link treeCache}). */
  private async readTreeCached(fs: FsLike, oid: string): Promise<readonly TreeChild[]> {
    let entries = this.treeCache.get(oid);
    if (!entries) {
      entries = await this.read(fs, async (git, repo) => {
        const { object } = await git.readObject({ ...repo, oid, format: 'content' });
        return parseTree(object as Uint8Array);
      });
      this.treeCache.set(oid, entries);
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
    fs: FsLike,
    aTree: string | null,
    bTree: string | null,
    prefix: string,
    out: TreeChange[],
  ): Promise<void> {
    if (aTree === bTree) return;
    const before = new Map<string, TreeChild>();
    if (aTree) for (const e of await this.readTreeCached(fs, aTree)) before.set(e.path, e);
    const after = bTree ? await this.readTreeCached(fs, bTree) : [];

    for (const e of after) {
      const path = prefix ? `${prefix}/${e.path}` : e.path;
      const prev = before.get(e.path);
      before.delete(e.path);
      if (e.type === 'tree') {
        // A blob replaced by a directory: the old blob is gone, its files are new.
        if (prev?.type === 'blob') out.push({ path, status: 'removed', oid: prev.oid });
        await this.diffTrees(fs, prev?.type === 'tree' ? prev.oid : null, e.oid, path, out);
      } else if (e.type === 'blob') {
        if (prev?.type === 'tree') {
          // A directory replaced by a blob: its files are gone, the blob is new.
          await this.diffTrees(fs, prev.oid, null, path, out);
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
        else if (prev?.type === 'tree') await this.diffTrees(fs, prev.oid, null, path, out);
      }
    }
    // Whatever is left in `before` was removed by this commit.
    for (const e of before.values()) {
      const path = prefix ? `${prefix}/${e.path}` : e.path;
      if (e.type === 'tree') await this.diffTrees(fs, e.oid, null, path, out);
      else if (e.type === 'blob') out.push({ path, status: 'removed', oid: e.oid });
      // a removed gitlink (submodule) is likewise skipped.
    }
  }

  /** Also takes a shortened id, as the hosts do. */
  async getCommit(slug: RepoSlug, sha: string): Promise<FullCommit> {
    const fs = this.fs(slug);
    const oid = SHA_PATTERN.test(sha) ? sha : await this.expand(fs, sha);
    return mapCommit(await this.commitAt(fs, oid));
  }

  async getCommitFiles(slug: RepoSlug, sha: string, from?: string): Promise<CommitFileChange[]> {
    const fs = this.fs(slug);
    const { commit } = await this.commitAt(fs, sha);
    const parentOid = from ?? commit.parent[0];
    // Diff the two root trees with oid pruning (identical subtrees are skipped),
    // so the cost is proportional to what the commit changed — not to the whole
    // tree, as a full `git.walk` of both trees would be. This is the per-commit
    // primitive the co-change and Age walks call for every commit.
    const parent = parentOid ? await this.commitIfCloned(fs, parentOid) : null;
    const parentTree = parent?.commit.tree ?? null;
    const changes: TreeChange[] = [];
    await this.diffTrees(fs, parentTree, commit.tree, '', changes);

    const renames = await this.renamesIn(fs, changes);
    const vacated = new Set(renames.values());
    return changes
      .filter(({ path, status }) => status !== 'removed' || !vacated.has(path))
      .map(({ path, status }) => {
        const previousPath = renames.get(path);
        return previousPath ? { path, status: 'renamed', previousPath } : { path, status };
      });
  }

  async previousPath(
    slug: RepoSlug,
    path: string,
    sha: string,
    parent: string,
  ): Promise<string | null> {
    const fs = this.fs(slug);
    const before = await this.commitIfCloned(fs, parent);
    if (!before) return null;
    const { commit } = await this.commitAt(fs, sha);
    const changes: TreeChange[] = [];
    await this.diffTrees(fs, before.commit.tree, commit.tree, '', changes);
    const isOfInterest = (change: TreeChange): boolean =>
      change.status === 'removed' || change.path === path;
    const renames = await this.renamesIn(fs, changes.filter(isOfInterest), this.compared);
    let length = 0;
    for (const bag of this.compared.values()) length += bag?.size ?? 0;
    // Another one, for others may still be at work with this one.
    if (length > MAX_COMPARED_LENGTH) this.compared = new Map();
    return renames.get(path) ?? null;
  }

  /** The files that are there under a new path, each with its old one. */
  private renamesIn(
    fs: FsLike,
    changes: readonly TreeChange[],
    compared?: Map<string, LineBag | null>,
  ): Promise<ReadonlyMap<string, string>> {
    // In the order of git, which takes the first of those that are equally alike.
    const inOrder = [...changes].sort((a, b) => (a.path < b.path ? -1 : 1));
    return findRenames(
      inOrder.filter(({ status }) => status === 'removed'),
      inOrder.filter(({ status }) => status === 'added'),
      async (oid) => {
        const blob = await this.readBlob(fs, oid);
        const comparable = blob.length <= MAX_FILE_SIZE_BYTES && !isProbablyBinary(blob);
        return comparable ? bytesToUtf8(blob) : null;
      },
      compared,
    );
  }

  /** Local repositories have no web pendant. */
  webLinks(): RepoWebLinks | null {
    return null;
  }
}

/** Why git cannot give an answer, when the folder itself is fine (see `read`). */
function gitError(error: unknown, notFound?: string): RepoProviderError {
  const { name, message, data } = error as Error & { data?: { what?: string; message?: string } };
  // What is there under that name can also be something else, say, a file.
  if (notFound && (name === 'NotFoundError' || name === 'ObjectTypeError')) {
    return new RepoProviderError(notFound, 'invalid-ref');
  }
  if (name !== 'NotFoundError') {
    const reason = data?.message ?? message; // without the library's call for a bug report
    return new RepoProviderError(`This repository could not be read: ${reason}`, 'unknown');
  }
  return new RepoProviderError(
    `The git object ${data?.what?.slice(0, 7)} is missing in this folder. A partial clone (git clone --filter) leaves objects out; "git fetch --refetch --no-filter" completes it.`,
    'unknown',
  );
}

/** Those of `commits` that `start` has in its history, itself included. */
function reachableFrom(
  start: string,
  commits: ReadonlyMap<string, FullCommit>,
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

function mapCommit(result: ReadCommitResult): FullCommit {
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
