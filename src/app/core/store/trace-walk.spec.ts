import { CommitInfo } from '../models';
import { LineRange } from '../util/line-range';
import { EarlierVersion, FileVersion, UnknownVersion } from './file-past';
import { TraceWalk } from './trace-walk';

/** A version: the day of its commit, its path, its text, and the versions it was made from. */
type Version = readonly [day: number, path: string, text: string, ...parents: string[]];

describe('TraceWalk', () => {
  const PATH = 'a.md';
  const range = (start: number, end = start): LineRange => ({ start, end });

  let versions: Record<string, Version>;
  /** What it was asked to look before, in that order. */
  let examined: string[];
  /** The version whose commit is not to be told. */
  let refused: string | null;

  const makerOf = (sha: string): CommitInfo => ({
    sha,
    summary: sha,
    message: sha,
    authorName: 'Ada',
    authorEmail: '',
    htmlUrl: '',
    authoredAt: `2026-01-${String(versions[sha][0]).padStart(2, '0')}T00:00:00Z`,
    parentShas: null,
  });
  const versionOf = (sha: string): FileVersion => {
    const [, path, text] = versions[sha];
    return { path, text, maker: makerOf(sha) };
  };

  async function* before({ maker }: FileVersion): AsyncGenerator<EarlierVersion | UnknownVersion> {
    examined.push(maker.sha);
    const [, , , ...parents] = versions[maker.sha];
    for (const [i, sha] of parents.entries()) {
      const maker = (): Promise<CommitInfo> =>
        sha === refused ? Promise.reject('refused') : Promise.resolve(makerOf(sha));
      if (sha.startsWith('?')) yield { unknown: sha };
      else yield { ...versionOf(sha), isFirst: i === 0, maker };
    }
  }

  const start = (sha: string, lines: LineRange): TraceWalk =>
    new TraceWalk({ before }, versionOf(sha), lines);

  async function finish(walk: TraceWalk): Promise<TraceWalk> {
    while (!walk.isDone) expect(await walk.next(() => true)).toBeNull();
    return walk;
  }

  const found = ({ hits }: TraceWalk): string[] =>
    hits.map(({ commit, path, range: { start, end } }) => `${commit.sha} ${path}:${start}-${end}`);

  const beginnings = ({ hits }: TraceWalk): string[] =>
    hits.filter(({ isOrigin }) => isOrigin).map(({ commit }) => commit.sha);

  beforeEach(() => {
    examined = [];
    refused = null;
  });

  it('lists what has changed the lines on every side of a merge', async () => {
    versions = {
      m: [5, PATH, 'one!\n2\nthree!\n', 'a', 'b'],
      a: [4, PATH, 'one!\n2\n3\n', 'base'],
      b: [3, PATH, '1\n2\nthree!\n', 'base'],
      base: [1, PATH, '1\n2\n3\n'],
    };

    const walk = await finish(start('m', range(1, 3)));

    expect(found(walk)).toEqual(['m a.md:1-3', 'a a.md:1-3', 'b a.md:1-3', 'base a.md:1-3']);
    expect(walk.origin).toEqual({ sha: 'base', path: PATH, range: range(1, 3) });
    expect(examined).toEqual(['m', 'a', 'b', 'base']); // the common past once
    expect(walk).toMatchObject({ scanned: 4, read: 5 });
  });

  it('keeps to the side that has the lines as they are', async () => {
    versions = {
      m: [5, PATH, 'one!\n2\nthree!\n', 'a', 'b'],
      a: [4, PATH, 'one!\n2\n3\n', 'base'],
      b: [3, PATH, '1\n2\nthree!\n', 'base'],
      base: [1, PATH, '1\n2\n3\n'],
    };

    expect(found(await finish(start('m', range(3))))).toEqual(['b a.md:3-3', 'base a.md:3-3']);
    expect(examined).toEqual(['m', 'b', 'base']);
  });

  // One side has kept the line A, the other one B, and the merge both of them.
  const meeting = (b: number): Record<string, Version> => ({
    m: [9, PATH, 'A\nB\n', 'a', 'b'],
    a: [8, PATH, 'A\nx\ny\n', 'base'],
    b: [b, PATH, 'x\ny\nB\n', 'base'],
    base: [5, PATH, 'A\nx\ny\nB\n'],
  });

  it('follows the lines of all sides from where these meet', async () => {
    versions = meeting(7);
    const walk = await finish(start('m', range(1, 2)));

    expect(examined).toEqual(['m', 'a', 'b', 'base']);
    expect(walk.hits.at(-1)).toMatchObject({ commit: { sha: 'base' }, range: range(1, 4) });
  });

  it('does so as well when a side seems to be older than that, by a wrong clock', async () => {
    versions = meeting(1);
    const walk = await finish(start('m', range(1, 2)));

    expect(examined).toEqual(['m', 'a', 'base', 'b', 'base']);
    expect(walk.hits.filter(({ commit }) => commit.sha === 'base')).toHaveLength(1);
    expect(walk.hits.at(-1)).toMatchObject({ commit: { sha: 'base' }, range: range(1, 4) });
  });

  it('but examines nothing again when that side leads to no other lines', async () => {
    versions = {
      m: [9, PATH, 'one!\ntwo!\n', 'a', 'b'],
      a: [8, PATH, 'one!\n2\n', 'base'],
      b: [1, PATH, '1\ntwo!\n', 'base'],
      base: [5, PATH, '1\n2\n'],
    };
    const walk = await finish(start('m', range(1, 2)));

    expect(examined).toEqual(['m', 'a', 'base', 'b']);
    expect(beginnings(walk)).toEqual(['base']); // although it is not the last one listed
  });

  it('marks each commit with which some lines begin; the one with most of them is the origin', async () => {
    versions = {
      m: [5, PATH, 'carrots\nleeks\napples\n', 'a', 'b'],
      a: [4, PATH, 'carrots\nleeks\n'],
      b: [3, PATH, 'apples\n'],
    };
    const walk = await finish(start('m', range(1, 3)));

    expect(found(walk)).toEqual(['m a.md:1-3', 'a a.md:1-2', 'b a.md:1-1']);
    expect(beginnings(walk)).toEqual(['a', 'b']);
    expect(walk.origin).toEqual({ sha: 'a', path: PATH, range: range(1, 2) });
  });

  it('notes the name before where a commit has changed both', async () => {
    versions = {
      c4: [4, 'new.md', '1\n2\nthree\n', 'c3'],
      c3: [3, 'new.md', '1\ntwo\nthree\n', 'c2'],
      c2: [2, 'mid.md', '1\n2\nthree\n', 'c1'],
      c1: [1, 'old.md', '1\n2\n3\n'],
    };

    const walk = await finish(start('c4', range(3)));

    expect(walk.hits).toEqual([
      {
        ...{ commit: makerOf('c2'), path: 'mid.md', range: range(3) },
        ...{ previousPath: 'old.md', isOrigin: false },
      },
      {
        ...{ commit: makerOf('c1'), path: 'old.md', range: range(3) },
        ...{ previousPath: undefined, isOrigin: true },
      },
    ]);
  });

  it('names no name before when only another parent than the first has it', async () => {
    versions = {
      m: [3, 'new.md', 'one!\n', 'a', 'b'],
      a: [2, 'new.md', '1\n'],
      b: [1, 'old.md', '1\n'],
    };

    const walk = await finish(start('m', range(1)));

    expect(walk.hits[0]).toMatchObject({ commit: { sha: 'm' }, previousPath: undefined });
    expect(walk.origin).toMatchObject({ sha: 'b', path: 'old.md' });
  });

  it('goes on from where it was when something could not be read', async () => {
    versions = {
      c3: [3, PATH, 'one!\n', 'c2'],
      c2: [2, PATH, '1\n', 'c1'],
      c1: [1, PATH, 'uno\n'],
    };
    const walk = start('c3', range(1));
    await walk.next(() => true);
    versions['c2'] = [2, PATH, '1\n', 'gone'];
    await expect(walk.next(() => true)).rejects.toThrow();
    expect(found(walk)).toEqual(['c3 a.md:1-1']);
    expect(walk).toMatchObject({ scanned: 1, isDone: false });

    versions['c2'] = [2, PATH, '1\n', 'c1'];
    expect(found(await finish(walk))).toEqual(['c3 a.md:1-1', 'c2 a.md:1-1', 'c1 a.md:1-1']);
  });

  it('goes on with all sides when it was not to be told who made one of them', async () => {
    versions = {
      m: [5, PATH, 'one!\n', 'a', 'b'],
      a: [4, PATH, 'uno\n'],
      b: [3, PATH, 'eins\n'],
    };
    const walk = start('m', range(1));
    refused = 'b';
    await expect(walk.next(() => true)).rejects.toBe('refused');

    refused = null;
    expect(found(await finish(walk))).toEqual(['m a.md:1-1', 'a a.md:1-1', 'b a.md:1-1']);
  });

  it('stops before a version that may have the lines as they are', async () => {
    versions = {
      c2: [2, PATH, '1\n', 'c1'],
      c1: [1, PATH, '1\n', '? too large'],
    };
    const walk = start('c2', range(1));

    expect(await walk.next(() => true)).toBeNull();
    expect(await walk.next(() => true)).toEqual({ unknown: '? too large' });
    expect(walk).toMatchObject({ hits: [], origin: null, isDone: false });
  });
});
