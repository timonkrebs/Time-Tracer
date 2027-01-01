import { TestBed } from '@angular/core/testing';

import { RepoSlug } from '../../models';
import { AccessTokens } from '../access-tokens';
import { AzdProvider } from './azd-provider';

const slug: RepoSlug = { provider: 'azd', owner: 'fhnw/Services', repo: 'A1418-CIT.IAM.EBC' };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  });
}

describe('AzdProvider', () => {
  let provider: AzdProvider;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    provider = TestBed.inject(AzdProvider);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists branch names from the refs endpoint, stripping the prefix', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        value: [{ name: 'refs/heads/develop' }, { name: 'refs/heads/feature/foo' }],
        count: 2,
      }),
    );

    const list = await provider.listBranches(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://dev.azure.com/fhnw/Services/_apis/git/repositories/A1418-CIT.IAM.EBC/refs?filter=heads/&$top=1000&api-version=7.1',
    );
    expect(list).toEqual({ names: ['develop', 'feature/foo'], truncated: false });
  });

  it('lists tags, preferring the peeled (dereferenced) commit id', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        value: [
          // Annotated tag: objectId is the tag object, peeledObjectId the commit.
          { name: 'refs/tags/v2', objectId: 'tag-obj', peeledObjectId: 'commit-2' },
          // Lightweight tag: objectId already is the commit.
          { name: 'refs/tags/v1', objectId: 'commit-1' },
        ],
        count: 2,
      }),
    );

    const list = await provider.listTags(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://dev.azure.com/fhnw/Services/_apis/git/repositories/A1418-CIT.IAM.EBC/refs?filter=tags/&peelTags=true&$top=1000&api-version=7.1',
    );
    expect(list).toEqual({
      tags: [
        { name: 'v2', sha: 'commit-2' },
        { name: 'v1', sha: 'commit-1' },
      ],
      truncated: false,
    });
  });

  it('reads repository metadata and strips the refs/heads prefix', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        name: 'A1418-CIT.IAM.EBC',
        defaultBranch: 'refs/heads/develop',
        webUrl: 'https://dev.azure.com/fhnw/Services/_git/A1418-CIT.IAM.EBC',
        project: { name: 'Services' },
      }),
    );

    const metadata = await provider.getMetadata(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://dev.azure.com/fhnw/Services/_apis/git/repositories/A1418-CIT.IAM.EBC?api-version=7.1',
    );
    expect(metadata).toMatchObject({
      fullName: 'fhnw/Services/A1418-CIT.IAM.EBC',
      defaultBranch: 'develop',
    });
  });

  it('maps the recursive item listing to tree entries', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        value: [
          { path: '/', objectId: 'root', gitObjectType: 'tree', commitId: 'c9', isFolder: true },
          { path: '/src', objectId: 't1', gitObjectType: 'tree', isFolder: true },
          { path: '/src/main.ts', objectId: 'b1', gitObjectType: 'blob', size: 42 },
        ],
      }),
    );

    const tree = await provider.getTree(slug, 'develop');

    expect(fetchMock.mock.calls[0][0]).toContain(
      'items?recursionLevel=full&versionDescriptor.version=develop&versionDescriptor.versionType=branch',
    );
    expect(tree.entries).toEqual([
      { path: 'src', name: 'src', kind: 'dir', sha: 't1' },
      { path: 'src/main.ts', name: 'main.ts', kind: 'file', sha: 'b1', size: 42 },
    ]);
    expect(tree.commit).toBe('c9');
  });

  it('tells a submodule from a file', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ value: [{ path: '/lib', objectId: 'c9', gitObjectType: 'commit' }] }),
    );

    const { entries } = await provider.getTree(slug, 'develop');

    expect(entries).toEqual([{ path: 'lib', name: 'lib', kind: 'submodule', sha: 'c9' }]);
  });

  it.each(['tree', 'commit'])(
    'has no file where the path is a %s at the ref',
    async (gitObjectType) => {
      fetchMock.mockResolvedValue(jsonResponse({ path: '/docs', objectId: 'x9', gitObjectType }));

      await expect(provider.getFileAtRef(slug, 'docs', 'b'.repeat(40))).rejects.toMatchObject({
        kind: 'not-found',
        message: '"docs" is not a file at this commit.',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('uses versionType=commit for sha refs', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ value: [{ path: '/a.txt', objectId: 'b1', gitObjectType: 'blob' }] }),
    );

    await provider.getTree(slug, 'a'.repeat(40));

    expect(fetchMock.mock.calls[0][0]).toContain('versionDescriptor.versionType=commit');
  });

  it('fetches historical files in two steps: item metadata, then the blob', async () => {
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          path: '/src/main.ts',
          objectId: 'blob9',
          gitObjectType: 'blob',
          size: 6,
          latestProcessedChange: { commitId: 'c1' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new TextEncoder().encode('hello\n'), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
      );

    const file = await provider.getFileAtRef(slug, 'src/main.ts', 'b'.repeat(40));

    expect(fetchMock.mock.calls[0][0]).toContain('items?path=%2Fsrc%2Fmain.ts');
    expect(fetchMock.mock.calls[0][0]).toContain('latestProcessedChange=true');
    expect(fetchMock.mock.calls[1][0]).toContain('/blobs/blob9?$format=octetStream');
    expect(file).toMatchObject({ kind: 'text', text: 'hello\n', sha: 'blob9', maker: 'c1' });
    expect(provider.namesMaker).toBe(true);
  });

  it('lists commits with itemPath and paging criteria (parents unknown)', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        value: [
          {
            commitId: 'c1',
            comment: 'feat: x',
            author: { name: 'Kay', email: 'kay@fhnw.ch', date: '2022-07-08T00:00:00Z' },
          },
        ],
      }),
    );

    const commits = await provider.listCommits(slug, {
      ref: 'develop',
      path: 'src/main.ts',
      perPage: 10,
      page: 2,
    });

    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('searchCriteria.itemPath=%2Fsrc%2Fmain.ts');
    expect(url).toContain('searchCriteria.%24top=10');
    expect(url).toContain('searchCriteria.%24skip=10');
    expect(commits[0]).toMatchObject({ sha: 'c1', authorName: 'Kay', parentShas: null });
  });

  it('lists the commits of a file that the branch does not have any more', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ message: 'TF401174' }, { status: 404 }));
    const author = { name: 'Kay', date: '2022-07-08T00:00:00Z' };
    const list = ['c2', 'c1'].map((commitId) => ({ commitId, comment: commitId, author }));
    fetchMock.mockResolvedValueOnce(jsonResponse({ value: list }));

    const commits = await provider.listCommits(slug, { ref: 'develop', path: 'src/old.ts' });

    expect(commits.map(({ sha }) => sha)).toEqual(['c2', 'c1']);
    const [first, second] = fetchMock.mock.calls.map(([url]) => new URL(String(url)));
    expect(first.searchParams.has('searchCriteria.itemVersion.versionOptions')).toBe(false);
    first.searchParams.set('searchCriteria.itemVersion.versionOptions', 'previousChange');
    expect([...second.searchParams].sort()).toEqual([...first.searchParams].sort());
  });

  it('tells a file that has never been there from one that could not be looked up', async () => {
    const answer = (status: number): Response => jsonResponse({}, { status });
    fetchMock.mockResolvedValueOnce(answer(404)).mockResolvedValueOnce(answer(400));
    await expect(provider.listCommits(slug, { path: 'nowhere.ts' })).rejects.toMatchObject({
      kind: 'not-found',
      message: 'No commit history found for this ref or path.',
    });
    fetchMock.mockResolvedValueOnce(answer(404)).mockResolvedValueOnce(answer(429));
    await expect(provider.listCommits(slug, { path: 'old.ts' })).rejects.toMatchObject({
      kind: 'rate-limited',
    });
  });

  it('resolves single commits including parents', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        commitId: 'c1',
        comment: 'feat: x',
        parents: ['p1'],
        author: { name: 'Kay', date: '2022-07-08T00:00:00Z' },
      }),
    );

    const commit = await provider.getCommit(slug, 'c1'.padEnd(40, '0'));

    expect(commit.parentShas).toEqual(['p1']);
  });

  it('says that a shortened commit id will not do, without asking', async () => {
    await expect(provider.getCommit(slug, 'abcdef1')).rejects.toMatchObject({
      kind: 'invalid-ref',
      message: 'Azure DevOps finds a commit only by its full id.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['its first parent', undefined, `/commits/c1?changeCount=100000`],
    [
      'another parent',
      'p2',
      '/diffs/commits?baseVersion=p2&baseVersionType=commit&targetVersion=c1&targetVersionType=commit&$top=100000',
    ],
  ])('maps the changes of a commit since %s', async (_, parent, address) => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        changes: [
          {
            changeType: 'edit, rename',
            sourceServerItem: '/old/name.ts',
            item: { path: '/new/name.ts' },
          },
          { changeType: 'edit', item: { path: '/README.md' } },
          { changeType: 'edit', item: { path: '/src', isFolder: true } },
        ],
      }),
    );

    const files = await provider.getCommitFiles(slug, 'c1', parent);

    expect(files).toEqual([
      { path: 'new/name.ts', status: 'renamed', previousPath: 'old/name.ts' },
      { path: 'README.md', status: 'modified' },
    ]);
    // Not from `commits/c1/changes`, which takes a sign-in even in public projects.
    expect(fetchMock.mock.calls[0][0]).toContain(address);
  });

  it('knows a commit without changes', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ allChangesIncluded: true, changeCounts: {} }));
    expect(await provider.getCommitFiles(slug, 'c1')).toEqual([]);
  });

  it('explains anonymous access to private projects (sign-in answer)', async () => {
    fetchMock.mockResolvedValue(
      new Response('<html>Sign in</html>', {
        status: 203,
        headers: { 'content-type': 'text/html' },
      }),
    );

    await expect(provider.getMetadata(slug)).rejects.toMatchObject({
      kind: 'unauthorized',
      message: expect.stringContaining('sign-in'),
    });
  });

  it.each([
    ['a 203 sign-in page', 203, 'text/html'],
    ['a sign-in page with status 200', 200, 'text/html; charset=utf-8'],
    ['status 401', 401, 'application/json'],
    ['status 403', 403, 'application/json'],
  ])('reports %s as unauthorized, never as a missing file', async (_, status, type) => {
    TestBed.inject(AccessTokens).setToken('azd', 'expired-pat');
    fetchMock.mockImplementation(
      async () => new Response('<html></html>', { status, headers: { 'content-type': type } }),
    );

    await expect(provider.getFileAtRef(slug, 'src/main.ts', 'a'.repeat(40))).rejects.toMatchObject({
      kind: 'unauthorized',
    });
  });

  it('authenticates with a stored personal access token (Basic, empty user)', async () => {
    TestBed.inject(AccessTokens).setToken('azd', 'azd-pat');
    fetchMock.mockResolvedValue(
      jsonResponse({
        name: 'A1418-CIT.IAM.EBC',
        defaultBranch: 'refs/heads/main',
        webUrl: 'https://dev.azure.com/fhnw/Services/_git/A1418-CIT.IAM.EBC',
        project: { name: 'Services' },
      }),
    );

    await provider.getMetadata(slug);

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: `Basic ${btoa(':azd-pat')}` }),
      }),
    );
  });

  it('explains a rejected token instead of blaming anonymity', async () => {
    TestBed.inject(AccessTokens).setToken('azd', 'expired-pat');
    fetchMock.mockResolvedValue(
      new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } }),
    );

    await expect(provider.getMetadata(slug)).rejects.toMatchObject({
      message: expect.stringContaining('rejected the access token'),
    });
  });

  it('builds web links with GB/GC version selectors', () => {
    expect(provider.webLinks(slug, 'develop', 'src/main.ts')?.fileUrl).toContain(
      'version=GBdevelop',
    );
    expect(provider.webLinks(slug, 'a'.repeat(40), 'src/main.ts')?.fileUrl).toContain(
      `version=GC${'a'.repeat(40)}`,
    );
  });

  it('recognises Azure DevOps inputs via canHandle', () => {
    expect(
      provider.canHandle(
        'https://dev.azure.com/fhnw/Services/_git/A1418-CIT.IAM.EBC/pullrequest/13619',
      ),
    ).toBe(true);
    expect(provider.canHandle('https://github.com/a/b')).toBe(false);
  });
});
