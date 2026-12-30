import { CommitFileChange, CommitInfo } from '../models';
import {
  EMPTY_HISTORY,
  HistoryContext,
  HistoryWalk,
  SWEEP_FILES,
  WalkedCommit,
  buildHistory,
  isRemoval,
  missingFiles,
  renamedFrom,
} from './history-dataset';
import { resolveAuthors } from './identity';

const day = (n: number): string => new Date(Date.UTC(2026, 0, n)).toISOString();

let nextSha = 0;
beforeEach(() => (nextSha = 0));

const edit = (path: string, deletions?: number): CommitFileChange => ({
  path,
  status: 'modified',
  ...(deletions !== undefined ? { deletions } : {}),
});
const add = (path: string): CommitFileChange => ({ path, status: 'added' });
const remove = (path: string): CommitFileChange => ({ path, status: 'removed' });
const rename = (previousPath: string, path: string): CommitFileChange => ({
  path,
  previousPath,
  status: 'renamed',
});

function walked(
  changes: readonly CommitFileChange[],
  commit: Partial<CommitInfo> = {},
): WalkedCommit {
  const sha = `c${++nextSha}`;
  return {
    commit: {
      sha,
      message: sha,
      summary: sha,
      authorName: 'Ada',
      authorEmail: null,
      authoredAt: day(1),
      htmlUrl: '',
      parentShas: [],
      ...commit,
    },
    changes,
  };
}

/** A walk of commits given newest first, in a repository whose tree holds `tree`. */
function setUp(
  commits: readonly WalkedCommit[],
  tree: readonly string[] = [],
  options: Partial<HistoryWalk> & Partial<HistoryContext> = {},
): [HistoryWalk, HistoryContext] {
  const { focus, limit = null, complete = true, mergesSkipped = 0, ...context } = options;
  return [
    { commits, focus, limit, complete, mergesSkipped },
    {
      authors: resolveAuthors(commits.map(({ commit }) => commit)),
      exists: (path) => tree.includes(path),
      isGenerated: () => false,
      ...context,
    },
  ];
}

const build = (...args: Parameters<typeof setUp>) => buildHistory(...setUp(...args));

/** The files each commit counts for. */
const filesOf = (...args: Parameters<typeof setUp>): string[][] =>
  build(...args).commits.map((commit) => [...commit.files]);

