import { GitProvider } from '../git/git-provider';
import {
  CommitFileChange,
  FullCommit,
  RepoFile,
  RepoProviderError,
  RepoSlug,
  isFull,
} from '../models';
import { FakePast, Served, commit, inLine } from './fake-past';
import { FilePast } from './file-past';
import { HistoryLoader } from './history-loader';

const always = (): boolean => true;

describe('FilePast', () => {
  let slug: RepoSlug;
  let requests: string[];
  let past: FilePast;
  let histories: HistoryLoader;

  /**
   * A repository at `tip`, on a host or in a local folder. Each request is noted. What was
   * asked for once is known, as in the store.
   */
  function open(
    repository: FakePast,
    tip: string,
    as?: Served,
    {
      change = (_path: string, _sha: string, file: RepoFile): RepoFile => file,
      /** What the host lists of the changes of a commit, compared with a parent. */
      list = (all: CommitFileChange[], _parent?: string): CommitFileChange[] => all,
      /** Whether it leaves files out of its trees, and says so. */
      isCut = false,
    } = {},
  ): void {
    const provider = {} as Parameters<FakePast['serve']>[0];
    repository.serve(provider, tip, as);
    const commits = new Map<string, FullCommit>();
    const files = new Map<string, RepoFile>();
    const note = <T>(request: string, answer: T): T => (requests.push(request), answer);
    slug = { provider: 'github', owner: 'acme', repo: 'rocket' };
    requests = [];
    histories = new HistoryLoader(
      30,
      (path, page, from) =>
        note(
          `list ${path} from ${from ?? 'main'}${page > 1 ? ` #${page}` : ''}`,
          provider.listCommitsResult({ ref: from ?? 'main', path, page }),
        ),
      (_path, loaded) => loaded.filter(isFull).forEach((entry) => commits.set(entry.sha, entry)),
    );
    past = new FilePast({
      histories,
      repo: () => ({ slug, provider: provider as unknown as GitProvider }),
      ref: () => 'main',
      commit: async (sha) => {
        const known = commits.get(sha);
        if (known) return known;
        const full = await note(`commit ${sha}`, provider.commitResult(sha));
        commits.set(sha, full);
        return full;
      },
      known: (listed) => commits.get(listed.sha) ?? listed,
      file: async (path, sha) => {
        const known = files.get(`${path} at ${sha}`);
        if (known) return known;
        try {
          const read = await note(`${path} at ${sha}`, provider.fileAtRefResult(path, sha));
          const file = change(path, sha, read);
          files.set(`${path} at ${sha}`, file);
          return file;
        } catch (error) {
          if ((error as RepoProviderError).kind === 'not-found') return null;
          throw error;
        }
      },
      changes: async (sha, parent) => {
        const request = `changes of ${sha}${parent ? ` since ${parent}` : ''}`;
        return list(await note(request, provider.commitFilesResult(sha, parent)), parent);
      },
      tree: async (sha) =>
        note(`tree of ${sha}`, isCut ? null : (await provider.treeResult(sha)).entries),
    });
  }

  /**
   * The versions before the one that `sha` has made, as `[path, text, who made it]`, or why
   * one cannot be told.
   */
  async function before(
    path: string,
    sha: string,
    { text = '', wanted = always, enough = Infinity } = {},
  ): Promise<(string | (string | undefined)[])[]> {
    const maker = (await past.maker(path, sha))!;
    expect(maker.sha).toBe(sha);
    const found = [];
    for await (const earlier of past.before({ path, text, maker }, wanted)) {
      if (found.push(earlier) >= enough) break;
    }
    const all = found.map(async (at) =>
      'unknown' in at ? at.unknown : [at.path, at.text, (await at.maker())?.sha],
    );
    return Promise.all(all);
  }

  describe('who made a version', () => {
    // x has left a.ts alone, and m has it from b1, the first of its parents.
    const repository = new FakePast([
      [commit('m', ['x', 'b2']), { 'a.ts': 'A\nB\n', 'x.ts': 'x\n' }],
      [commit('x', ['b1']), { 'a.ts': 'A\nB\n', 'x.ts': 'x\n' }],
      [commit('b2', ['b0']), { 'a.ts': 'A\nB\n' }],
      [commit('b1', ['b0']), { 'a.ts': 'A\nB\n' }],
      [commit('b0'), { 'a.ts': 'A\n' }],
    ]);

    it('is the commit itself where that is listed, without another request', async () => {
      open(repository, 'm');
      await histories.load('a.ts');
      expect((await past.maker('a.ts', 'b1'))?.sha).toBe('b1');
      expect((await past.maker('a.ts', 'main'))?.sha).toBe('b1');
      expect(requests).toEqual(['list a.ts from main']);
    });

    it('is found from the version, not from what the branch has', async () => {
      open(repository, 'm');
      expect((await past.maker('a.ts', 'b2'))?.sha).toBe('b2');
      expect((await past.maker('a.ts', 'x'))?.sha).toBe('b1');
      expect(requests).toEqual(['list a.ts from b2', 'list a.ts from x']);
    });

    it('is told by a local folder', async () => {
      open(repository, 'm', 'local');
      expect((await past.maker('a.ts', 'm'))?.sha).toBe('b1');
      expect(requests).toEqual([]);
    });

    it('is not a commit that is listed for what it did to an older name', async () => {
      const [c4, c3, c2, c1] = inLine('c4', 'c3', 'c2', 'c1');
      open(
        new FakePast([
          [c4, { 'a.ts': 'A\nB\nC\n' }],
          [c3, { 'b.ts': 'A\nB\nC\n' }],
          [c2, { 'a.ts': 'x\n', 'b.ts': 'A\nB\nC\n' }],
          [c1, { 'a.ts': 'x\n', 'b.ts': 'A\nB\n' }],
        ]),
        'c4',
        'gitlab',
      );
      await histories.load('a.ts');
      expect(histories.of('a.ts').commits.map(({ sha }) => sha)).toEqual(['c4', 'c2', 'c1']);
      expect((await past.maker('a.ts', 'c2'))?.sha).toBe('c1');
    });

    it('is not asked of the repository that was opened meanwhile', async () => {
      open(repository, 'm', 'gitlab');
      const maker = past.maker('a.ts', 'x');
      slug = { ...slug, repo: 'lander' };
      expect(await maker).toBeNull();
      expect(requests).toEqual(['a.ts at x']);
    });

    it('is nobody for a path that never was there', async () => {
      open(repository, 'm');
      expect(await past.maker('b.ts', 'm')).toBeNull();
    });
  });

  describe('on a single branch', () => {
    // Nothing but c3, c2 and c1 has changed a.ts; the others are between them.
    const [c3, x2, c2, x1, c1, x0] = inLine('c3', 'x2', 'c2', 'x1', 'c1', 'x0');
    const repository = new FakePast([
      [c3, { 'a.ts': '3\n' }],
      [x2, { 'a.ts': '2\n', x: '2' }],
      [c2, { 'a.ts': '2\n' }],
      [x1, { 'a.ts': '1\n', x: '1' }],
      [c1, { 'a.ts': '1\n' }],
      [x0, { x: '0' }],
    ]);

    it('is the next one in the listing', async () => {
      open(repository, 'c3');
      await histories.load('a.ts');
      expect(await before('a.ts', 'c3')).toEqual([['a.ts', '2\n', 'c2']]);
      expect(await before('a.ts', 'c2')).toEqual([['a.ts', '1\n', 'c1']]);
      expect(requests).toEqual(['list a.ts from main', 'a.ts at c2', 'a.ts at c1']);
    });

    it('is that of the parent, on a host that says along with the file who made it', async () => {
      open(repository, 'c3', 'gitlab');
      await histories.load('a.ts');
      expect(await before('a.ts', 'c3')).toEqual([['a.ts', '2\n', 'c2']]);
      expect(await before('a.ts', 'c2')).toEqual([['a.ts', '1\n', 'c1']]);
      expect(await before('a.ts', 'c1')).toEqual([]);
      expect(requests).toEqual([
        'list a.ts from main',
        ...['a.ts at c3', 'a.ts at x2'],
        ...['a.ts at c2', 'a.ts at x1'],
        ...['a.ts at c1', 'changes of c1'],
      ]);
    });

    it('is a merge that a host does not list', async () => {
      open(
        new FakePast([
          [commit('c1', ['m']), { 'a.ts': 'A\nB\n' }],
          [commit('m', ['b1', 'b2']), { 'a.ts': 'A\n' }],
          [commit('b2', ['b0']), { x: '2' }],
          [commit('b1', ['b0']), { x: '1' }],
          [commit('b0'), { x: '0' }],
        ]),
        'c1',
        'gitlab',
      );
      await histories.load('a.ts');
      expect(histories.of('a.ts').commits.map(({ sha }) => sha)).toEqual(['c1']);
      expect(await before('a.ts', 'c1')).toEqual([['a.ts', 'A\n', 'm']]);
    });

    it('is none where the path begins, once it is known not to be a new name', async () => {
      open(repository, 'c3');
      expect(await before('a.ts', 'c1')).toEqual([]);
      expect(requests).toEqual(['list a.ts from c1', 'changes of c1']);
    });

    it('is none before the first commit of all, without a request', async () => {
      open(repository, 'c3');
      expect(await before('x', 'x0')).toEqual([]);
      expect(requests).toEqual(['list x from x0']);
    });

    it('is on the next page', async () => {
      const all = inLine(...Array.from({ length: 40 }, (_, i) => `c${i}`));
      open(new FakePast(all.map((c, i) => [c, { 'a.ts': `${40 - i}\n` }])), 'c0');
      await histories.load('a.ts');
      expect(await before('a.ts', 'c29')).toEqual([['a.ts', '10\n', 'c30']]);
      expect(requests).toEqual(['list a.ts from main', 'list a.ts from main #2', 'a.ts at c30']);
    });
  });

  describe('along parallel branches', () => {
    const repository = new FakePast([
      [commit('m', ['b1', 'b2']), { 'a.ts': 'P1\nA\nP2\n' }],
      [commit('b2', ['b0']), { 'a.ts': 'A\nP2\n' }],
      [commit('b1', ['b0']), { 'a.ts': 'P1\nA\n' }],
      [commit('b0'), { 'a.ts': 'A\n' }],
    ]);

    it('is what each parent has', async () => {
      open(repository, 'm');
      await histories.load('a.ts');
      expect(await before('a.ts', 'm')).toEqual([
        ['a.ts', 'P1\nA\n', 'b1'],
        ['a.ts', 'A\nP2\n', 'b2'],
      ]);
      expect(requests).toEqual(['list a.ts from main', 'a.ts at b1', 'a.ts at b2']);
    });

    it('is told from what the first parent has', async () => {
      open(repository, 'm');
      const maker = (await past.maker('a.ts', 'm'))!;
      const sides = [];
      for await (const at of past.before({ path: 'a.ts', text: '', maker }, always)) {
        sides.push('unknown' in at ? at : at.isFirst);
      }
      expect(sides).toEqual([true, false]);
    });

    it('is not asked of the next parent by whoever has found enough', async () => {
      open(repository, 'm');
      await histories.load('a.ts');
      expect(await before('a.ts', 'm', { enough: 1 })).toHaveLength(1);
      expect(requests).toEqual(['list a.ts from main', 'a.ts at b1']);
    });

    it('is not the next one in the listing behind a merge', async () => {
      open(
        new FakePast([
          [commit('m', ['b1', 'b2']), { 'a.ts': 'P1\nA\nP2\n' }],
          [commit('b2', ['u2']), { 'a.ts': 'A\nP2\n' }],
          [commit('b1', ['u1']), { 'a.ts': 'P1\nA\n' }],
          [commit('u2', ['b0']), { 'a.ts': 'A\n', x: '2' }],
          [commit('u1', ['b0']), { 'a.ts': 'A\n', x: '1' }],
          [commit('b0'), { 'a.ts': 'A\n' }],
        ]),
        'm',
      );
      await histories.load('a.ts');
      expect(await before('a.ts', 'b2')).toEqual([['a.ts', 'A\n', 'b0']]);
      expect(requests).toEqual(['list a.ts from main', 'list a.ts from b2', 'a.ts at b0']);
    });

    // GitLab lists what every branch did to a path one after the other, and no merge.
    it.each(['azure', 'gitlab'] as const)('is not the next one in any listing: %s', async (as) => {
      open(repository, 'm', as);
      await histories.load('a.ts');
      expect(await before('a.ts', 'm')).toEqual([
        ['a.ts', 'P1\nA\n', 'b1'],
        ['a.ts', 'A\nP2\n', 'b2'],
      ]);
      expect(await before('a.ts', 'b2')).toEqual([['a.ts', 'A\n', 'b0']]);
      expect(await before('a.ts', 'b1')).toEqual([['a.ts', 'A\n', 'b0']]);
      expect(requests.filter((request) => request.startsWith('list'))).toHaveLength(1);
    });

    it('is in a local folder not the next in the listing, which can be another branch’s', async () => {
      open(
        new FakePast([
          [commit('c', ['m']), { 'a.ts': 'A\nC\n' }],
          [commit('m', ['b0', 's']), { 'a.ts': 'A\n' }], // without what s did
          [commit('s', ['b0']), { 'a.ts': 'S\n' }],
          [commit('b0'), { 'a.ts': 'A\n' }],
        ]),
        'c',
        'local',
      );
      await histories.load('a.ts');
      expect(histories.of('a.ts').commits.map(({ sha }) => sha)).toEqual(['c', 's', 'b0']);
      expect(await before('a.ts', 'c')).toEqual([['a.ts', 'A\n', 'b0']]);
    });

    it('is in a local folder the one that has the very same content', async () => {
      const files = { 'a.ts': 'P1\nA\nP2\n' };
      open(
        new FakePast([
          [commit('m', ['b1', 'b2']), files],
          [commit('b2', ['b0']), { 'old.ts': files['a.ts'] }],
          [commit('b1', ['b0']), { 'a.ts': 'P1\nA\n' }],
          [commit('b0'), { 'old.ts': 'A\n' }],
        ]),
        'm',
        'local',
      );
      const text = files['a.ts'];
      expect(await before('a.ts', 'm', { text })).toEqual([['old.ts', text, 'b2']]);
    });
  });

  describe('under another name', () => {
    const [c4, c3, c2, c1] = inLine('c4', 'c3', 'c2', 'c1');
    const moved = new FakePast([
      [c4, { 'src/new.ts': 'A\nB\nC\nD\n' }],
      [c3, { 'src/new.ts': 'A\nB\nC\n' }],
      [c2, { 'old.ts': 'A\nB\n' }],
      [c1, { 'old.ts': 'A\n' }],
    ]);

    it.each(['host', 'local'] as const)('goes on past a rename: %s', async (as) => {
      open(moved, 'c4', as);
      expect(await before('src/new.ts', 'c3')).toEqual([['old.ts', 'A\nB\n', 'c2']]);
      expect(await before('old.ts', 'c2')).toEqual([['old.ts', 'A\n', 'c1']]);
      const isAsked = requests.some((request) => request.startsWith('changes of'));
      expect(isAsked).toBe(as === 'host'); // a folder knows it by itself
    });

    it('asks a host only for what the commit has changed', async () => {
      open(moved, 'c4');
      await before('src/new.ts', 'c3');
      expect(requests).toEqual([
        'list src/new.ts from c3',
        'changes of c3',
        'old.ts at c2',
        'list old.ts from c2',
      ]);
    });

    // Bitbucket Server calls a copy a modified file.
    it.each(['added', 'modified'])('does not take a copy for a rename: %s', async (status) => {
      open(
        new FakePast([
          [commit('c2', ['c1']), { 'a.ts': 'A\n', 'b.ts': 'A\n' }],
          [commit('c1'), { 'a.ts': 'A\n' }],
        ]),
        'c2',
        'host',
        { list: () => [{ path: 'b.ts', status }] },
      );
      expect(await before('b.ts', 'c2')).toEqual([]);
    });

    it('follows a file that came back to its old name', async () => {
      const [d3, d2, d1] = inLine('d3', 'd2', 'd1');
      open(
        new FakePast([
          [d3, { 'a.ts': 'A\n' }],
          [d2, { 'b.ts': 'A\n' }],
          [d1, { 'a.ts': 'A\n' }],
        ]),
        'd3',
      );
      await histories.load('a.ts');
      expect(await before('a.ts', 'd3')).toEqual([['b.ts', 'A\n', 'd2']]);
      expect(await before('b.ts', 'd2')).toEqual([['a.ts', 'A\n', 'd1']]);
    });

    it('is a new file where another one was deleted', async () => {
      const [d3, d2, d1] = inLine('d3', 'd2', 'd1');
      open(
        new FakePast([
          [d3, { 'a.ts': 'A\n', 'b.ts': 'x\n' }],
          [d2, { 'b.ts': 'x\n' }],
          [d1, { 'a.ts': 'A\n', 'b.ts': 'x\n' }],
        ]),
        'd3',
      );
      await histories.load('a.ts');
      expect(await before('a.ts', 'd3')).toEqual([]);
    });

    // The trunk went on with old.ts, while a branch gave it another name.
    it.each([
      ['the first parent', ['trunk', 'side']],
      ['the second parent', ['side', 'trunk']],
    ])('knows what a merge has renamed since %s', async (_, parents) => {
      const repository = new FakePast([
        [commit('m', parents), { 'new.ts': 'A\nB\nC\nS\nM\n' }],
        [commit('trunk', ['b0']), { 'old.ts': 'A\nB\nC\nM\n' }],
        [commit('side', ['move']), { 'new.ts': 'A\nB\nC\nS\n' }],
        [commit('move', ['b0']), { 'new.ts': 'A\nB\nC\n' }],
        [commit('b0'), { 'old.ts': 'A\nB\nC\n' }],
      ]);
      const expected = [
        ['old.ts', 'A\nB\nC\nM\n', 'trunk'],
        ['new.ts', 'A\nB\nC\nS\n', 'side'],
      ];
      if (parents[0] === 'side') expected.reverse();
      for (const as of ['host', 'azure', 'local'] satisfies Served[]) {
        open(repository, 'm', as);
        expect(await before('new.ts', 'm')).toEqual(expected);
      }
    });

    it('compares a merge with the parent that has no such path', async () => {
      // git itself puts the file of the branch where the others have gone.
      open(
        new FakePast([
          [commit('m', ['trunk', 'side']), { 'src/a.ts': 'A\n', 'src/b.ts': 'B\n' }],
          [commit('side', ['b0']), { 'lib/a.ts': 'A\n', 'lib/b.ts': 'B\n' }],
          [commit('trunk', ['b0']), { 'src/a.ts': 'A\n' }],
          [commit('b0'), { 'lib/a.ts': 'A\n' }],
        ]),
        'm',
      );
      expect(await before('src/b.ts', 'm')).toEqual([['lib/b.ts', 'B\n', 'side']]);
      expect(requests).toEqual([
        'list src/b.ts from m',
        'src/b.ts at trunk',
        'changes of m',
        'src/b.ts at side',
        'changes of m since side',
        'lib/b.ts at side',
        'list lib/b.ts from side',
      ]);
    });
  });

  describe('taken for a new file by the host, as in very large commits', () => {
    const [c2, c1] = inLine('c2', 'c1');
    // More than every host looks through, although they make few pairs.
    const others = Array.from({ length: 411 }, (_, i) => ({
      path: `other/${i}`,
      status: i < 11 ? 'removed' : 'added',
    }));
    const unpaired = (all: CommitFileChange[]): CommitFileChange[] => [
      ...all.flatMap(({ path, status, previousPath }) =>
        previousPath
          ? [
              { path, status: 'added' },
              { path: previousPath, status: 'removed' },
            ]
          : [{ path, status }],
      ),
      ...others,
    ];
    /** The same with as many entries as a list that may have been cut. */
    const cut = (all: CommitFileChange[]): CommitFileChange[] => {
      const listed = unpaired(all);
      const more = { length: 500 - listed.length };
      return [...listed, ...Array.from(more, (_, i) => ({ path: `${i}`, status: 'added' }))];
    };
    const letters = [...'abcdefghijklmnopqrstuvwxyz'];

    it.each([
      ['', unpaired],
      [', even if the list may be cut', cut],
    ])('is found among the removed files of that name%s', async (_, list) => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n', x: '2\n' }],
        [c1, { 'lib/a.ts': 'A\nB\nX\n', 'lib/b.ts': 'A\nB\nC\n', x: '1\n' }],
      ]);
      open(repository, 'c2', 'host', { list });
      expect(await before('src/a.ts', 'c2')).toEqual([['lib/a.ts', 'A\nB\nX\n', 'c1']]);
      expect(requests).not.toContain('tree of c1');
    });

    it('is new unless one of them is alike', async () => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, { 'lib/a.ts': 'X\nY\nZ\n', 'lib/b.ts': 'A\nB\nC\n' }],
      ]);
      open(repository, 'c2', 'host', { list: unpaired });
      expect(await before('src/a.ts', 'c2')).toEqual([]);
      expect(requests).not.toContain('tree of c1');
    });

    it('is new in a commit that is not that large, and nothing is compared', async () => {
      const gone = letters.map((dir) => [`src/${dir}/a.ts`, 'A\nB\nX\n']);
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, Object.fromEntries(gone)],
      ]);
      const list = (): CommitFileChange[] => [
        { path: 'src/a.ts', status: 'added' },
        ...gone.map(([path]) => ({ path, status: 'removed' })),
        ...others.slice(0, 373), // 400 in all that were added or removed
        ...others.flatMap(({ path }) => [
          { path: `edited/${path}`, status: 'modified' },
          { path: `new/${path}`, status: 'renamed', previousPath: `old/${path}` },
          { path: `old/${path}`, status: 'removed' }, // as Azure does
        ]),
      ];
      open(repository, 'c2', 'host', { list });
      expect(await before('src/a.ts', 'c2')).toEqual([]);
      expect(requests.filter((request) => request.endsWith(' at c1'))).toEqual([]);
    });

    it('is found where another file was made from it as well, which the host has listed', async () => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n', 'src/first.ts': 'A\nB\nX\n' }],
        [c1, { 'lib/a.ts': 'A\nB\nX\n', 'old/a.ts': 'A\nB\nC\nX\n' }],
      ]);
      const list = (): CommitFileChange[] => [
        { path: 'src/a.ts', status: 'added' },
        { path: 'src/first.ts', status: 'renamed', previousPath: 'lib/a.ts' },
        { path: 'lib/a.ts', status: 'removed' }, // as Azure does, while it has compared
        { path: 'old/a.ts', status: 'removed' }, // this one, and found that it is not the source
      ];
      open(repository, 'c2', 'host', { list });
      expect(await before('src/a.ts', 'c2')).toEqual([['lib/a.ts', 'A\nB\nX\n', 'c1']]);
    });

    it('is new although more files of that name have moved than are compared', async () => {
      const texts = (folder: string) =>
        Object.fromEntries(letters.map((dir) => [`${folder}/${dir}/a.ts`, `${dir}\n`]));
      const repository = new FakePast([
        [c2, { ...texts('src'), 'src/a.ts': 'A\nB\nC\n' }],
        [c1, texts('lib')],
      ]);
      const list = (all: CommitFileChange[]): CommitFileChange[] => [
        ...all,
        ...Object.keys(texts('lib')).map((path) => ({ path, status: 'removed' })), // as Azure does
      ];
      open(repository, 'c2', 'host', { list });
      expect(await before('src/a.ts', 'c2')).toEqual([]);
    });

    it('is not told where more of that name are gone than are compared, and none is alike', async () => {
      const gone = letters.map((dir) => [`src/${dir}/a.ts`, `${dir}\n`]);
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, { ...Object.fromEntries(gone), 'lib/a.ts': 'A\nB\nX\n' }],
      ]);
      open(repository, 'c2', 'host', { list: unpaired });
      expect(await before('src/a.ts', 'c2')).toEqual([expect.stringContaining('so many files')]);

      // Nor where the list may be cut, and the host leaves files out of its trees as well.
      open(repository, 'c2', 'host', { list: cut, isCut: true });
      expect(await before('src/a.ts', 'c2')).toEqual([expect.stringContaining('so many files')]);
    });

    it('is the one most alike of those that have much in common, if its place tells nothing', async () => {
      const text = (name: string, end = '') => `${'the same\n'.repeat(9)}${name}\n${end}`;
      const names = letters.slice(0, 12);
      const repository = new FakePast([
        [c2, Object.fromEntries(names.map((n, i) => [`libs/${i}/package.json`, text(n, 'new\n')]))],
        [c1, Object.fromEntries(names.map((n) => [`packages/${n}/package.json`, text(n)]))],
      ]);
      open(repository, 'c2', 'host', { list: unpaired });
      expect(await before('libs/7/package.json', 'c2')).toEqual([
        ['packages/h/package.json', text('h'), 'c1'],
      ]);
    });

    // Those that a host has cut have a round number of entries.
    it.each<[string, number, { content?: string; isCut?: boolean }, string[][]]>([
      ['is told by the files that are gone', 300, {}, [['lib/a.ts', 'A\nB\nX\n', 'c1']]],
      ['is told by them, too', 3000, {}, [['lib/a.ts', 'A\nB\nX\n', 'c1']]],
      ['is new after all where none is alike', 300, { content: 'X\nY\nZ\n' }, []],
      ['is new after all where not all are listed', 300, { isCut: true }, []],
    ])(
      'in a list that may not be complete %s (%d)',
      async (_, length, { content = 'A\nB\nX\n', isCut = false }, expected) => {
        const repository = new FakePast([
          [c2, { 'src/a.ts': 'A\nB\nC\n' }],
          [c1, { 'lib/a.ts': content, 'lib/1': '1\n', 'lib/2': '2\n', 'lib/3': '3\n' }],
        ]);
        const others = Array.from({ length: length - 1 }, (_, i) => ({
          path: `src/${i}`,
          status: 'added',
        }));
        const list = () => [{ path: 'src/a.ts', status: 'added' }, ...others];
        open(repository, 'c2', 'host', { list, isCut });
        expect(await before('src/a.ts', 'c2')).toEqual(expected);
        expect(requests).not.toContain('changes of c2 since c1');
        expect(requests).toContain('tree of c1');
      },
    );

    it.each([200, 1234])('is new in a list that has not been cut (%d)', async (length) => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, { 'lib/a.ts': 'A\nB\nX\n' }],
      ]);
      const list = () =>
        Array.from({ length }, (_, i) => ({ path: i ? `src/${i}` : 'src/a.ts', status: 'added' }));
      open(repository, 'c2', 'host', { list });
      expect(await before('src/a.ts', 'c2')).toEqual([]);
      expect(requests).not.toContain('tree of c1');
    });

    it.each([
      ['in the same folder', 'lib/%/index.ts', 'src/%/index.ts'],
      ['one folder further up', 'packages/%/index.ts', 'packages/%/src/index.ts'],
      ['in a folder with a longer name', 'lib/%/index.ts', 'src/my.%/index.ts'],
      ['with another ending', 'lib/%/index.js', 'src/%/index.ts'],
      ['in a folder in capital letters', 'lib/%%/index.ts', 'src/%/index.ts'],
    ])('is found among many of that name, for it was %s', async (_, from, to) => {
      const at = (place: string, name: string): string =>
        place.replace('%%', name.toUpperCase()).replace('%', name);
      const all = (place: string, end: string): Record<string, string> =>
        Object.fromEntries(letters.map((name) => [at(place, name), `${name}1\n${name}2\n${end}`]));
      const repository = new FakePast([
        [c2, all(to, 'new\n')],
        [c1, all(from, '')],
      ]);
      open(repository, 'c2', 'host', { list: unpaired });
      expect(await before(at(to, 'z'), 'c2')).toEqual([[at(from, 'z'), 'z1\nz2\n', 'c1']]);
      expect(requests.filter((request) => request.endsWith('/index.ts at c1')).length).toBeLessThan(
        letters.length,
      );
    });
  });

  describe('left out of the list of what a commit has changed', () => {
    const [c2, c1] = inLine('c2', 'c1');
    const moved = new FakePast([
      [c2, { 'src/a.ts': 'A\nB\nC\n', 'src/b/index.ts': 'x\ny\nz\n' }],
      [c1, { 'lib/a.ts': 'A\nB\nX\n', 'lib/b/index.ts': 'x\ny\nz\n', 'lib/index.ts': '1\n' }],
    ]);
    const without = (path: string) => (all: CommitFileChange[]) =>
      all.filter((entry) => entry.path !== path);
    const others = Object.fromEntries(
      Array.from({ length: 20 }, (_, i) => [`lib/${i}.ts`, `${i}\n`]),
    );

    it('is looked for in the comparison with the parent', async () => {
      open(moved, 'c2', 'host', {
        list: (all, parent) => (parent ? all : without('src/a.ts')(all)),
      });
      expect(await before('src/a.ts', 'c2')).toEqual([['lib/a.ts', 'A\nB\nX\n', 'c1']]);
      expect(requests).not.toContain('tree of c1');
    });

    it('is told by the files of that name that are gone, if one of them is alike', async () => {
      open(moved, 'c2', 'host', { list: () => [] });
      expect(await before('src/a.ts', 'c2')).toEqual([['lib/a.ts', 'A\nB\nX\n', 'c1']]);
      expect(await before('src/b/index.ts', 'c2')).toEqual([['lib/b/index.ts', 'x\ny\nz\n', 'c1']]);
    });

    it.each([
      ['with the same content', 'old.ts', 'A\nB\nC\n'],
      ['with the name in other letters', 'lib/A.ts', 'A\nB\nX\n'],
      ['with another ending', 'lib/a.js', 'A\nB\nX\n'],
    ])('is told by a file %s that is gone, among many', async (_, path, text) => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, { ...others, [path]: text }],
      ]);
      open(repository, 'c2', 'host', { list: () => [] });
      expect(await before('src/a.ts', 'c2')).toEqual([[path, text, 'c1']]);
    });

    it('is the one with the same content, however many of its name are gone', async () => {
      const gone = Array.from({ length: 21 }, (_, i) => [`src/${i}/a.ts`, 'A\nB\nX\n']);
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, { ...Object.fromEntries(gone), 'old.ts': 'A\nB\nC\n' }],
      ]);
      open(repository, 'c2', 'host', { list: () => [] });
      expect(await before('src/a.ts', 'c2')).toEqual([['old.ts', 'A\nB\nC\n', 'c1']]);
    });

    it('is not told where the host does not list all files either', async () => {
      open(moved, 'c2', 'host', { list: () => [], isCut: true });
      expect(await before('src/a.ts', 'c2')).toEqual([expect.stringContaining('so many files')]);
    });

    it('is not told where none is', async () => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n' }],
        [c1, { 'lib/a.ts': 'X\nY\nZ\n', ...others }],
      ]);
      open(repository, 'c2', 'host', { list: () => [] });
      expect(await before('src/a.ts', 'c2')).toEqual([expect.stringContaining('so many files')]);
    });

    it('is new where hardly any file is gone, and none of these is alike', async () => {
      const repository = new FakePast([
        [c2, { 'src/a.ts': 'A\nB\nC\n', 'README.md': '1\n' }],
        [c1, { 'README.md': '1\n', 'old.ts': 'X\n' }],
      ]);
      open(repository, 'c2', 'host', { list: () => [] });
      expect(await before('src/a.ts', 'c2')).toEqual([]);
    });
  });

  it('knows a version that is too large, and passes over a binary one', async () => {
    const repository = new FakePast([
      [commit('m', ['b1', 'b2']), { a: '1\n2\n' }],
      [commit('b2', ['b0']), { a: '2\n' }],
      [commit('b1', ['b0']), { a: '1\n' }],
      [commit('b0'), { a: '0\n' }],
    ]);
    const change = (path: string, sha: string, file: RepoFile): RepoFile =>
      sha === 'b0' ? file : { kind: sha === 'b1' ? 'too-large' : 'binary', path, sha, size: 9e6 };
    for (const as of ['host', 'local'] satisfies Served[]) {
      open(repository, 'm', as, { change });
      expect(await before('a', 'm')).toEqual([expect.stringContaining('too large')]);
    }
  });

  it('asks for nothing more once nobody waits', async () => {
    const [c2, c1] = inLine('c2', 'c1');
    const repository = new FakePast([
      [c2, { 'new.ts': 'A\n' }],
      [c1, { 'old.ts': 'A\n' }],
    ]);
    open(repository, 'c2');
    await before('new.ts', 'c2');
    const all = [...requests];
    expect(all).toHaveLength(4);
    for (let last = 1; last < all.length - 1; last++) {
      open(repository, 'c2');
      await before('new.ts', 'c2', { wanted: () => requests.length < last });
      expect(requests).toEqual(all.slice(0, last));
    }
  });
});
