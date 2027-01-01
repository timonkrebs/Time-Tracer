import { findRenames } from './renames';

const EMPTY = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** Files whose content is keyed by their oid. */
function files(entries: Record<string, string>) {
  return Object.entries(entries).map(([path, oid]) => ({ path, oid }));
}

/** Reads contents from a table; anything not in it is binary. */
const from =
  (texts: Record<string, string> = {}) =>
  (oid: string): Promise<string | null> =>
    Promise.resolve(texts[oid] ?? null);

/** `count` distinct lines, the first `changed` of them reworded. */
const text = (count: number, changed = 0): string =>
  Array.from(
    { length: count },
    (_, i) => `${i < changed ? 'reworded' : 'original'} line ${i}`,
  ).join('\n');

describe('findRenames', () => {
  it('pairs a removed file with an added one of the same content', async () => {
    const renames = await findRenames(
      files({ 'old/name.ts': 'aaa', 'gone.ts': 'bbb' }),
      files({ 'fresh.ts': 'ccc', 'new/title.ts': 'aaa' }),
      from(),
    );
    expect([...renames]).toEqual([['new/title.ts', 'old/name.ts']]);
  });

  it('keeps identical files apart by their file name', async () => {
    const renames = await findRenames(
      files({ 'a/LICENSE': 'mit', 'a/COPYING': 'mit' }),
      files({ 'b/COPYING': 'mit', 'b/LICENSE': 'mit' }),
      from(),
    );
    expect(Object.fromEntries(renames)).toEqual({
      'b/COPYING': 'a/COPYING',
      'b/LICENSE': 'a/LICENSE',
    });
  });

  it('pairs empty files only when they keep their file name', async () => {
    const renames = await findRenames(
      files({ 'a/__init__.py': EMPTY, 'a/py.typed': EMPTY }),
      files({ 'b/__init__.py': EMPTY, 'b/.gitkeep': EMPTY }),
      from({ [EMPTY]: '' }),
    );
    expect([...renames]).toEqual([['b/__init__.py', 'a/__init__.py']]);
  });

  it('recognizes a file that was edited while it moved', async () => {
    const renames = await findRenames(
      files({ 'src/a.ts': 'before' }),
      files({ 'lib/b.ts': 'after' }),
      from({ before: text(10), after: text(10, 4) }),
    );
    expect([...renames]).toEqual([['lib/b.ts', 'src/a.ts']]);
  });

  it('does not pair files that share less than half of their content', async () => {
    const renames = await findRenames(
      files({ 'src/a.ts': 'before' }),
      files({ 'lib/a.ts': 'after' }),
      from({ before: text(10), after: text(10, 6) }),
    );
    expect(renames.size).toBe(0);
  });

  it('does not take a file for a much larger one that has all of its lines', async () => {
    const renames = await findRenames(
      files({ 'license.ts': 'part' }),
      files({ 'lib/a.ts': 'whole' }),
      from({ part: text(10), whole: text(30) }),
    );
    expect(renames.size).toBe(0);
  });

  it.each([
    [10, 1],
    [1, 10],
  ])('counts a line as often as both have it (%d and %d times)', async (before, after) => {
    const lines = (count: number, other: string): string =>
      Array.from({ length: 10 }, (_, i) => (i < count ? 'the same' : `${other} ${i}`)).join('\n');
    const renames = await findRenames(
      files({ 'a.ts': 'before' }),
      files({ 'b.ts': 'after' }),
      from({ before: lines(before, 'old one'), after: lines(after, 'new one') }),
    );
    expect(renames.size).toBe(0);
  });

  it('is not misled by braces and blank lines', async () => {
    const boilerplate = '\n}\n\n}\n\n}\n\n}\n\n}\n\n}\n';
    const renames = await findRenames(
      files({ 'a.ts': 'before' }),
      files({ 'b.ts': 'after' }),
      from({
        before: `function computeOwnership() {${boilerplate}`,
        after: `const renderedTreemapTiles = 1;${boilerplate}`,
      }),
    );
    expect(renames.size).toBe(0);
  });

  it('gives each file to its most similar partner', async () => {
    const renames = await findRenames(
      files({ 'one.ts': 'one', 'two.ts': 'two' }),
      files({ 'x.ts': 'x', 'y.ts': 'y' }),
      from({ one: text(20, 0), two: text(20, 8), x: text(20, 7), y: text(20, 1) }),
    );
    expect(Object.fromEntries(renames)).toEqual({ 'x.ts': 'two.ts', 'y.ts': 'one.ts' });
  });

  it('prefers the unchanged file name over a slightly better match', async () => {
    const renames = await findRenames(
      files({ 'src/index.ts': 'index' }),
      files({ 'lib/index.ts': 'moved', 'lib/other.ts': 'other' }),
      from({ index: text(20), moved: text(20, 3), other: text(20, 2) }),
    );
    expect([...renames]).toEqual([['lib/index.ts', 'src/index.ts']]);
  });

  it('does not prefer it where less than three quarters are the same', async () => {
    const renames = await findRenames(
      files({ 'src/index.ts': 'index' }),
      files({ 'lib/index.ts': 'moved', 'lib/other.ts': 'other' }),
      from({ index: text(20), moved: text(20, 6), other: text(20, 2) }),
    );
    expect([...renames]).toEqual([['lib/other.ts', 'src/index.ts']]);
  });

  it('decides a draw by the file name', async () => {
    const renames = await findRenames(
      files({ 'docs/copied.md': 'before', 'docs/guide.md': 'before' }),
      files({ 'manual/guide.md': 'after' }),
      from({ before: text(10), after: text(10, 4) }),
    );
    expect([...renames]).toEqual([['manual/guide.md', 'docs/guide.md']]);
  });

  it('goes by the content alone where several files had the name', async () => {
    const renames = await findRenames(
      files({ 'a/index.ts': 'worse', 'b/index.ts': 'worst', 'b/start.ts': 'best' }),
      files({ 'c/index.ts': 'after' }),
      from({ after: text(10), best: text(10, 1), worse: text(10, 2), worst: text(10, 3) }),
    );
    expect([...renames]).toEqual([['c/index.ts', 'b/start.ts']]);
  });

  it('follows a large move file by file without comparing everything', async () => {
    const names = Array.from({ length: 300 }, (_, i) => `file${i}.ts`);
    const removed = names.map((name, i) => ({ path: `src/${name}`, oid: `old${i}` }));
    const added = names.map((name, i) => ({ path: `lib/${name}`, oid: `new${i}` }));
    const read = vi.fn((oid: string) =>
      Promise.resolve(`${oid.slice(0, 3)} import\n${text(10).replace(/^/gm, oid.slice(3))}`),
    );
    const renames = await findRenames(removed, added, read);
    expect(renames.size).toBe(300);
    expect(renames.get('lib/file7.ts')).toBe('src/file7.ts');
    expect(read).toHaveBeenCalledTimes(600);
  });

  it('also follows a large move of files that all have the same name', async () => {
    const files = (dir: string, oid: string) =>
      Array.from({ length: 60 }, (_, i) => ({ path: `${dir}/${i}/index.ts`, oid: `${oid}${i}` }));
    const renames = await findRenames(files('src', 'old'), files('lib', 'new'), (oid) =>
      Promise.resolve(`${oid.slice(0, 3)} import\n${text(10).replace(/^/gm, oid.slice(3))}`),
    );
    expect(renames.size).toBe(60);
    expect(renames.get('lib/7/index.ts')).toBe('src/7/index.ts');
  });

  it('finds them in a large move that has given edited files new names', async () => {
    const files = (name: string, place: (i: number) => number) =>
      Array.from({ length: 500 }, (_, i) => ({ path: `${name}${place(i)}.ts`, oid: name + i }));
    const removed = files('old', (i) => i);
    const added = files('new', (i) => (i * 7) % 500);
    const renames = await findRenames(removed, added, (oid) =>
      Promise.resolve(`${oid.slice(0, 3)} import\n${text(10).replace(/^/gm, oid.slice(3))}`),
    );
    expect(renames.size).toBe(500);
    expect(renames.get('new21.ts')).toBe('old3.ts');
  });

  it('leaves unrelated mass changes alone instead of reading them all', async () => {
    const removed = Array.from({ length: 1001 }, (_, i) => ({ path: `a${i}.ts`, oid: `old${i}` }));
    const added = Array.from({ length: 1000 }, (_, i) => ({ path: `b${i}.ts`, oid: `new${i}` }));
    const read = vi.fn(from());
    expect((await findRenames(removed, added, read)).size).toBe(0);
    expect(read).not.toHaveBeenCalled();
  });

  it('gives up before the files take too much memory', async () => {
    const long = 'x'.repeat(40_000_000);
    const read = vi.fn((oid: string) => Promise.resolve(oid + long));
    const removed = files({ 'a.sql': 'a', 'b.sql': 'b', 'c.sql': 'c', 'd.sql': 'd' });
    expect((await findRenames(removed, files({ 'e.sql': 'e' }), read)).size).toBe(0);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('compares a single file with many more', async () => {
    const removed = Array.from({ length: 1900 }, (_, i) => ({ path: `a${i}.js`, oid: `old${i}` }));
    const renames = await findRenames(removed, files({ 'b.ts': 'after' }), (oid) =>
      Promise.resolve(oid === 'old321' ? text(10) : oid === 'after' ? text(10, 2) : oid),
    );
    expect([...renames]).toEqual([['b.ts', 'a321.js']]);
  });

  it('finds a file that has only got another ending, like very many at once', async () => {
    const removed = Array.from({ length: 2000 }, (_, i) => ({ path: `a${i}.js`, oid: `old${i}` }));
    const read = vi.fn(from({ old7: text(10), after: text(10, 2) }));
    const renames = await findRenames(removed, files({ 'lib/a7.ts': 'after' }), read);
    expect([...renames]).toEqual([['lib/a7.ts', 'a7.js']]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('goes by the names first where a mass change has given many files another ending', async () => {
    const contents: Record<string, string> = {};
    // 300 files that share 100 names, and 300 that end in .js at first and in .ts then.
    const all = (time: string, ending: string, length: number) =>
      Array.from({ length: 300 }, (_, i) => [`${i}/a${i % 100}.js`, `b${i}.${ending}`])
        .flat()
        .map((name) => {
          const oid = `${time} ${name}`;
          contents[oid] = text(length).replaceAll('line', name.split('.')[0]);
          return { path: `${time}/${name}`, oid };
        });
    const removed = all('old', 'js', 10);
    const renames = await findRenames(removed, all('new', 'ts', 11), from(contents));
    expect(renames.size).toBe(600);
    expect(renames.get('new/207/a7.js')).toBe('old/207/a7.js');
    expect(renames.get('new/b7.ts')).toBe('old/b7.js');
  });

  it('does not even pair up the files of a mass change', async () => {
    let looks = 0;
    const counted = (prefix: string) =>
      Array.from({ length: 400 }, (_, i) => ({
        path: `${prefix}${i}.ts`,
        get oid() {
          looks++;
          return `${prefix}${i}`;
        },
      }));
    await findRenames(counted('old'), counted('new'), from());
    expect(looks).toBeLessThan(800 * 10); // all pairs would take 320,000
  });

  it('does not compare binary files by content', async () => {
    const renames = await findRenames(files({ 'a.png': 'one' }), files({ 'b.png': 'two' }), from());
    expect(renames.size).toBe(0);
  });
});