describe('buildHistory', () => {
  it('lists each changed file once, with the commit’s author and removed lines', () => {
    const { commits } = build([walked([edit('a.ts', 3), edit('b.ts', 4), edit('a.ts')])]);

    expect(commits).toEqual([
      {
        sha: 'c1',
        authoredAt: day(1),
        author: { id: 'ada', name: 'Ada', bot: false },
        files: ['a.ts', 'b.ts'],
        deletions: 7,
      },
    ]);
  });

  it('gives every spelling of an author the same identity', () => {
    const { commits } = build([
      walked([edit('a.ts')], { authorName: 'Timon', authorEmail: 't@x.io' }),
      walked([edit('a.ts')], { authorName: 'timon', authorEmail: null }),
    ]);
    expect(commits[0].author).toBe(commits[1].author);
  });

  it('keeps generated files out, but not the file that was asked about', () => {
    const commits = [walked([edit('a.ts', 1), edit('dist/a.js', 900)])];
    const isGenerated = (path: string): boolean => path.startsWith('dist/');

    const overview = build(commits, [], { isGenerated });
    expect(overview.commits[0]).toMatchObject({ files: ['a.ts'], deletions: 1 });
    expect(overview.scope.generatedFiles).toBe(1);

    const focused = build(commits, [], { isGenerated, focus: 'dist/a.js' });
    expect(focused.commits[0].files).toEqual(['a.ts', 'dist/a.js']);
  });

  it('keeps a sweep as a commit of its author, without counting its files', () => {
    const many = Array.from({ length: SWEEP_FILES + 1 }, (_, i) => edit(`f${i}.ts`, 1));
    const { commits, scope } = build([walked(many), walked(many.slice(1))]);

    expect(commits.map((commit) => commit.files.length)).toEqual([0, SWEEP_FILES]);
    expect(commits[0].deletions).toBe(SWEEP_FILES + 1);
    expect(scope).toMatchObject({ commits: 2, counted: 1, sweeps: 1 });
  });

  it('accounts for every commit read', () => {
    const sweep = Array.from({ length: SWEEP_FILES + 1 }, (_, i) => edit(`f${i}.ts`));
    const { scope } = build(
      [
        walked([edit('a.ts')], { authoredAt: day(9) }),
        walked([edit('b.ts')], { authoredAt: 'not a date', authorName: 'renovate[bot]' }),
        walked(sweep, { authoredAt: day(20) }), // rebased: newer than the commit after it
        walked([], { authoredAt: day(4) }),
        walked([edit('gen.js')], { authoredAt: day(5) }),
      ],
      [],
      {
        isGenerated: (path) => path === 'gen.js',
        limit: 75,
        complete: false,
        mergesSkipped: 2,
      },
    );

    expect(scope).toEqual({
      focus: undefined,
      limit: 75,
      complete: false,
      commits: 5,
      counted: 2,
      sweeps: 1,
      withoutFiles: 2,
      byBots: 1,
      mergesSkipped: 2,
      generatedFiles: 1,
      from: day(4),
      to: day(20),
    });
    expect(scope.counted + scope.sweeps + scope.withoutFiles).toBe(scope.commits);
  });

  it('is empty for a walk that has read nothing', () => {
    expect(build([], [], { complete: false })).toEqual({
      ...EMPTY_HISTORY,
      scope: { ...EMPTY_HISTORY.scope, focus: undefined },
    });
  });

  describe('renamed files', () => {
    it('counts older changes for the name the file has today', () => {
      expect(
        filesOf(
          [
            walked([edit('c.ts')]),
            walked([rename('b.ts', 'c.ts')]),
            walked([edit('b.ts'), edit('other.ts')]),
            walked([rename('a.ts', 'b.ts')]),
            walked([add('a.ts')]),
          ],
          ['c.ts', 'other.ts'],
        ),
      ).toEqual([['c.ts'], ['c.ts'], ['c.ts', 'other.ts'], ['c.ts'], ['c.ts']]);
    });

    it('does not confuse a new file with the one that used to have its path', () => {
      expect(
        filesOf(
          [
            walked([edit('a.ts')]), // the new a.ts
            walked([add('a.ts')]),
            walked([rename('a.ts', 'b.ts')]),
            walked([edit('a.ts')]), // the file now called b.ts
          ],
          ['a.ts', 'b.ts'],
        ),
      ).toEqual([['a.ts'], ['a.ts'], ['b.ts'], ['b.ts']]);
    });

    it('follows a file that was renamed away and back, and two that swapped names', () => {
      expect(
        filesOf(
          [
            walked([rename('b.ts', 'a.ts')]),
            walked([rename('a.ts', 'b.ts')]),
            walked([edit('a.ts')]),
          ],
          ['a.ts'],
        ),
      ).toEqual([['a.ts'], ['a.ts'], ['a.ts']]);
      expect(
        filesOf(
          [walked([rename('x.ts', 'y.ts'), rename('y.ts', 'x.ts')]), walked([edit('x.ts')])],
          ['x.ts', 'y.ts'],
        ),
      ).toEqual([['y.ts', 'x.ts'], ['y.ts']]);
    });

    it('takes the removal some providers list next to a rename as part of it', () => {
      const { commits } = build(
        [walked([rename('a.ts', 'b.ts'), remove('a.ts')]), walked([edit('a.ts')])],
        ['b.ts'],
      );
      expect(commits.map((commit) => commit.files)).toEqual([['b.ts'], ['b.ts']]);
    });

    it('leaves the source of a copy alone', () => {
      expect(
        filesOf(
          [
            walked([{ path: 'copy.ts', previousPath: 'a.ts', status: 'copied' }]),
            walked([edit('a.ts')]),
          ],
          ['a.ts', 'copy.ts'],
        ),
      ).toEqual([['copy.ts'], ['a.ts']]);
    });

    it('follows a rename out of a sweep, such as a moved source folder', () => {
      const move = Array.from({ length: SWEEP_FILES + 5 }, (_, i) =>
        rename(`old/f${i}.ts`, `new/f${i}.ts`),
      );
      expect(filesOf([walked(move), walked([edit('old/f3.ts')])], ['new/f3.ts'])).toEqual([
        [],
        ['new/f3.ts'],
      ]);
    });

    it('follows a change that a parallel branch made under the old name', () => {
      expect(
        filesOf(
          [
            walked([edit('a.ts')]), // newer, but its branch started before the rename
            walked([rename('a.ts', 'b.ts')]),
          ],
          ['b.ts'],
        ),
      ).toEqual([['b.ts'], ['b.ts']]);
    });

    it('names the files that are gone for good, not those that moved or came back', () => {
      const { deleted } = build([
        walked([add('back.ts')]),
        walked([remove('gone.ts'), remove('back.ts'), rename('old.ts', 'new.ts')]),
        walked([edit('gone.ts'), edit('back.ts'), edit('old.ts')]),
      ]);
      expect([...deleted]).toEqual(['gone.ts']);
    });

    it('does not bring a deleted file back as the one its path was renamed to', () => {
      expect(
        filesOf(
          [
            walked([remove('a.ts')]), // a second a.ts, added after the rename
            walked([add('a.ts')]),
            walked([rename('a.ts', 'b.ts')]),
          ],
          ['b.ts'],
        ),
      ).toEqual([['a.ts'], ['a.ts'], ['b.ts']]);
    });

    it('goes on where a file was deleted and came back, as `git log --follow` does', () => {
      expect(
        filesOf(
          [
            walked([rename('b.ts', 'c.ts')]),
            walked([add('b.ts')]),
            walked([remove('b.ts')]),
            walked([rename('a.ts', 'b.ts')]),
            walked([add('a.ts')]),
          ],
          ['c.ts'],
        ),
      ).toEqual(Array(5).fill(['c.ts']));
    });

    it('leaves out the deleted file whose path another one was renamed to', () => {
      const replaced = [
        walked([rename('new.ts', 'store.ts')]),
        walked([remove('store.ts')]),
        walked([edit('store.ts'), edit('new.ts')]),
        walked([rename('older.ts', 'store.ts')]),
        walked([edit('older.ts'), edit('other.ts')]),
      ];
      expect(filesOf(replaced, ['store.ts', 'other.ts'])).toEqual([
        ['store.ts'],
        [],
        ['store.ts'], // for what new.ts saw
        [],
        ['other.ts'],
      ]);
      // The same once the file that took the path has moved on.
      const moved = [walked([rename('store.ts', 'state.ts')]), ...replaced];
      expect(filesOf(moved, ['state.ts', 'other.ts'])).toEqual([
        ['state.ts'],
        ['state.ts'],
        [],
        ['state.ts'],
        [],
        ['other.ts'],
      ]);
    });

    it('keeps the past of a file that two branches renamed alike and one deleted', () => {
      expect(
        filesOf(
          [
            walked([rename('a.ts', 'b.ts')]),
            walked([remove('b.ts')]), // on the other branch
            walked([rename('a.ts', 'b.ts')]), // there, too
            walked([edit('a.ts')]),
          ],
          ['b.ts'],
        ).at(-1),
      ).toEqual(['b.ts']);
    });

    it('uses renames from outside the walk for paths that are gone today', () => {
      const renames = new Map([
        ['partner.ts', 'moved/partner.ts'],
        ['moved/partner.ts', 'final/partner.ts'],
        ['loop-a.ts', 'loop-b.ts'],
        ['loop-b.ts', 'loop-a.ts'],
      ]);
      const renamedTo = (path: string): string | undefined => renames.get(path);
      const commits = [walked([edit('a.ts'), edit('partner.ts')]), walked([edit('loop-a.ts')])];

      expect(filesOf(commits, ['a.ts', 'final/partner.ts'], { renamedTo })).toEqual([
        ['a.ts', 'final/partner.ts'],
        ['loop-a.ts'],
      ]);
      // A path that still exists is that file, not where another one went.
      expect(filesOf(commits, ['a.ts', 'partner.ts'], { renamedTo })[0]).toEqual([
        'a.ts',
        'partner.ts',
      ]);
    });

    it('never renames the file the walk is about', () => {
      expect(
        filesOf([walked([edit('gone.ts')])], ['b.ts'], {
          focus: 'gone.ts',
          renamedTo: () => 'b.ts',
        }),
      ).toEqual([['gone.ts']]);
    });
  });
});

