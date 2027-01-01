import { GitProvider } from '../git/git-provider';
import {
  CommitFileChange,
  CommitInfo,
  FullCommit,
  RepoFile,
  RepoSlug,
  TreeEntry,
  isFull,
} from '../models';
import { isRemoval, renamedFrom } from '../util/history-dataset';
import { shortSha } from '../util/relative-time';
import { findRenames, stemOf } from '../util/renames';
import { HistoryLoader, PathHistory } from './history-loader';

/** A file as a commit has made it. */
export interface FileVersion {
  readonly path: string;
  readonly text: string;
  /** The last commit up to there that changed the file. */
  readonly maker: CommitInfo;
}

/** A version that another one was made from. */
export interface EarlierVersion {
  readonly path: string;
  readonly text: string;
  /** Whether the first parent has it, which the changes of a commit are compared with. */
  readonly isFirst: boolean;
  /** Looks up who made it; null when nobody can say. */
  readonly maker: () => Promise<CommitInfo | null>;
}

/** A version that comes later, which may have another name. */
export interface LaterVersion {
  /** The commit that made it, null for the current one. */
  readonly sha: string | null;
  readonly path: string;
  /** The name before, to compare with, if this commit has changed it. */
  readonly base?: string;
}

/** That there may be such a version, and why it cannot be had, for the reader. */
export interface UnknownVersion {
  readonly unknown: string;
}

export const NO_MAKER: UnknownVersion = {
  unknown: 'The host does not say which commit made an older version of this file.',
};
const TOO_LARGE: UnknownVersion = {
  unknown: 'An older version of this file is too large to be read here.',
};

/** Where the past of files is read from. Whatever cannot be had rejects. */
export interface PastSource {
  readonly histories: HistoryLoader;
  readonly repo: () => { slug: RepoSlug; provider: GitProvider };
  /** The name of the snapshot on screen. */
  readonly ref: () => string | null;
  readonly commit: (sha: string) => Promise<FullCommit>;
  /** The same commit with its parents, if those are known by now. */
  readonly known: (commit: CommitInfo) => CommitInfo;
  /** The file as a commit has it, null when it has none at that path. */
  readonly file: (path: string, sha: string) => Promise<RepoFile | null>;
  /** What the commit has changed, compared with its first parent or the one that is given. */
  readonly changes: (sha: string, parent?: string) => Promise<readonly CommitFileChange[]>;
  /** All files at a commit, null when the host leaves some of them out. */
  readonly tree: (sha: string) => Promise<readonly TreeEntry[] | null>;
}

/** Files that are compared at most to find out which of them has moved. */
const MAX_COMPARED = 20;

/**
 * Hosts cut long lists of changes at a round number, mostly without saying so: GitHub's
 * comparisons at 300, Bitbucket Server at 1,000. From this length on, one that ends at a
 * round number may not be complete.
 */
const SHORTEST_CUT = 300;

/**
 * To find renames, a host compares each file that a commit has added with each that it has
 * removed, unless there are too many: for Azure DevOps about 1,000 files and folders in all,
 * for Git 160,000 pairs (a million since 2021). With up to this many files it surely has.
 * Those that only moved do not count, for they are found first.
 */
const SURELY_COMPARED = 400;

/** Whether somebody still waits for the answer. */
type Wanted = () => boolean;

/**
 * The past of single files: who made a version, and which versions that one was made
 * from, under whatever name. Blame and traces find their way with it.
 */
export class FilePast {
  /** Where files go on under a new name, by the commit before and the name there. */
  private readonly renamed = new Map<string, LaterVersion>();

  constructor(private readonly source: PastSource) {}

  /**
   * Where the file goes on under a new name after `sha`, which has made the last version at
   * `path` or taken it away: with that very commit or with a merge. That is known once
   * {@link before} has come across it. Not every host lists it.
   */
  renamedTo(path: string, sha: string): LaterVersion | undefined {
    return this.renamed.get(`${sha} ${path}`);
  }

