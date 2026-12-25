/**
 * The one dataset behind the Insights tabs.
 *
 * A history walk hands over the commits it read, each with its changed files;
 * {@link buildHistory} turns them into the commits every analysis works on, so
 * that no tab filters, caps or counts on its own:
 *
 * - **Authors** are people, not spellings (see `identity.ts`).
 * - **Files** go by the name they have today, so the changes a file saw before
 *   it was renamed count for it (see {@link todaysNames}).
 * - **Generated** and vendored files are left out.
 * - **Sweeps**, commits that change more than {@link SWEEP_FILES} files (a
 *   formatter run, a license header), keep their author and date but contribute
 *   no files. They would couple everything to everything and make their author
 *   an expert on all of it.
 *
 * The {@link HistoryScope} next to the commits says how many were read, how many
 * of them count towards the file metrics and what became of the rest. Labels,
 * denominators and exports all take their numbers from it.
 *
 * Pure, and made of plain objects and arrays so it can be posted to the
 * analysis worker.
 */

import { CommitFileChange, CommitInfo } from '../models';
import { AuthorIdentity, AuthorIndex } from './identity';

/** A commit that changes more files than this says nothing about any one of them. */
export const SWEEP_FILES = 25;

/** A commit as a walk reads it. */
export interface WalkedCommit {
  readonly commit: CommitInfo;
  readonly changes: readonly CommitFileChange[];
}

/** A commit as the analyses see it. */
export interface HistoryCommit {
  readonly sha: string;
  /** ISO 8601 author date. */
  readonly authoredAt: string;
  readonly author: AuthorIdentity;
  /**
   * The files it counts for, each listed once under today's name. Empty for a
   * sweep and for a commit that changed no analysed file.
   */
  readonly files: readonly string[];
  /** Lines it removed from analysed files, a sweep's included; 0 when unreported. */
  readonly deletions: number;
}

/** What a set of Insights numbers is based on. */
export interface HistoryScope {
  /** The file whose own history was read; undefined for the whole repository. */
  readonly focus?: string;
  /** Most commits the walk may read; null when it may read all of them. */
  readonly limit: number | null;
  /** True once the walk has reached the beginning of the history. */
  readonly complete: boolean;
  /** Commits read. Whatever counts people or points in time counts these. */
  readonly commits: number;
  /** The commits among them whose files count (hotspots, coupling, knowledge). */
  readonly counted: number;
  /** Commits whose files do not count because there are more than {@link SWEEP_FILES}. */
  readonly sweeps: number;
  /** Commits that changed no analysed file (empty, or generated files only). */
  readonly withoutFiles: number;
  /** Commits by automated accounts, which are not listed as people. */
  readonly byBots: number;
  /** Merge commits passed over; they are not part of {@link commits}. */
  readonly mergesSkipped: number;
  /** Distinct generated or vendored files left out. */
  readonly generatedFiles: number;
  /** Author dates of the oldest and the newest commit read, null when undated. */
  readonly from: string | null;
  readonly to: string | null;
}

export interface HistoryDataset {
  /** Newest first, as walked. */
  readonly commits: readonly HistoryCommit[];
  /** Files that the last change to them, as far as walked, deleted. */
  readonly deleted: ReadonlySet<string>;
  readonly scope: HistoryScope;
}

/** What a walk has read so far. */
export interface HistoryWalk extends Pick<
  HistoryScope,
  'focus' | 'limit' | 'complete' | 'mergesSkipped'
> {
  /** Newest first. */
  readonly commits: readonly WalkedCommit[];
}

/** What is known about the repository beyond the walk itself. */
export interface HistoryContext {
  readonly authors: AuthorIndex;
  /** Whether a path exists in the revision being analysed. */
  exists(path: string): boolean;
  /** Whether a path is generated or vendored, and thus left out. */
  isGenerated(path: string): boolean;
  /**
   * Where a path was last renamed to, or null when it was deleted, as far as
   * commits outside the walk tell.
   */
  renamedTo?(path: string): string | null | undefined;
}

/** The dataset of a walk that has not read anything. */
export const EMPTY_HISTORY: HistoryDataset = {
  commits: [],
  deleted: new Set(),
  scope: {
    limit: null,
    complete: false,
    commits: 0,
    counted: 0,
    sweeps: 0,
    withoutFiles: 0,
    byBots: 0,
    mergesSkipped: 0,
    generatedFiles: 0,
    from: null,
    to: null,
  },
};

/** Builds the dataset for what `walk` has read so far. */
export function buildHistory(walk: HistoryWalk, context: HistoryContext): HistoryDataset {
  const deleted = deletedPaths(walk.commits);
  const names = todaysNames(walk, context, deleted);
  const generated = new Set<string>();
  let counted = 0;
  let sweeps = 0;
  let byBots = 0;

  const commits = walk.commits.map(({ commit, changes }, index): HistoryCommit => {
    const files = new Set<string>();
    let deletions = 0;
    changes.forEach((change, i) => {
      const name = names[index][i];
      if (name === null) return;
      // A file the analysis was asked about stays, whatever its path looks like.
      if (name !== walk.focus && context.isGenerated(name)) {
        generated.add(name);
        return;
      }
      files.add(name);
      deletions += change.deletions ?? 0;
    });

    const author = context.authors.of(commit);
    if (author.bot) byBots++;
    if (files.size > SWEEP_FILES) sweeps++;
    else if (files.size > 0) counted++;

    return {
      sha: commit.sha,
      authoredAt: commit.authoredAt,
      author,
      files: files.size > SWEEP_FILES ? [] : [...files],
      deletions,
    };
  });

  return {
    commits,
    deleted,
    scope: {
      focus: walk.focus,
      limit: walk.limit,
      complete: walk.complete,
      commits: commits.length,
      counted,
      sweeps,
      withoutFiles: commits.length - counted - sweeps,
      byBots,
      mergesSkipped: walk.mergesSkipped,
      generatedFiles: generated.size,
      ...dateRange(commits),
    },
  };
}

