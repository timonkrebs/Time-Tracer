import { TestBed } from '@angular/core/testing';

import { RepoSlug, TreeEntry } from '../../models';
import { AccessTokens } from '../access-tokens';
import { BitbucketCloudProvider } from './bitbucket-cloud-provider';

const slug: RepoSlug = { provider: 'bitbucket', owner: 'acme', repo: 'rocket' };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('BitbucketCloudProvider', () => {
  let provider: BitbucketCloudProvider;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    provider = TestBed.inject(BitbucketCloudProvider);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps repository metadata', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        slug: 'rocket',
        name: 'Rocket',
        full_name: 'acme/rocket',
        description: 'a rocket',
        mainbranch: { name: 'develop' },
        links: { html: { href: 'https://bitbucket.org/acme/rocket' } },
      }),
    );

    const metadata = await provider.getMetadata(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/rocket',
    );
    expect(metadata).toMatchObject({ fullName: 'acme/rocket', defaultBranch: 'develop' });
  });

  it('lists branch names following the paged next links', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ name: 'develop' }, { name: 'main' }],
          next: 'https://api.bitbucket.org/2.0/repositories/acme/rocket/refs/branches?page=2',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [{ name: 'release/1.0' }] }));

    const list = await provider.listBranches(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/rocket/refs/branches?pagelen=100&sort=name',
    );
    expect(list).toEqual({ names: ['develop', 'main', 'release/1.0'], truncated: false });
  });

  it('lists tags with the commits they point at, skipping non-commit targets', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          { name: 'v1.0.0', target: { hash: 'abc', type: 'commit' } },
          // Defensive: a target that is not a commit must not reach the chips.
          { name: 'odd-tag-object', target: { hash: 'tag-obj', type: 'tag' } },
          { name: 'no-hash', target: {} },
        ],
      }),
    );

    const list = await provider.listTags(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/rocket/refs/tags?pagelen=100&sort=-target.date',
    );
    expect(list).toEqual({ tags: [{ name: 'v1.0.0', sha: 'abc' }], truncated: false });
  });

  it('resolves a slash-containing branch to its hash before listing the tree', async () => {
    // The /src endpoint decodes %2F and cuts the ref at the slash, so the
    // branch is resolved through refs/branches (which accepts the encoding)
    // and the tree is listed at the target hash instead.
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ name: 'feature/foo', target: { hash: 'cafebabe' } }))
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ path: 'README.md', type: 'commit_file', commit: { hash: 'cafebabe' } }],
        }),
      );

    const tree = await provider.getTree(slug, 'feature/foo');

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/rocket/refs/branches/feature%2Ffoo',
    );
    expect(String(fetchMock.mock.calls[1][0])).toContain('/src/cafebabe/');
    expect(tree.entries[0]).toMatchObject({ path: 'README.md', sha: 'cafebabe' });
    expect(tree.commit).toBe('cafebabe');
  });

  it('falls back to tags when a slash-containing ref is not a branch', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ type: 'error' }, { status: 404 }))
      .mockResolvedValueOnce(jsonResponse({ name: 'release/1.0', target: { hash: 'feedf00d' } }))
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ path: 'README.md', type: 'commit_file', commit: { hash: 'feedf00d' } }],
        }),
      );

    await provider.getTree(slug, 'release/1.0');

    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/rocket/refs/tags/release%2F1.0',
    );
    expect(String(fetchMock.mock.calls[2][0])).toContain('/src/feedf00d/');
  });

  it('does not look for a tag when it could not ask for the branch', async () => {
    fetchMock.mockResolvedValue(new Response('', { status: 429 }));

    await expect(provider.getTree(slug, 'feature/foo')).rejects.toMatchObject({
      kind: 'rate-limited',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('follows a slash-containing branch that has moved when the tree is loaded again', async () => {
    let head = 'c1';
    fetchMock.mockImplementation(async (url: string) =>
      jsonResponse(
        url.includes('/refs/branches/')
          ? { target: { hash: head } }
          : { values: url.includes('/src/') ? [{ path: 'a.ts', type: 'commit_file' }] : [] },
      ),
    );
    await provider.getTree(slug, 'feature/foo');
    head = 'c2';
    await provider.getTree(slug, 'feature/foo');
    await provider.listCommits(slug, { ref: 'feature/foo', path: 'a.ts' });

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls[1]).toContain('/src/c1/');
    expect(urls[3]).toContain('/src/c2/');
    expect(urls[4]).toContain('/filehistory/c2/a.ts');
  });

  it('follows every slash-containing branch again once the repository is loaded again', async () => {
    let head = 'c1';
    fetchMock.mockImplementation(async (url: string) =>
      jsonResponse(
        url.includes('/refs/branches/')
          ? { target: { hash: head } }
          : { values: url.includes('/src/') ? [{ path: 'a.ts', type: 'commit_file' }] : [] },
      ),
    );
    const listedFrom = async (): Promise<string> => {
      await provider.listCommits(slug, { ref: 'feature/foo' }); // in the Branch Explorer
      return /c\d/.exec(String(fetchMock.mock.calls.at(-1)![0]))![0];
    };
    await provider.getTree(slug, 'main');
    expect(await listedFrom()).toBe('c1');

    head = 'c2';
    await provider.getTree(slug, 'a'.repeat(40)); // for the rename search
    expect(await listedFrom()).toBe('c1');
    await provider.getTree(slug, 'main');
    expect(await listedFrom()).toBe('c2');
  });

  it('reads a file at a slash-containing branch', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ name: 'feature/foo', target: { hash: 'cafebabe' } }))
      .mockResolvedValueOnce(new Response('text\n'));

    const file = await provider.getFileAtRef(slug, 'src/a.ts', 'feature/foo');

    expect(String(fetchMock.mock.calls[1][0])).toContain('/src/cafebabe/src/a.ts');
    expect(file).toMatchObject({ kind: 'text', text: 'text\n' });
  });

  it('uses the memoised slash-ref resolution for file history', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ name: 'feature/foo', target: { hash: 'cafebabe' } }))
      .mockResolvedValueOnce(jsonResponse({ values: [] }))
      .mockResolvedValueOnce(jsonResponse({ values: [] }));

    await provider.listCommits(slug, { ref: 'feature/foo', path: 'README.md' });
    await provider.listCommits(slug, { ref: 'feature/foo', path: 'src/a.ts' });

    // One resolution serves both history calls; filehistory addresses the hash.
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.filter((u) => u.includes('/refs/branches/'))).toHaveLength(1);
    expect(urls[1]).toContain('/filehistory/cafebabe/README.md');
    expect(urls[2]).toContain('/filehistory/cafebabe/src/a.ts');
  });

  it('lists the tree and carries the resolved commit as the entry sha', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          { path: 'README.md', type: 'commit_file', size: 12, commit: { hash: 'deadbeef' } },
          { path: 'src', type: 'commit_directory', commit: { hash: 'deadbeef' } },
        ],
      }),
    );

    const tree = await provider.getTree(slug, 'main');

    expect(fetchMock.mock.calls[0][0]).toContain('/src/main/?max_depth=');
    expect(tree.entries).toEqual([
      { path: 'README.md', name: 'README.md', kind: 'file', sha: 'deadbeef', size: 12 },
      { path: 'src', name: 'src', kind: 'dir', sha: 'deadbeef' },
    ]);
  });

  it('follows the next link when paging the tree', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ path: 'a.ts', type: 'commit_file', commit: { hash: 'c1' } }],
          next: 'https://api.bitbucket.org/2.0/repositories/acme/rocket/src/c1/?page=2',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ values: [{ path: 'b.ts', type: 'commit_file', commit: { hash: 'c1' } }] }),
      );

    const tree = await provider.getTree(slug, 'main');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(tree.entries.map((e) => e.path)).toEqual(['a.ts', 'b.ts']);
  });

  it('fetches file content as raw bytes addressed by commit', async () => {
    fetchMock.mockResolvedValue(new Response('hello world\n', { status: 200 }));
    const entry: TreeEntry = { path: 'a.txt', name: 'a.txt', kind: 'file', sha: 'c1', size: 12 };

    const file = await provider.getFile(slug, entry);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://api.bitbucket.org/2.0/repositories/acme/rocket/src/c1/a.txt',
    );
    expect(file).toMatchObject({ kind: 'text', text: 'hello world\n', sha: 'c1' });
  });

  it('tells the list of a folder from a JSON file', async () => {
    const sha = 'c1'.padEnd(40, '0');
    const answer = (type: string): Response =>
      new Response('{"values": []}', { headers: { 'content-type': type } });
    fetchMock.mockResolvedValueOnce(answer('application/json; charset=utf-8'));
    await expect(provider.getFileAtRef(slug, 'docs', sha)).rejects.toMatchObject({
      kind: 'not-found',
    });
    fetchMock.mockResolvedValueOnce(answer('application/json'));
    expect(await provider.getFileAtRef(slug, 'values.json', sha)).toMatchObject({
      text: '{"values": []}',
    });
  });

  it('uses the filehistory endpoint when a path is given', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          {
            commit: {
              hash: 'c1',
              message: 'feat: x\n\nbody',
              date: '2026-01-01T00:00:00Z',
              author: { raw: 'Ada <ada@example.com>' },
              parents: [{ hash: 'p1' }],
              links: { html: { href: 'https://bitbucket.org/acme/rocket/commits/c1' } },
            },
            path: 'README.md',
          },
        ],
      }),
    );

    const commits = await provider.listCommits(slug, { ref: 'main', path: 'README.md' });

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.pathname).toContain('/filehistory/main/README.md');
    // Without a field list Bitbucket returns commit stubs (hash/links/type
    // only), and by default it follows renames onto paths the store would
    // then read at the wrong name.
    expect(url.searchParams.get('fields')).toContain('values.commit.message');
    expect(url.searchParams.get('fields')).toContain('values.commit.parents.hash');
    expect(url.searchParams.get('fields')).toContain('next');
    expect(url.searchParams.get('renames')).toBe('false');
    expect(url.searchParams.has('page')).toBe(false);
    expect(commits[0]).toMatchObject({
      sha: 'c1',
      summary: 'feat: x',
      authorName: 'Ada',
      authorEmail: 'ada@example.com',
      parentShas: ['p1'],
    });
  });

  it('lists the commits of a file that the branch does not have any more', async () => {
    fetchMock.mockImplementation(async (address: string) => {
      const { pathname, searchParams } = new URL(address);
      if (!pathname.endsWith('/commits/main')) return jsonResponse({}, { status: 404 });
      expect(searchParams.get('path')).toBe('src/old.ts');
      const hash = searchParams.get('page') === '2' ? 'c1' : 'c2';
      return jsonResponse({ values: [{ hash, message: hash, date: '2026-01-01T00:00:00Z' }] });
    });

    const options = { ref: 'main', path: 'src/old.ts' };
    expect(await provider.listCommits(slug, options)).toMatchObject([{ sha: 'c2' }]);
    expect(await provider.listCommits(slug, { ...options, page: 2 })).toMatchObject([
      { sha: 'c1' },
    ]);
  });

  it('pages file history through the opaque next cursors', async () => {
    const historyPage = (hash: string, next?: string) =>
      jsonResponse({
        values: [{ commit: { hash, message: hash, date: '2026-01-01T00:00:00Z' } }],
        ...(next ? { next } : {}),
      });
    const cursor = (token: string) =>
      `https://api.bitbucket.org/2.0/repositories/acme/rocket/filehistory/main/README.md?pagelen=30&page=${token}`;
    fetchMock
      .mockResolvedValueOnce(historyPage('c1', cursor('E8Ux')))
      .mockResolvedValueOnce(historyPage('c2', cursor('Q7zz')))
      .mockResolvedValueOnce(historyPage('c3'));

    const page1 = await provider.listCommits(slug, { ref: 'main', path: 'README.md' });
    const page2 = await provider.listCommits(slug, { ref: 'main', path: 'README.md', page: 2 });
    const page3 = await provider.listCommits(slug, { ref: 'main', path: 'README.md', page: 3 });
    const page4 = await provider.listCommits(slug, { ref: 'main', path: 'README.md', page: 4 });

    expect([page1, page2, page3].map((page) => page[0].sha)).toEqual(['c1', 'c2', 'c3']);
    expect(page4).toEqual([]);
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    // Numeric `page=2` is rejected with 400 "Invalid page"; the cursors are used as given.
    expect(urls[1]).toBe(cursor('E8Ux'));
    expect(urls[2]).toBe(cursor('Q7zz'));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('walks forward to a file-history page whose cursor is not known yet', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ commit: { hash: 'c1' } }],
          next: 'https://api.bitbucket.org/next-1',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          values: [{ commit: { hash: 'c2' } }],
          next: 'https://api.bitbucket.org/next-2',
        }),
      )
      .mockResolvedValueOnce(jsonResponse({ values: [{ commit: { hash: 'c3' } }] }));

    const page3 = await provider.listCommits(slug, { ref: 'main', path: 'a.ts', page: 3 });

    expect(page3.map((commit) => commit.sha)).toEqual(['c3']);
    expect(String(fetchMock.mock.calls[2][0])).toBe('https://api.bitbucket.org/next-2');
  });

  it('compares a commit with the parent it is given, which Bitbucket wants last', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ values: [{ status: 'added', old: null, new: { path: 'new.ts' } }] }),
    );

    const files = await provider.getCommitFiles(slug, 'c1', 'p2');

    expect(files).toEqual([{ path: 'new.ts', status: 'added' }]);
    expect(String(fetchMock.mock.calls[0][0])).toContain('/diffstat/c1..p2?');
  });

  it('maps a commit diffstat including renames', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        values: [
          { status: 'renamed', old: { path: 'old.ts' }, new: { path: 'new.ts' } },
          { status: 'modified', old: { path: 'README.md' }, new: { path: 'README.md' } },
          { status: 'removed', old: { path: 'gone.ts' }, new: null },
        ],
      }),
    );

    const files = await provider.getCommitFiles(slug, 'c1');

    expect(files).toEqual([
      { path: 'new.ts', status: 'renamed', previousPath: 'old.ts' },
      { path: 'README.md', status: 'modified' },
      { path: 'gone.ts', status: 'removed' },
    ]);
  });

  it('builds Bitbucket web links', () => {
    const links = provider.webLinks(slug, 'main', 'src/app.ts');
    expect(links.fileUrl).toBe('https://bitbucket.org/acme/rocket/src/main/src/app.ts');
    expect(links.rawFileUrl).toBe('https://bitbucket.org/acme/rocket/raw/main/src/app.ts');
  });

  it('recognises Bitbucket inputs via canHandle', () => {
    expect(provider.canHandle('https://bitbucket.org/a/b')).toBe(true);
    expect(provider.canHandle('https://github.com/a/b')).toBe(false);
  });

  it('sends a bare token as Bearer and a user:pair as Basic', async () => {
    const tokens = TestBed.inject(AccessTokens);
    // A fresh Response per call — a body can only be read once.
    fetchMock.mockImplementation(() =>
      jsonResponse({ slug: 'rocket', name: 'r', full_name: 'acme/rocket' }),
    );

    tokens.setToken('bitbucket', 'repo_token');
    await provider.getMetadata(slug);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer repo_token' },
    });

    tokens.setToken('bitbucket', 'ada:app_pw');
    await provider.getMetadata(slug);
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      headers: { Authorization: `Basic ${btoa('ada:app_pw')}` },
    });
  });

  it.each([401, 403])(
    'reports status %i as unauthorized, not as a missing file',
    async (status) => {
      fetchMock.mockImplementation(async () => jsonResponse({ type: 'error' }, { status }));
      await expect(
        provider.getFileAtRef(slug, 'src/main.ts', 'a'.repeat(40)),
      ).rejects.toMatchObject({ kind: 'unauthorized' });
    },
  );

  it('maps 404s to not-found', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ type: 'error' }, { status: 404 }));
    await expect(provider.getMetadata(slug)).rejects.toMatchObject({ kind: 'not-found' });
  });
});
