import { computed } from '@angular/core';

import { CommitInfo, RepoProviderError } from '../models';
import { HistoryLoader } from './history-loader';

const PAGE = 2;

function commit(sha: string): CommitInfo {
  return {
    sha,
    message: sha,
    summary: sha,
    authorName: 'Ada',
    authorEmail: null,
    authoredAt: '2026-01-01T00:00:00Z',
    htmlUrl: '',
    parentShas: [],
  };
}

describe('HistoryLoader', () => {
  /** What the host has per path, newest first. */
  let listing: Record<string, string[]>;
  let requests: string[];
  let arrivals: [string, string[]][];
  /** Requests (as `path#page`) that wait for {@link release}. */
  let held: Map<string, (() => void)[]>;
  let failing: Set<string>;
  let loader: HistoryLoader;

  beforeEach(() => {
    listing = { 'a.ts': ['a1', 'a2', 'a3', 'a4', 'a5'], 'b.ts': ['b1'], 'none.ts': [] };
    requests = [];
    arrivals = [];
    held = new Map();
    failing = new Set();
    loader = new HistoryLoader(
      PAGE,
      async (path, page) => {
        const request = `${path}#${page}`;
        requests.push(request);
        const answer = listing[path].slice((page - 1) * PAGE, page * PAGE).map(commit);
        if (held.has(request)) await new Promise<void>((done) => held.get(request)!.push(done));
        if (failing.has(request)) throw new RepoProviderError(`${request} failed`, 'network');
        return answer;
      },
      (path, commits) => arrivals.push([path, commits.map((c) => c.sha)]),
    );
  });

  const hold = (request: string): unknown => held.set(request, []);
  const release = (request: string): void => {
    for (const done of held.get(request)!) done();
    held.delete(request);
  };
  const shas = (path: string): string[] => loader.of(path).commits.map((c) => c.sha);
  const always = (): boolean => true;

  it('knows nothing before a path is asked for', () => {
    expect(loader.of('a.ts')).toMatchObject({ status: 'idle', commits: [], hasMore: false });
    expect(loader.of(null)).toBe(loader.of('a.ts'));
    expect(loader.loaded()).toEqual([]);
  });

  it('loads the first page once, whoever asks and whenever', async () => {
    hold('a.ts#1');
    const early = loader.load('a.ts');
    const late = loader.load('a.ts');
    expect(loader.of('a.ts').status).toBe('loading');

    release('a.ts#1');
    const expected = { status: 'ready', hasMore: true, error: null };
    expect(await early).toMatchObject(expected);
    expect(await late).toMatchObject(expected);
    expect((await loader.load('a.ts')).commits).toHaveLength(2);
    expect(requests).toEqual(['a.ts#1']);
  });

  it('tells an empty history from one that is not loaded', async () => {
    await loader.load('none.ts');
    await loader.load('none.ts');
    await loader.loadMore('none.ts');

    expect(loader.of('none.ts')).toMatchObject({ status: 'ready', hasMore: false, pages: 1 });
    expect(requests).toEqual(['none.ts#1']);
  });

  it('appends the next page, and shares that request as well', async () => {
    await loader.load('a.ts');
    hold('a.ts#2');
    const first = loader.loadMore('a.ts');
    const second = loader.loadMore('a.ts');
    expect(loader.of('a.ts').status).toBe('loading-more');
    expect(shas('a.ts')).toEqual(['a1', 'a2']); // still there while loading

    release('a.ts#2');
    await Promise.all([first, second]);
    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(requests).toEqual(['a.ts#1', 'a.ts#2']);
  });

  it('asks for nothing beyond the end', async () => {
    await loader.load('b.ts');
    expect(await loader.loadMore('b.ts')).toMatchObject({ status: 'ready', hasMore: false });
    expect(await loader.loadWhile('b.ts', always)).toMatchObject({ hasMore: false });
    expect(requests).toEqual(['b.ts#1']);
  });

  it('publishes everything that is left at once', async () => {
    await loader.load('a.ts');
    hold('a.ts#3');
    const all = loader.loadWhile('a.ts', always);
    await vi.waitFor(() => expect(requests).toContain('a.ts#3'));
    // The second page is there, but dependents recompute only once, at the end.
    expect(shas('a.ts')).toEqual(['a1', 'a2']);

    release('a.ts#3');
    expect(await all).toMatchObject({ status: 'ready', hasMore: false });
    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(arrivals).toEqual([
      ['a.ts', ['a1', 'a2']],
      ['a.ts', ['a3', 'a4', 'a5']],
    ]);
  });

  it('goes on to the end when all is asked for while one page is on its way', async () => {
    await loader.load('a.ts');
    hold('a.ts#2');
    const page = loader.loadMore('a.ts');
    const all = loader.loadWhile('a.ts', always);
    release('a.ts#2');

    await Promise.all([page, all]);
    expect(shas('a.ts')).toHaveLength(5);
    expect(requests).toEqual(['a.ts#1', 'a.ts#2', 'a.ts#3']);
  });

  it('goes on until the commit that is looked for is listed', async () => {
    await loader.load('a.ts');
    const asked: number[] = [];
    const missing = (commits: readonly CommitInfo[]): boolean =>
      asked.push(commits.length) > 0 && !commits.some(({ sha }) => sha === 'a4');

    expect(await loader.loadWhile('a.ts', missing)).toMatchObject({
      status: 'ready',
      hasMore: true,
    });
    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(asked).toEqual([4]); // all of them, not only the new ones
  });

  it.each(['first', 'last'])('goes on for whoever wants more, though they ask %s', async (when) => {
    await loader.load('a.ts');
    hold('a.ts#2');
    const wanted = [always, (): boolean => false];
    if (when === 'last') wanted.reverse();
    const runs = wanted.map((goOn) => loader.loadWhile('a.ts', goOn));
    release('a.ts#2');

    for (const { commits } of await Promise.all(runs)) expect(commits).toHaveLength(5);
  });

  it('stops loading all once that is no longer wanted, with what has arrived', async () => {
    await loader.load('a.ts');
    let wanted = true;
    hold('a.ts#2');
    const all = loader.loadWhile('a.ts', () => wanted);
    wanted = false; // as when another file is opened
    release('a.ts#2');

    expect(await all).toMatchObject({ status: 'ready', hasMore: true });
    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(requests).toEqual(['a.ts#1', 'a.ts#2']);
  });

  it('lists no commit twice when somebody pushes between two pages', async () => {
    await loader.load('a.ts');
    listing['a.ts'].unshift('a0'); // moves a2 on to the second page
    await loader.loadWhile('a.ts', always);

    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(arrivals.at(-1)).toEqual(['a.ts', ['a3', 'a4', 'a5']]);
  });

  it('keeps the pages that arrived when a later one fails, and goes on from there', async () => {
    await loader.load('a.ts');
    failing.add('a.ts#3');

    expect(await loader.loadWhile('a.ts', always)).toMatchObject({
      status: 'error',
      error: { message: 'a.ts#3 failed', kind: 'network' },
      hasMore: true,
    });
    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4']);

    failing.clear();
    expect(await loader.loadMore('a.ts')).toMatchObject({ status: 'ready', error: null });
    expect(shas('a.ts')).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
    expect(requests).toEqual(['a.ts#1', 'a.ts#2', 'a.ts#3', 'a.ts#3']);
  });

  it('asks again for a first page that failed', async () => {
    failing.add('a.ts#1');
    expect(await loader.load('a.ts')).toMatchObject({ status: 'error', pages: 0 });
    expect(arrivals).toEqual([]);

    failing.clear();
    expect(await loader.load('a.ts')).toMatchObject({ status: 'ready', error: null, pages: 1 });
  });

  it('serves the loaded pages after a later one failed, and lets the message stand', async () => {
    await loader.load('a.ts');
    failing.add('a.ts#2');
    await loader.loadMore('a.ts');

    // Blame asks again as soon as there is more to work with.
    const error = { message: 'a.ts#2 failed' };
    expect(await loader.load('a.ts')).toMatchObject({ error, pages: 1 });
    expect(shas('a.ts')).toEqual(['a1', 'a2']);
    expect(requests).toEqual(['a.ts#1', 'a.ts#2']);
  });

  it('keeps paths apart', async () => {
    hold('a.ts#1');
    const a = loader.load('a.ts');
    await loader.load('b.ts');
    expect(loader.of('a.ts').status).toBe('loading');
    expect(shas('b.ts')).toEqual(['b1']);
    expect(loader.loaded().map(([path]) => path)).toEqual(['b.ts']);

    release('a.ts#1');
    await a;
    expect(shas('a.ts')).toEqual(['a1', 'a2']);
  });

  it('forgets everything on clear, also what is still on its way', async () => {
    hold('a.ts#1');
    const stale = loader.load('a.ts');
    loader.clear();
    listing['a.ts'] = ['other']; // the same path in another repository
    const fresh = loader.load('a.ts');
    release('a.ts#1');

    expect(await stale).toMatchObject({ status: 'idle', commits: [] });
    expect(await fresh).toMatchObject({ status: 'ready' });
    expect(shas('a.ts')).toEqual(['other']);
    expect(arrivals).toEqual([['a.ts', ['other']]]);
  });

  it('forgets a failure as well that is still on its way on clear', async () => {
    hold('a.ts#1');
    failing.add('a.ts#1');
    const stale = loader.load('a.ts');
    loader.clear();
    const fresh = loader.load('b.ts');
    release('a.ts#1');
    await Promise.all([stale, fresh]);

    expect(loader.of('a.ts')).toMatchObject({ status: 'idle', error: null });
  });

  it('is reactive, across a clear as well', async () => {
    const shown = computed(() => loader.of('b.ts').commits.length);
    expect(shown()).toBe(0);
    await loader.load('b.ts');
    expect(shown()).toBe(1);
    loader.clear();
    expect(shown()).toBe(0);
    await loader.load('b.ts');
    expect(shown()).toBe(1);
  });

  it('stops paging on when it is cleared meanwhile', async () => {
    await loader.load('a.ts');
    hold('a.ts#2');
    const all = loader.loadWhile('a.ts', always);
    loader.clear();
    release('a.ts#2');
    await all;

    expect(requests).toEqual(['a.ts#1', 'a.ts#2']);
    expect(loader.of('a.ts').status).toBe('idle');
  });
});