  clear(): void {
    this.renamed.clear();
  }

  /**
   * The commit that made the version `path` has at `ref` (see {@link GitProvider.lastChange}).
   * Neither the next entry of the path's listing nor the next with the same content will do:
   * with parallel branches it can be another branch's, which `ref` does not have in its
   * history. Null when there is none.
   */
  async maker(path: string, ref: string): Promise<CommitInfo | null> {
    const { slug, provider } = this.source.repo();
    if (provider.lastChange) return provider.lastChange(slug, path, ref);
    if (provider.namesMaker) {
      const file = await this.source.file(path, ref); // most often it was read already
      if (file?.maker) return this.source.commit(file.maker);
    }
    const listed = this.listed(path, ref);
    if (listed) return listed;
    const { commits } = await this.listing(path, ref === this.source.ref() ? null : ref);
    return commits[0] ?? null;
  }

  /**
   * The versions that `version` was made from: one for each parent of its maker that has
   * the file, in the order of the parents. On a host each is a request or more, so whoever
   * has found what they look for should not ask for the next one. Ends early, asking for
   * nothing more, once nobody waits for it.
   */
  async *before(
    { path, text, maker }: FileVersion,
    wanted: Wanted,
  ): AsyncGenerator<EarlierVersion | UnknownVersion> {
    const commit = isFull(maker) ? maker : await this.source.commit(maker.sha);
    const found: (EarlierVersion | UnknownVersion)[] = [];
    for (const parent of commit.parentShas) {
      const earlier = wanted() ? await this.earlier(path, commit, parent, wanted) : null;
      if (earlier && this.isHost()) yield earlier;
      else if (earlier) found.push(earlier);
    }
    // Like git: whoever has the very same content is where all of it comes from.
    const same = found.find((earlier) => 'text' in earlier && earlier.text === text);
    yield* same ? [same] : found;
  }

  /** What `commit` found at its `parent` for the file it has at `path`. */
  private async earlier(
    path: string,
    commit: FullCommit,
    parent: string,
    wanted: Wanted,
  ): Promise<EarlierVersion | UnknownVersion | null> {
    const isInLine = this.isHost() && commit.parentShas.length === 1;
    const last = isInLine ? await this.previous(path, commit, parent, wanted) : undefined;
    if (!wanted()) return null;
    // Null: with this commit the path begins.
    const file = last === null ? null : await this.source.file(path, last?.sha ?? parent);
    const isFirst = parent === commit.parentShas[0];
    if (file) {
      return earlierVersion(path, file, isFirst, async () => last ?? this.maker(path, parent));
    }
    if (!wanted()) return null;
    const { slug, provider } = this.source.repo();
    const name = provider.previousPath
      ? await provider.previousPath(slug, path, commit.sha, parent)
      : await this.previousName(path, commit, parent, wanted);
    if (name === undefined) {
      return {
        unknown: `Commit ${shortSha(commit.sha)} has changed so many files that the host does not say what this one was called before.`,
      };
    }
    if (name === null || !wanted()) return null;
    const next = { sha: commit.sha, path, ...(isFirst && { base: name }) };
    this.renamed.set(`${commit.sha} ${name}`, next);
    const moved = await this.source.file(name, parent);
    if (!moved) return null;
    return earlierVersion(name, moved, isFirst, async () => {
      const maker = await this.maker(name, parent);
      if (maker) this.renamed.set(`${maker.sha} ${name}`, next);
      return maker;
    });
  }

