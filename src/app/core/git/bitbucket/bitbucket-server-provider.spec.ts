import { TestBed } from '@angular/core/testing';

import { RepoSlug, TreeEntry } from '../../models';
import { AccessTokens } from '../access-tokens';
import { BitbucketServerProvider } from './bitbucket-server-provider';

const slug: RepoSlug = {
  provider: 'bitbucket-server',
  owner: 'ENG',
  repo: 'rocket',
  host: 'https://bitbucket.example.com',
};

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('BitbucketServerProvider', () => {
  let provider: BitbucketServerProvider;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    provider = TestBed.inject(BitbucketServerProvider);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is never auto-detected (self-hosted only)', () => {
    expect(provider.canHandle()).toBe(false);
    expect(provider.parseUrl()).toBeNull();
  });

  it('lists branch names following the paged starts', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ displayId: 'develop' }, { displayId: 'main' }],
          isLastPage: false,
          nextPageStart: 2,
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [{ displayId: 'release/1.0' }], isLastPage: true }),
      );

    const list = await provider.listBranches(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://bitbucket.example.com/rest/api/1.0/projects/ENG/repos/rocket/branches?orderBy=ALPHABETICAL&limit=100&start=0',
    );
    expect(fetchMock.mock.calls[1][0]).toContain('start=2');
    expect(list).toEqual({ names: ['develop', 'main', 'release/1.0'], truncated: false });
  });

  it('lists tags with the commits they point at', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ values: [{ displayId: 'v1.0.0', latestCommit: 'abc' }], isLastPage: true }),
    );

    const list = await provider.listTags(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://bitbucket.example.com/rest/api/1.0/projects/ENG/repos/rocket/tags?orderBy=MODIFICATION&limit=100&start=0',
    );
    expect(list).toEqual({ tags: [{ name: 'v1.0.0', sha: 'abc' }], truncated: false });
  });

  it('maps metadata with the default branch', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          slug: 'rocket',
          name: 'rocket',
          project: { key: 'ENG', name: 'Engineering' },
          links: { self: [{ href: 'https://bitbucket.example.com/projects/ENG/repos/rocket' }] },
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ displayId: 'main' }));

    const metadata = await provider.getMetadata(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://bitbucket.example.com/rest/api/1.0/projects/ENG/repos/rocket',
    );
    expect(metadata).toMatchObject({ fullName: 'ENG/rocket', defaultBranch: 'main' });
  });

  it.each([
    ['there is none', 404],
    ['the repository is empty', 204],
  ])('falls back to main when %s', async (_, status) => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ slug: 'rocket', project: { key: 'ENG' } }))
      .mockResolvedValueOnce(new Response(null, { status }));

    expect((await provider.getMetadata(slug)).defaultBranch).toBe('main');
  });

  it('does not guess the default branch when the request for it fails', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ slug: 'rocket', project: { key: 'ENG' } }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));

    await expect(provider.getMetadata(slug)).rejects.toMatchObject({ kind: 'rate-limited' });
  });

  it('resolves the tree commit then lists flat file paths', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ values: [{ id: 'c1' }] })) // firstCommitId
      .mockResolvedValueOnce(
        jsonResponse({ values: ['README.md', 'src/app.ts'], isLastPage: true }),
      );

    const tree = await provider.getTree(slug, 'main');

    expect(fetchMock.mock.calls[0][0]).toContain('/commits?until=main&limit=1');
    expect(fetchMock.mock.calls[1][0]).toContain('/files?at=c1&limit=1000&start=0');
    expect(tree.commit).toBe('c1');
    expect(tree.entries).toEqual([
      { path: 'README.md', name: 'README.md', kind: 'file', sha: 'c1' },
      { path: 'src/app.ts', name: 'app.ts', kind: 'file', sha: 'c1' },
    ]);
  });

  it('fetches raw content addressed by commit', async () => {
    fetchMock.mockResolvedValue(new Response('content\n', { status: 200 }));
    const entry: TreeEntry = { path: 'a.txt', name: 'a.txt', kind: 'file', sha: 'c1' };

    const file = await provider.getFile(slug, entry);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://bitbucket.example.com/projects/ENG/repos/rocket/raw/a.txt?at=c1',
    );
    expect(file).toMatchObject({ kind: 'text', text: 'content\n', sha: 'c1' });
  });

  it('lists commits with start/until/path and maps timestamps', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          {
            id: 'c1',
            displayId: 'c1',
            message: 'feat: x',
            author: { name: 'Ada', emailAddress: 'ada@example.com' },
            authorTimestamp: 1735689600000,
            parents: [{ id: 'p1' }],
          },
        ],
      }),
    );

    const commits = await provider.listCommits(slug, {
      ref: 'main',
      path: 'README.md',
      page: 2,
      perPage: 30,
    });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('start')).toBe('30');
    expect(url.searchParams.get('until')).toBe('main');
    expect(url.searchParams.get('path')).toBe('README.md');
    expect(commits[0]).toMatchObject({
      sha: 'c1',
      authorName: 'Ada',
      authorEmail: 'ada@example.com',
      parentShas: ['p1'],
    });
    expect(commits[0].authoredAt).toBe('2025-01-01T00:00:00.000Z');
  });

  it('fills the requested page even when the instance caps the limit', async () => {
    // A Data Center instance may serve fewer values than requested (hard page
    // limits) while isLastPage says history continues. The provider must keep
    // reading from nextPageStart until the window is full — otherwise callers
    // would both skip commits and mistake the short page for end-of-history.
    const commit = (id: string) => ({ id, displayId: id, authorTimestamp: 0 });
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ values: [commit('c1'), commit('c2')], isLastPage: false, nextPageStart: 2 }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [commit('c3'), commit('c4')], isLastPage: false, nextPageStart: 4 }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [commit('c5')], isLastPage: false }));

    const commits = await provider.listCommits(slug, { ref: 'main', perPage: 5 });

    expect(commits.map((c) => c.sha)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5']);
    const requested = fetchMock.mock.calls.map((call) => {
      const url = new URL(call[0] as string);
      return { start: url.searchParams.get('start'), limit: url.searchParams.get('limit') };
    });
    expect(requested).toEqual([
      { start: '0', limit: '5' },
      { start: '2', limit: '3' },
      { start: '4', limit: '1' },
    ]);
  });

  it('returns a short page as-is when history genuinely ends', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        values: [{ id: 'c1', displayId: 'c1', authorTimestamp: 0 }],
        isLastPage: true,
      }),
    );

    const commits = await provider.listCommits(slug, { perPage: 5 });

    expect(commits.map((c) => c.sha)).toEqual(['c1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('compares a commit with the parent it is given, on every page', async () => {
    const page = (name: string, rest: object): Response =>
      jsonResponse({ values: [{ type: 'ADD', path: { toString: name } }], ...rest });
    fetchMock
      .mockResolvedValueOnce(page('a.ts', { isLastPage: false, nextPageStart: 1 }))
      .mockResolvedValueOnce(page('b.ts', { isLastPage: true }));

    const files = await provider.getCommitFiles(slug, 'c1', 'p2');

    expect(files).toEqual([
      { path: 'a.ts', status: 'added' },
      { path: 'b.ts', status: 'added' },
    ]);
    for (const [address] of fetchMock.mock.calls) {
      const url = new URL(String(address));
      expect(url.pathname).toMatch(/\/commits\/c1\/changes$/);
      expect(url.searchParams.get('since')).toBe('p2');
    }
  });

  it('maps commit changes including renames', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        isLastPage: true,
        values: [
          { type: 'RENAME', path: { toString: 'src/new.ts' }, srcPath: { toString: 'src/old.ts' } },
          { type: 'MODIFY', path: { toString: 'README.md' } },
          { type: 'DELETE', path: { toString: 'gone.ts' } },
        ],
      }),
    );

    const files = await provider.getCommitFiles(slug, 'c1');

    expect(files).toEqual([
      { path: 'src/new.ts', status: 'renamed', previousPath: 'src/old.ts' },
      { path: 'README.md', status: 'modified' },
      { path: 'gone.ts', status: 'removed' },
    ]);
  });

  it('builds web links with the at parameter', () => {
    const links = provider.webLinks(slug, 'main', 'src/app.ts');
    expect(links.fileUrl).toBe(
      'https://bitbucket.example.com/projects/ENG/repos/rocket/browse/src/app.ts?at=main',
    );
  });

  it('authenticates with a host-keyed token', async () => {
    TestBed.inject(AccessTokens).setToken('https://bitbucket.example.com', 'http_token');
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ slug: 'rocket', name: 'rocket', project: { key: 'ENG', name: 'E' } }),
      )
      .mockResolvedValueOnce(jsonResponse({ displayId: 'main' }));

    await provider.getMetadata(slug);

    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer http_token' },
    });
  });

  it.each([401, 403])(
    'reports status %i as unauthorized, not as a missing file',
    async (status) => {
      fetchMock.mockImplementation(async () => jsonResponse({ errors: [] }, { status }));
      await expect(
        provider.getFileAtRef(slug, 'src/main.ts', 'a'.repeat(40)),
      ).rejects.toMatchObject({ kind: 'unauthorized' });
    },
  );

  it('maps 404s to not-found', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ errors: [] }, { status: 404 }));
    await expect(provider.getMetadata(slug)).rejects.toMatchObject({ kind: 'not-found' });
  });
});
