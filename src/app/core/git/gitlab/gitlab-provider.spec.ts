import { TestBed } from '@angular/core/testing';

import { RepoSlug } from '../../models';
import { AccessTokens } from '../access-tokens';
import { GitlabProvider } from './gitlab-provider';

const slug: RepoSlug = { provider: 'gitlab', owner: 'gitlab-org', repo: 'gitlab' };

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, ...init });
}

describe('GitlabProvider', () => {
  let provider: GitlabProvider;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    provider = TestBed.inject(GitlabProvider);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('addresses projects by their URL-encoded full path', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({
        path: 'gitlab',
        path_with_namespace: 'gitlab-org/gitlab',
        description: 'GitLab',
        default_branch: 'master',
        web_url: 'https://gitlab.com/gitlab-org/gitlab',
        star_count: 12,
        namespace: { full_path: 'gitlab-org' },
      }),
    );

    const metadata = await provider.getMetadata(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab',
    );
    expect(metadata).toMatchObject({
      fullName: 'gitlab-org/gitlab',
      defaultBranch: 'master',
      starCount: 12,
    });
  });

  it('lists branch names, paging until a short page arrives', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ name: `branch-${i}` }));
    fetchMock
      .mockResolvedValueOnce(jsonResponse(fullPage))
      .mockResolvedValueOnce(jsonResponse([{ name: 'main' }]));

    const list = await provider.listBranches(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab/repository/branches?per_page=100&page=1',
    );
    expect(list.names).toHaveLength(101);
    expect(list.names[100]).toBe('main');
    expect(list.truncated).toBe(false);
  });

  it('lists tags with the commits they point at', async () => {
    fetchMock.mockResolvedValue(jsonResponse([{ name: 'v1.0.0', commit: { id: 'abc' } }]));

    const list = await provider.listTags(slug);

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab/repository/tags?per_page=100&page=1',
    );
    expect(list).toEqual({ tags: [{ name: 'v1.0.0', sha: 'abc' }], truncated: false });
  });

  it('pages through the recursive tree until a short page arrives', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: `sha${i}`,
      name: `f${i}.ts`,
      type: 'blob' as const,
      path: `src/f${i}.ts`,
    }));
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ id: 'c9', message: 'Newest', parent_ids: [] }))
      .mockResolvedValueOnce(jsonResponse(fullPage))
      .mockResolvedValueOnce(
        jsonResponse([
          { id: 'dir1', name: 'src', type: 'tree', path: 'src' },
          { id: 'sub1', name: 'vendored', type: 'commit', path: 'vendored' },
        ]),
      );

    const tree = await provider.getTree(slug, 'feature/a');

    // All pages are those of one commit, whatever is pushed meanwhile.
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls[0]).toMatch(/\/repository\/commits\/feature%2Fa$/);
    expect(urls[1]).toContain('per_page=100&page=1&ref=c9');
    expect(urls[2]).toContain('per_page=100&page=2&ref=c9');
    expect(urls).toHaveLength(3);
    expect(tree.commit).toBe('c9');
    expect(tree.entries).toHaveLength(102);
    expect(tree.entries.at(-2)).toMatchObject({ kind: 'dir', path: 'src' });
    expect(tree.entries.at(-1)).toMatchObject({ kind: 'submodule', path: 'vendored' });
    expect(tree.truncated).toBe(false);
  });

  it('maps an empty tree to an empty-repo error', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 404 })) // it has no commit
      .mockResolvedValueOnce(jsonResponse([]));

    await expect(provider.getTree(slug, 'master')).rejects.toMatchObject({ kind: 'empty-repo' });
  });

  it('looks for the commit of a branch only', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse([{ id: 'b1', name: 'a.ts', type: 'blob', path: 'a.ts' }]),
    );
    const id = 'a'.repeat(40);

    expect((await provider.getTree(slug, id)).commit).toBe(id);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not list a branch when it could not look for its commit', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 429 }));

    await expect(provider.getTree(slug, 'master')).rejects.toMatchObject({ kind: 'rate-limited' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches file content with an encoded path, and learns who made that version', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        blob_id: 'b1',
        size: 6,
        encoding: 'base64',
        content: btoa('hello\n'),
        last_commit_id: 'c1',
      }),
    );

    const file = await provider.getFileAtRef(slug, 'docs/my file.md', 'abc');

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://gitlab.com/api/v4/projects/gitlab-org%2Fgitlab/repository/files/docs%2Fmy%20file.md?ref=abc',
    );
    expect(file).toMatchObject({ kind: 'text', text: 'hello\n', sha: 'b1', maker: 'c1' });
    expect(provider.namesMaker).toBe(true);

    // The same for a file of the tree: its blob would not say that.
    const entry = { path: 'docs/my file.md', name: 'my file.md', kind: 'file', sha: 'b1' } as const;
    expect(await provider.getFile(slug, entry, 'abc')).toEqual(file);
    expect(fetchMock.mock.calls[1][0]).toBe(fetchMock.mock.calls[0][0]);
  });

  it('lists commits with ref and path filters', async () => {
    fetchMock.mockResolvedValue(
      jsonResponse([
        {
          id: 'c1',
          message: 'feat: x\n\nbody',
          title: 'feat: x',
          author_name: 'Ada',
          author_email: 'ada@example.com',
          authored_date: '2026-01-01T00:00:00Z',
          web_url: 'https://gitlab.com/gitlab-org/gitlab/-/commit/c1',
          parent_ids: ['p1'],
        },
      ]),
    );

    const commits = await provider.listCommits(slug, { ref: 'master', path: 'README.md' });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('ref_name')).toBe('master');
    expect(url.searchParams.get('path')).toBe('README.md');
    expect(url.searchParams.get('follow')).toBe('false');
    expect(commits[0]).toMatchObject({ sha: 'c1', summary: 'feat: x', parentShas: ['p1'] });
  });

  describe('getCommitFiles', () => {
    const items = [
      {
        old_path: 'src/old.ts',
        new_path: 'src/new.ts',
        new_file: false,
        renamed_file: true,
        deleted_file: false,
      },
      {
        old_path: 'README.md',
        new_path: 'README.md',
        new_file: false,
        renamed_file: false,
        deleted_file: false,
      },
    ];
    const changes = [
      { path: 'src/new.ts', status: 'renamed', previousPath: 'src/old.ts' },
      { path: 'README.md', status: 'modified' },
    ];

    it('maps commit diffs including rename detection', async () => {
      fetchMock.mockResolvedValue(jsonResponse(items));

      expect(await provider.getCommitFiles(slug, 'c1')).toEqual(changes);
    });

    it('compares with the parent it is given', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ commits: [], diffs: items }));

      expect(await provider.getCommitFiles(slug, 'c1', 'p2')).toEqual(changes);
      const [url] = fetchMock.mock.calls[0];
      expect(url).toContain('/repository/compare?from=p2&to=c1&straight=true');
    });

    describe('of a large commit', () => {
      const page = Array.from({ length: 100 }, (_, i) => ({ ...items[1], new_path: `${i}.md` }));
      const requests = (): string[] =>
        fetchMock.mock.calls.map(([url]) => String(url).split('/repository/')[1]);

      it('has all of them from a comparison, for the pages may end too early', async () => {
        fetchMock
          .mockResolvedValueOnce(jsonResponse(page))
          .mockResolvedValueOnce(jsonResponse({ commits: [], diffs: [...items, ...page] }));

        const files = await provider.getCommitFiles(slug, 'c1');
        expect(files).toHaveLength(102);
        expect(files.slice(0, 2)).toEqual(changes);
        expect(requests()).toEqual([
          'commits/c1/diff?per_page=100&page=1',
          'compare?from=c1%5E&to=c1&straight=true',
        ]);
      });

      it.each([
        ['has no parent', 404],
        ['takes the host too long to compare', 503],
      ])('reads page after page of one that %s', async (_, status) => {
        fetchMock
          .mockResolvedValueOnce(jsonResponse(page))
          .mockResolvedValueOnce(jsonResponse({ message: 'no' }, { status }))
          .mockResolvedValueOnce(jsonResponse(page))
          .mockResolvedValueOnce(jsonResponse(items));

        const files = await provider.getCommitFiles(slug, 'c1');
        expect(files).toHaveLength(202);
        expect(files.slice(-2)).toEqual(changes);
        expect(requests().slice(2)).toEqual([
          'commits/c1/diff?per_page=100&page=2',
          'commits/c1/diff?per_page=100&page=3',
        ]);
      });

      it('does not give up what it has for a comparison that ended even earlier', async () => {
        const cut = { commits: [], diffs: items, compare_timeout: true };
        fetchMock
          .mockResolvedValueOnce(jsonResponse(page))
          .mockResolvedValueOnce(jsonResponse(cut))
          .mockResolvedValueOnce(jsonResponse(items));

        expect(await provider.getCommitFiles(slug, 'c1')).toHaveLength(102);
      });

      it('has up to 3,000 of them from a comparison, which are more than the pages have', async () => {
        const most = Array.from({ length: 30 }, () => page).flat();
        const cut = { commits: [], diffs: most, compare_timeout: true };
        fetchMock
          .mockResolvedValueOnce(jsonResponse(page))
          .mockResolvedValueOnce(jsonResponse(cut));

        expect(await provider.getCommitFiles(slug, 'c1')).toHaveLength(3000);
      });

      it('does not do with the pages when the host limits requests', async () => {
        fetchMock
          .mockResolvedValueOnce(jsonResponse(page))
          .mockResolvedValueOnce(jsonResponse({ message: 'slow down' }, { status: 429 }));
        const files = provider.getCommitFiles(slug, 'c1');
        await expect(files).rejects.toMatchObject({ kind: 'rate-limited' });
        expect(fetchMock).toHaveBeenCalledTimes(2);
      });
    });
  });

  it('builds GitLab web links', () => {
    const links = provider.webLinks(slug, 'master', 'app/models/user.rb');
    expect(links?.fileUrl).toBe(
      'https://gitlab.com/gitlab-org/gitlab/-/blob/master/app/models/user.rb',
    );
    expect(links?.rawFileUrl).toBe(
      'https://gitlab.com/gitlab-org/gitlab/-/raw/master/app/models/user.rb',
    );
  });

  it('recognises GitLab inputs via canHandle', () => {
    expect(provider.canHandle('https://gitlab.com/gitlab-org/gitlab.git')).toBe(true);
    expect(provider.canHandle('https://github.com/a/b')).toBe(false);
    expect(provider.canHandle('a/b')).toBe(false);
  });

  it('maps 404s to not-found', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ message: 'Not Found' }, { status: 404 }));

    await expect(provider.getMetadata(slug)).rejects.toMatchObject({ kind: 'not-found' });
  });

  it.each([
    ['asks for a login', 401, '', 'requires authentication'],
    ['rejects an expired token', 401, 'glpat-expired', 'rejected the access token'],
    ['wants a token with more rights', 403, 'glpat-weak', 'rejected the access token'],
  ])(
    'reports unauthorized, not a missing file, when GitLab %s',
    async (_, status, token, message) => {
      TestBed.inject(AccessTokens).setToken('gitlab', token);
      fetchMock.mockImplementation(async () => jsonResponse({ message: 'refused' }, { status }));

      await expect(
        provider.getFileAtRef(slug, 'src/main.ts', 'a'.repeat(40)),
      ).rejects.toMatchObject({
        kind: 'unauthorized',
        message: expect.stringContaining(message),
      });
    },
  );

  it('sends a stored token as PRIVATE-TOKEN', async () => {
    TestBed.inject(AccessTokens).setToken('gitlab', 'glpat-secret');
    fetchMock.mockResolvedValue(
      jsonResponse({
        path: 'gitlab',
        path_with_namespace: 'gitlab-org/gitlab',
        description: null,
        default_branch: 'main',
        web_url: 'https://gitlab.com/gitlab-org/gitlab',
        star_count: 0,
        namespace: { full_path: 'gitlab-org' },
      }),
    );

    await provider.getMetadata(slug);

    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { 'PRIVATE-TOKEN': 'glpat-secret' },
    });
  });

  describe('self-hosted host', () => {
    const selfHosted: RepoSlug = {
      provider: 'gitlab',
      owner: 'group',
      repo: 'project',
      host: 'https://gitlab.example.com',
    };

    it('targets the instance /api/v4 base with its host-keyed token', async () => {
      TestBed.inject(AccessTokens).setToken('https://gitlab.example.com', 'glpat-self');
      fetchMock.mockResolvedValue(
        jsonResponse({
          path: 'project',
          path_with_namespace: 'group/project',
          description: null,
          default_branch: 'main',
          web_url: 'https://gitlab.example.com/group/project',
          star_count: 0,
          namespace: { full_path: 'group' },
        }),
      );

      await provider.getMetadata(selfHosted);

      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://gitlab.example.com/api/v4/projects/group%2Fproject',
      );
      expect(fetchMock.mock.calls[0][1]).toMatchObject({
        headers: { 'PRIVATE-TOKEN': 'glpat-self' },
      });
    });
  });
});