  /**
   * On a host, the commit that made the version before that of `commit`, which has only one
   * `parent`; null when there is none, for the path begins there. A host lists a path like
   * `git log <start> -- <path>`, passing over what made no difference. Up to the first merge
   * in it, such a listing is a single line, in which each commit has changed the version of
   * the next one. Behind a merge the branches are mixed; from there on, it takes a listing
   * that starts at the commit itself. Undefined when the host has none, and when it says who
   * made the version of the parent along with that.
   */
  private async previous(
    path: string,
    { sha }: FullCommit,
    parent: string,
    wanted: Wanted,
  ): Promise<CommitInfo | null | undefined> {
    const { histories } = this.source;
    const isInLine = ({ commits }: PathHistory): boolean => {
      const place = commits.findIndex((entry) => entry.sha === sha);
      const newer = commits.slice(0, Math.max(place, 0)).map(this.source.known);
      return place !== -1 && newer.every(({ parentShas }) => parentShas?.length === 1);
    };
    const inLine = histories.listings(path).find(([, listing]) => isInLine(listing));
    if (this.source.repo().provider.namesMaker) {
      const isLast = inLine && !inLine[1].hasMore && inLine[1].commits.at(-1)?.sha === sha;
      return isLast ? null : undefined;
    }
    const listed = this.listed(path, parent);
    if (listed) return listed; // it has changed the file, so it made the version it has
    const start = inLine ? inLine[0] : sha;
    let history = await this.listing(path, start);
    if (!isInLine(history)) return undefined;
    const next = history.commits.findIndex((entry) => entry.sha === sha) + 1;
    while (next >= history.commits.length && history.hasMore && wanted()) {
      history = await histories.loadMore(path, start);
      if (history.error) throw history.error;
    }
    return history.commits[next] ?? null;
  }

  /**
   * On a host, the path that the file at `path` in the commit had at a `parent` which seems
   * to have none there; null when it has not been there at all, undefined when that cannot
   * be told. The commit has changed the path, so a list without it is not complete. Naming
   * the parent helps with some hosts, as it takes another list.
   */
  private async previousName(
    path: string,
    { sha, parentShas }: FullCommit,
    parent: string,
    wanted: Wanted,
  ): Promise<string | null | undefined> {
    const name = stemOf(path);
    let isNew = false;
    for (const from of parent === parentShas[0] ? [undefined, parent] : [parent]) {
      const changes = await this.source.changes(sha, from);
      if (!wanted()) return null;
      const change = changes.find((entry) => entry.path === path);
      if (!change) continue;
      // Older GitLab servers list no merges, not even the one that a path begins with.
      if (change.status === 'modified') return path;
      const known = renamedFrom(change);
      if (known !== null) return known;
      const gone = changes.filter((entry) => isRemoval(entry) && stemOf(entry.path) === name);
      if (isCompared(changes)) {
        // So it is new. Only where several were made from one that is gone, Azure names the
        // source of one of them, and lists it as gone as well.
        const sources = new Set(changes.map(renamedFrom));
        const shared = gone.filter((entry) => sources.has(entry.path));
        return (await this.likest(path, sha, shared, parent)) ?? null;
      }
      const source = await this.likest(path, sha, gone, parent);
      if (source || !mayBeCut(changes)) return source;
      isNew = source === null; // unless the list leaves out the one that is gone
      break;
    }
    const [before, after] = await Promise.all([parent, sha].map(this.source.tree));
    if (!before || !after) return isNew ? null : undefined; // what is left out need not be gone
    const file = after.find((entry) => entry.path === path);
    const left = new Set(after.map((entry) => entry.path));
    const gone = before.filter((entry) => entry.kind === 'file' && !left.has(entry.path));
    // Hardly any, say, when all of the code came in at once: then that settles it.
    if (gone.length <= MAX_COMPARED) return this.likest(path, sha, gone, parent);
    // Where that many files have moved, most have kept their content or their names.
    const same = gone.filter((entry) => entry.sha === file?.sha);
    const likely = same.length > 0 ? same : gone.filter((entry) => stemOf(entry.path) === name);
    const source = await this.likest(path, sha, likely, parent);
    return source === null && !isNew ? undefined : source;
  }