describe('missingFiles', () => {
  const missing = (...args: Parameters<typeof setUp>): string[] => missingFiles(...setUp(...args));

  it('lists the files that are gone without the walk showing why, most changed first', () => {
    const commits = [
      walked([edit('here.ts'), edit('rare.ts')]),
      walked([edit('here.ts'), edit('often.ts')]),
      walked([edit('here.ts'), edit('often.ts')]),
    ];
    expect(missing(commits, ['here.ts'])).toEqual(['often.ts', 'rare.ts']);
  });

  it('leaves out what the walk explains and the file it is about', () => {
    const commits = [
      walked([edit('focus.ts'), remove('deleted.ts')]),
      walked([edit('focus.ts'), edit('deleted.ts'), rename('old.ts', 'new.ts')]),
      walked([edit('focus.ts'), edit('old.ts')]),
    ];
    expect(missing(commits, ['new.ts'], { focus: 'focus.ts' })).toEqual([]);
  });

  it('is done with a file once its rename or its deletion is known', () => {
    const commits = [walked([edit('a.ts'), edit('old.ts')])];
    const renamedTo = (path: string) => (path === 'old.ts' ? 'new.ts' : undefined);
    expect(missing(commits, ['a.ts', 'new.ts'])).toEqual(['old.ts']);
    expect(missing(commits, ['a.ts', 'new.ts'], { renamedTo })).toEqual([]);
    expect(missing(commits, ['a.ts'], { renamedTo: () => null })).toEqual([]);
  });
});

describe('renamedFrom', () => {
  it('names the old path of a rename only', () => {
    expect(renamedFrom(rename('a.ts', 'b.ts'))).toBe('a.ts');
    expect(renamedFrom({ path: 'b.ts', previousPath: 'a.ts', status: 'copied' })).toBeNull();
    expect(renamedFrom({ path: 'a.ts', previousPath: 'a.ts', status: 'renamed' })).toBeNull();
    expect(renamedFrom(edit('a.ts'))).toBeNull();
  });
});

describe('isRemoval', () => {
  it('recognizes a deleted file', () => {
    expect(isRemoval(remove('a.ts'))).toBe(true);
    expect(isRemoval({ path: 'a.ts', status: 'deleted' })).toBe(true);
    expect(isRemoval(edit('a.ts'))).toBe(false);
  });
});
