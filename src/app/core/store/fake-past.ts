import { GitProvider } from '../git/git-provider';
import {
  CommitFileChange,
  CommitInfo,
  FullCommit,
  RepoFile,
  RepoProviderError,
  RepoTree,
  TreeEntry,
} from '../models';

/** For the tests: a commit by Ada. */
export function commit(sha: string, parents: readonly string[] = []): FullCommit {
  return {
    sha,
    message: `commit ${sha}`,
    summary: `commit ${sha}`,
    authorName: 'Ada',
    authorEmail: null,
    authoredAt: '2026-01-01T00:00:00Z',
    htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
    parentShas: parents,
  };
}

/** A commit as Azure DevOps lists it: without a word about its parents. */
export function listed(sha: string): CommitInfo {
  return { ...commit(sha), parentShas: null };
}

/** Commits that follow each other on a single branch, newest first. */
export function inLine(...shas: string[]): FullCommit[] {
  return shas.map((sha, i) => commit(sha, shas.slice(i + 1, i + 2)));
}

function daysAgo(days: number): string {
  return new Date(Date.UTC(2026, 0, 1 - days)).toISOString();
}

/** All files at a commit, by path. A text alone is that of README.md. */
type Files = string | Readonly<Record<string, string>>;

/**
 * What a {@link FakePast} can be: `gitlab` is a server from before 18.10, which lists a path
 * like `git log --follow`, that is under its older names as well, but without merges.
 */
export type Served = 'host' | 'azure' | 'gitlab' | 'local';

/** The provider that a {@link FakePast} answers for. */
interface FakeProvider extends Pick<GitProvider, 'lastChange' | 'previousPath' | 'primeHistories'> {
  id: string;
  namesMaker?: boolean;
  fileResult: (entry: TreeEntry) => Promise<RepoFile>;
  fileAtRefResult: (path: string, ref: string) => Promise<RepoFile>;
  listCommitsResult: (options: {
    ref?: string;
    path?: string;
    perPage?: number;
    page?: number;
  }) => Promise<CommitInfo[]>;
  commitResult: (sha: string) => Promise<FullCommit>;
  commitFilesResult: (sha: string, parent?: string) => Promise<CommitFileChange[]>;
  /** The files at a commit; {@link FakePast} leaves it to the test to answer with them. */
  treeResult?: (ref: string) => Promise<RepoTree>;
}

/**
 * For the tests: a small repository as `[commit, its files]`, newest first. A host
 * simplifies the history of a path like `git log -- <path>`; a local repository names
 * what every branch did. Azure DevOps names no parents in its listings, and has none for
 * a path that was never there. Like GitLab, it names the maker of a version along with the
 * file.
 */
export class FakePast {
  private readonly files: ReadonlyMap<string, Readonly<Record<string, string>>>;
  private readonly commits: readonly FullCommit[];

  constructor(past: readonly (readonly [commit: FullCommit, files: Files])[]) {
    this.commits = past.map(([entry], i) => ({ ...entry, authoredAt: daysAgo(i) }));
    this.files = new Map(
      past.map(([{ sha }, files]) => [
        sha,
        typeof files === 'string' ? { 'README.md': files } : files,
      ]),
    );
  }

  /** Follows whoever has the same text, else every parent. */
  private maker(path: string, sha: string): FullCommit {
    const text = (at: string): string | undefined => this.files.get(at)![path];
    const at = this.commits.find((entry) => entry.sha === sha)!;
    const same = at.parentShas.find((parent) => text(parent) === text(sha));
    return same === undefined ? at : this.maker(path, same);
  }

  simplified = (from: string, path = 'README.md'): FullCommit[] => {
    const past = new Set<FullCommit>();
    const open = new Set([this.maker(path, from)]);
    while (open.size > 0) {
      const newest = this.commits.find((entry) => open.has(entry))!;
      open.delete(newest);
      if (this.isBefore(path, newest)) continue;
      past.add(newest);
      for (const parent of newest.parentShas) {
        const entry = this.maker(path, parent);
        if (!past.has(entry)) open.add(entry);
      }
    }
    return [...past];
  };

  /** `from` and all commits before it. */
  private upTo(from: string): FullCommit[] {
    const past = new Set([from]);
    return this.commits.filter(({ sha, parentShas }) => {
      if (!past.has(sha)) return false;
      parentShas.forEach((parent) => past.add(parent));
      return true;
    });
  }