/** The oldest and the newest parseable author date. */
function dateRange(
  commits: readonly { readonly authoredAt: string }[],
): Pick<HistoryScope, 'from' | 'to'> {
  let from: string | null = null;
  let to: string | null = null;
  let oldest = Infinity;
  let newest = -Infinity;
  for (const { authoredAt } of commits) {
    const time = Date.parse(authoredAt); // NaN compares false both ways
    if (time < oldest) [oldest, from] = [time, authoredAt];
    if (time > newest) [newest, to] = [time, authoredAt];
  }
  return { from, to };
}

/**
 * Files the walk counts that are gone today although it does not show why, those
 * of the most commits first. The last commit that touched such a path knows
 * whether it was renamed (see {@link HistoryContext.renamedTo}).
 */
export function missingFiles(walk: HistoryWalk, context: HistoryContext): string[] {
  const history = buildHistory(walk, context);
  const commits = new Map<string, number>();
  for (const { files } of history.commits) {
    for (const file of files) {
      if (file === walk.focus || context.exists(file)) continue;
      if (history.deleted.has(file) || context.renamedTo?.(file) === null) continue;
      commits.set(file, (commits.get(file) ?? 0) + 1);
    }
  }
  return [...commits].sort(([, a], [, b]) => b - a).map(([file]) => file);
}

/** The path a change moved its file away from, or null when it did not move it. */
export function renamedFrom(change: CommitFileChange): string | null {
  const { previousPath, path, status } = change;
  // A copy names its source as well, but the source stays where it is.
  return previousPath && previousPath !== path && !/cop(y|ied)/i.test(status) ? previousPath : null;
}

/** Whether a change deletes its file. */
export function isRemoval(change: CommitFileChange): boolean {
  return /remov|delet/i.test(change.status);
}

/**
 * Today's name of each changed file, commit by commit. Null for an entry that
 * counts for no file: the vacated half of a rename, or a file that was deleted
 * and whose path another one was renamed to since.
 *
 * The walk runs from new to old. Once it reaches the commit that renamed `a` to
 * `b`, every older commit that says `a` means today's name of `b`. As for `git
 * log --follow`, that includes the time before `a` was deleted and added again,
 * which mostly is the same file coming back.
 *
 * That leaves paths no rename in the walk leads away from although they are gone
 * today, which happens in two ways: a parallel branch kept changing `a` after the
 * rename and is listed before it, or the rename is in a commit outside the walk
 * (which may cover one file's history only). Those follow any rename known for
 * the path, unless the walk saw the file being deleted for good.
 */
function todaysNames(
  walk: HistoryWalk,
  context: HistoryContext,
  deleted: ReadonlySet<string>,
): (string | null)[][] {
  /** What a path in the commits yet to come is called today. */
  const today = new Map<string, string | null>();
  /** The most recent rename away from each path. */
  const lastRename = new Map<string, string | null>();
  /** Paths whose file came there by a rename. */
  const arrived = new Set<string>();
  const nameOf = (path: string): string | null => {
    const name = today.get(path);
    return name === undefined ? path : name;
  };

  const names = walk.commits.map(({ changes }) => {
    const sources = new Set<string>();
    for (const change of changes) {
      const source = renamedFrom(change);
      if (source) sources.add(source);
    }
    const row = changes.map((change) => {
      if (isRemoval(change)) {
        // Some providers list a rename's old path as a removal of its own.
        if (sources.has(change.path)) return null;
        // This made room for the file that came later, so it is another one.
        if (arrived.delete(change.path)) today.set(change.path, null);
      }
      return nameOf(change.path);
    });
    // Look up all targets before recording any, or two files swapping names
    // in one commit would both end up with the same one.
    const renames = changes.flatMap((change) => {
      const source = renamedFrom(change);
      return source ? [[source, nameOf(change.path)] as const] : [];
    });
    for (const change of changes) if (renamedFrom(change)) arrived.add(change.path);
    for (const [source, name] of renames) {
      arrived.delete(source);
      // A parallel branch may have made the same rename and deleted the file.
      if (name !== null || !today.has(source)) today.set(source, name);
      if (!lastRename.has(source)) lastRename.set(source, name);
    }
    return row;
  });

  const followed = new Map<string, string | null>();
  const follow = (path: string): string | null => {
    const known = followed.get(path);
    if (known !== undefined) return known;
    const visited = new Set<string>();
    let name: string | null = path;
    while (
      name !== null &&
      name !== walk.focus &&
      !context.exists(name) &&
      !deleted.has(name) &&
      !visited.has(name)
    ) {
      visited.add(name);
      const next = lastRename.get(name);
      name = next === undefined ? (context.renamedTo?.(name) ?? name) : next;
    }
    followed.set(path, name);
    return name;
  };
  return names.map((row) => row.map((name) => name && follow(name)));
}

/** Paths whose most recent change deleted them, rather than renaming them away. */
function deletedPaths(commits: readonly WalkedCommit[]): ReadonlySet<string> {
  const deleted = new Map<string, boolean>();
  const note = (path: string, removed: boolean): void => {
    if (!deleted.has(path)) deleted.set(path, removed);
  };
  for (const { changes } of commits) {
    for (const change of changes) {
      const source = renamedFrom(change);
      if (source) note(source, false);
    }
    for (const change of changes) note(change.path, isRemoval(change));
  }
  return new Set([...deleted].filter(([, removed]) => removed).map(([path]) => path));
}