  /**
   * Which of the files that are `gone` since `parent` the one at `path` was before `sha`,
   * going by their content; null when it is like none of them. Each is a request, so of many
   * it compares only those whose place was most like the new one: undefined when it is like
   * none of these.
   */
  private async likest(
    path: string,
    sha: string,
    gone: readonly { readonly path: string }[],
    parent: string,
  ): Promise<string | null | undefined> {
    const likely = [...gone]
      .sort((a, b) => likeness(b.path, path) - likeness(a.path, path))
      .slice(0, MAX_COMPARED);
    const old = gone // in their own order: git takes the first of those that are equally alike
      .filter((entry) => likely.includes(entry))
      .map((entry) => ({ path: entry.path, oid: entry.path }));
    const read = async (id: string): Promise<string | null> => {
      const file = await this.source.file(id || path, id ? parent : sha);
      return file?.kind === 'text' ? file.text : null;
    };
    await Promise.all(old.map(({ oid }) => read(oid))); // else they are read one after another
    const source = (await findRenames(old, [{ path, oid: '' }], read)).get(path);
    return source ?? (gone.length > MAX_COMPARED ? undefined : null);
  }

  /** The commit `sha`, if it is listed among those that have changed `path`. */
  private listed(path: string, sha: string): CommitInfo | undefined {
    for (const [, { commits }] of this.source.histories.listings(path)) {
      const listed = commits.find((commit) => commit.sha === sha);
      if (listed) return listed;
    }
    return undefined;
  }

  private async listing(path: string, from: string | null): Promise<PathHistory> {
    const history = await this.source.histories.load(path, from);
    if (history.pages === 0 && history.error) throw history.error;
    return history;
  }

  /** Whether it takes requests to look around, and only simplified listings are to be had. */
  private isHost(): boolean {
    return this.source.repo().provider.lastChange === undefined;
  }
}

/** Whether the host may have left out some of what a commit has changed. */
function mayBeCut({ length }: readonly CommitFileChange[]): boolean {
  return length >= SHORTEST_CUT && length % 100 === 0;
}

/** Whether the host has surely found the renames among what a commit has changed. */
function isCompared(changes: readonly CommitFileChange[]): boolean {
  const sources = new Set(changes.map(renamedFrom)); // Azure DevOps lists them as removed, too
  const unpaired = changes.filter(
    (entry) => entry.status === 'added' || (isRemoval(entry) && !sources.has(entry.path)),
  );
  return !mayBeCut(changes) && unpaired.length <= SURELY_COMPARED;
}

/** How much two paths are alike: by the names they share, then by the length of the same end. */
function likeness(from: string, to: string): number {
  const [a, b] = [from.toLowerCase(), to.toLowerCase()];
  const names = new Set(a.split('/'));
  const shared = b.split('/').filter((name) => names.has(name)).length;
  let end = 0;
  while (end < a.length && a.at(-1 - end) === b.at(-1 - end)) end++;
  return shared + end / a.length;
}

/** Null for a binary version: none of the lines of a text can come from there. */
function earlierVersion(
  path: string,
  file: RepoFile,
  isFirst: boolean,
  maker: EarlierVersion['maker'],
): EarlierVersion | UnknownVersion | null {
  if (file.kind === 'text') return { path, text: file.text, isFirst, maker };
  return file.kind === 'too-large' ? TOO_LARGE : null;
}

/** The versions by which a walk has come to one, that one first. */
export interface Way {
  readonly key: string;
  readonly before: Way | null;
}

/** Tells versions apart: a commit has made one of each path at most. */
export function versionKey({ path, maker }: FileVersion): string {
  return `${maker.sha} ${path}`;
}

/**
 * Whether a walk has been at that version before. It never is as long as a host names
 * the right commits, and would go round in circles otherwise.
 */
export function isOnWay(way: Way | null, key: string): boolean {
  for (let at = way; at; at = at.before) if (at.key === key) return true;
  return false;
}

/** The newest is examined first: then several ways lead to a version before its turn comes. */
export function newestOf<T extends { readonly version: FileVersion }>(open: readonly T[]): T {
  const dateOf = ({ version }: T): number => Date.parse(version.maker.authoredAt);
  return open.reduce((a, b) => (dateOf(b) > dateOf(a) ? b : a));
}