  private followed(from: string, path: string): FullCommit[] {
    let name = path;
    return this.upTo(from).filter(({ sha, parentShas }) => {
      const changes = this.changes(sha, parentShas[0]);
      const change = changes.find((entry) => [entry.path, entry.previousPath].includes(name));
      if (parentShas.length > 1 || !change) return false;
      if (change.path === name) name = change.previousPath ?? name;
      return true;
    });
  }

  /** Whether it is the first commit of all, and has no such file yet. */
  private isBefore(path: string, { sha, parentShas }: FullCommit): boolean {
    return parentShas.length === 0 && this.files.get(sha)![path] === undefined;
  }

  /**
   * What `sha` has changed since `parent`. A file with half of its lines is a renamed one, but
   * only one is made from each.
   */
  private changes(sha: string, parent: string | undefined): CommitFileChange[] {
    const before = parent === undefined ? {} : this.files.get(parent)!;
    const after = this.files.get(sha)!;
    const gone = Object.keys(before).filter((path) => !(path in after));
    const isAlike = (a: string, b: string): boolean => {
      const lines = b.split('\n');
      return a.split('\n').filter((line) => lines.includes(line)).length * 2 > lines.length;
    };
    const moved = new Set<string>();
    const changes = Object.keys(after).flatMap((path): CommitFileChange[] => {
      if (before[path] === after[path]) return [];
      if (path in before) return [{ path, status: 'modified' }];
      const previousPath = gone.find((old) => !moved.has(old) && isAlike(before[old], after[path]));
      if (!previousPath) return [{ path, status: 'added' }];
      moved.add(previousPath);
      return [{ path, status: 'renamed', previousPath }];
    });
    const removed = gone.filter((path) => !moved.has(path));
    return [...changes, ...removed.map((path) => ({ path, status: 'removed' }))];
  }

  /** Answers for `provider`, with `tip` as the head of the branch. */
  serve(provider: FakeProvider, tip: string, as: Served = 'host'): void {
    const shaOf = (ref?: string): string => (!ref || ref === 'main' ? tip : ref);
    provider.namesMaker = as === 'azure' || as === 'gitlab';
    provider.primeHistories = as === 'local' ? async () => undefined : undefined;
    const file = async (path: string, ref: string): Promise<RepoFile> => {
      const text = this.files.get(shaOf(ref))![path];
      if (text === undefined) {
        throw new RepoProviderError(`"${path}" does not exist at ${ref}.`, 'not-found');
      }
      return { kind: 'text', path, sha: `at-${ref}`, size: text.length, text };
    };
    provider.fileAtRefResult = async (path, ref) => {
      const found = await file(path, ref);
      return provider.namesMaker ? { ...found, maker: this.maker(path, shaOf(ref)).sha } : found;
    };
    provider.fileResult = ({ path }) =>
      as === 'gitlab' ? provider.fileAtRefResult(path, tip) : file(path, tip);
    provider.commitResult = async (sha) => this.commits.find((entry) => entry.sha === sha)!;
    provider.commitFilesResult = async (sha, parent) =>
      this.changes(sha, parent ?? this.commits.find((entry) => entry.sha === sha)!.parentShas[0]);
    provider.treeResult = async (ref) => {
      const entries = Object.entries(this.files.get(shaOf(ref))!).map(
        ([path, text]): TreeEntry => ({
          path,
          name: path.slice(path.lastIndexOf('/') + 1),
          kind: 'file',
          sha: `blob of ${text}`,
        }),
      );
      return { entries, truncated: false };
    };
    provider.listCommitsResult = async ({ ref, path = 'README.md', page = 1, perPage = 30 }) => {
      const list =
        as === 'gitlab' ? this.followed(shaOf(ref), path) : this.simplified(shaOf(ref), path);
      if (as === 'azure' && list.length === 0) await file(path, shaOf(ref)); // which rejects
      const past = list.slice((page - 1) * perPage, page * perPage);
      return as === 'azure' ? past.map((entry) => ({ ...entry, parentShas: null })) : past;
    };
    if (as !== 'local') return;
    provider.id = 'local';
    provider.listCommitsResult = async ({ ref, path = 'README.md' }) =>
      this.upTo(shaOf(ref)).filter(
        (entry) => this.maker(path, entry.sha) === entry && !this.isBefore(path, entry),
      );
    provider.lastChange = async (_slug, path, ref) => this.maker(path, shaOf(ref));
    provider.previousPath = async (_slug, path, sha, parent) =>
      this.changes(sha, parent).find((change) => change.path === path)?.previousPath ?? null;
  }
}
