import { TestBed } from '@angular/core/testing';

import { GIT_PROVIDERS, GitProvider, RepoWebLinks } from '../git/git-provider';
import {
  CommitFileChange,
  CommitInfo,
  FullCommit,
  ParsedRepoUrl,
  RepoBranchList,
  RepoFile,
  RepoMetadata,
  RepoProviderError,
  RepoSlug,
  RepoTagList,
  RepoTree,
  TreeEntry,
} from '../models';
import { relatedFiles } from '../util/co-change';
import { AnalysisRunner } from './analysis-runner';
import { FakePast, Served, commit, inLine, listed } from './fake-past';
import { RepoStore, SurvivalState } from './repo-store';

const slug: RepoSlug = { provider: 'github', owner: 'acme', repo: 'rocket' };

const metadata: RepoMetadata = {
  owner: 'acme',
  name: 'rocket',
  fullName: 'acme/rocket',
  description: 'a rocket',
  defaultBranch: 'main',
  htmlUrl: 'https://github.com/acme/rocket',
  starCount: 1,
  isFork: false,
};

const entries: TreeEntry[] = [
  { path: 'src', name: 'src', kind: 'dir', sha: 't1' },
  { path: 'src/deep', name: 'deep', kind: 'dir', sha: 't2' },
  { path: 'src/deep/main.ts', name: 'main.ts', kind: 'file', sha: 'b1', size: 10 },
  { path: 'README.md', name: 'README.md', kind: 'file', sha: 'b2', size: 5 },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeProvider implements GitProvider {
  id = 'github';
  readonly label = 'Fake';
  namesMaker?: boolean;

  metadataCalls = 0;
  treeCalls = 0;
  fileCalls: string[] = [];
  fileAtRefCalls: { path: string; ref: string }[] = [];
  listCommitsCalls: { ref?: string; path?: string; perPage?: number; page?: number }[] = [];
  treeRefs: string[] = [];

  metadataResult: () => Promise<RepoMetadata> = () => Promise.resolve(metadata);
  treeResult: (ref: string) => Promise<RepoTree> = () =>
    Promise.resolve({ entries, truncated: false });
  fileResult: (entry: TreeEntry, ref: string) => Promise<RepoFile> = (entry) =>
    Promise.resolve({
      kind: 'text',
      path: entry.path,
      sha: entry.sha,
      size: entry.size ?? 0,
      text: 'content of ' + entry.path,
    });
  fileAtRefResult: (path: string, ref: string) => Promise<RepoFile> = (path, ref) =>
    Promise.resolve({
      kind: 'text',
      path,
      sha: `blob-at-${ref}`,
      size: 0,
      text: `content of ${path} at ${ref}`,
    });
  listCommitsResult: (options: {
    ref?: string;
    path?: string;
    page?: number;
    perPage?: number;
  }) => Promise<CommitInfo[]> = () => Promise.resolve([]);
  lastChange?: GitProvider['lastChange'];
  commitResult: (sha: string) => Promise<FullCommit> = (sha) => Promise.resolve(commit(sha));

  source: object | null = null;
  sourceOf(): object | null {
    return this.source;
  }

  canHandle(): boolean {
    return true;
  }
  parseUrl(): ParsedRepoUrl | null {
    return null;
  }
  getMetadata(): Promise<RepoMetadata> {
    this.metadataCalls++;
    return this.metadataResult();
  }
  listBranchesCalls = 0;
  listBranchesResult: () => Promise<RepoBranchList> = () =>
    Promise.resolve({ names: ['main', 'dev'], truncated: false });
  listBranches(): Promise<RepoBranchList> {
    this.listBranchesCalls++;
    return this.listBranchesResult();
  }
  listTagsCalls = 0;
  listTagsResult: () => Promise<RepoTagList> = () =>
    Promise.resolve({ tags: [], truncated: false });
  listTags(): Promise<RepoTagList> {
    this.listTagsCalls++;
    return this.listTagsResult();
  }
  getTree(_slug: RepoSlug, ref: string): Promise<RepoTree> {
    this.treeCalls++;
    this.treeRefs.push(ref);
    return this.treeResult(ref);
  }
  getFile(_slug: RepoSlug, entry: TreeEntry, ref: string): Promise<RepoFile> {
    this.fileCalls.push(entry.path);
    return this.fileResult(entry, ref);
  }
  getFileAtRef(_slug: RepoSlug, path: string, ref: string): Promise<RepoFile> {
    this.fileAtRefCalls.push({ path, ref });
    return this.fileAtRefResult(path, ref);
  }
  listCommits(
    _slug: RepoSlug,
    options: { ref?: string; path?: string; perPage?: number; page?: number } = {},
  ): Promise<CommitInfo[]> {
    this.listCommitsCalls.push(options);
    return this.listCommitsResult(options);
  }
  getCommit(_slug: RepoSlug, sha: string): Promise<FullCommit> {
    this.getCommitCalls.push(sha);
    return this.commitResult(sha);
  }
  getCommitCalls: string[] = [];
  commitFilesResult: (sha: string, parent?: string) => Promise<CommitFileChange[]> = () =>
    Promise.resolve([]);
  commitFilesCalls: string[] = [];
  getCommitFiles(_slug: RepoSlug, sha: string, parent?: string): Promise<CommitFileChange[]> {
    this.commitFilesCalls.push(sha);
    return this.commitFilesResult(sha, parent);
  }
  primeHistoriesCalls: string[] = [];
  primeHistories?: GitProvider['primeHistories'] = (_slug, ref) => {
    this.primeHistoriesCalls.push(ref);
    return Promise.resolve();
  };
  webLinks(): RepoWebLinks {
    return { repoUrl: 'https://github.com/acme/rocket' };
  }
}

/**
 * Two pull requests branch off b0 and both edit the file: b1 inserts P1, b2 inserts P2.
 * m1 merges b1 (the file is b1's, so the listing skips m1); m2 merges b2 and is listed
 * because it differs from both parents. Date order interleaves the branches:
 * [m2, b2, b1, b0].
 */
const merged: readonly (readonly [FullCommit, string])[] = [
  [commit('m2', ['m1', 'b2']), 'A\nP1\nB\nP2\nC\n'],
  [commit('m1', ['b0', 'b1']), 'A\nP1\nB\nC\n'],
  [commit('b2', ['b0']), 'A\nB\nP2\nC\n'],
  [commit('b1', ['b0']), 'A\nP1\nB\nC\n'],
  [commit('b0'), 'A\nB\nC\n'],
];

/**
 * Both branches made the change P: b1 first, and s1, which is newer. On main, u1 left the
 * file alone before b2 added Q; s2 added R.
 */
const twins = new FakePast([
  [commit('m', ['b2', 's2']), 'P\nA\nQ\nB\nR\n'],
  [commit('s2', ['s1']), 'P\nA\nB\nR\n'],
  [commit('b2', ['u1']), 'P\nA\nQ\nB\n'],
  [commit('u1', ['b1']), 'P\nA\nB\n'],
  [commit('s1', ['b0']), 'P\nA\nB\n'],
  [commit('b1', ['b0']), 'P\nA\nB\n'],
  [commit('b0'), 'A\nB\n'],
]);

/**
 * Since {@link merged}, c39 to c0 have each put a line on top, on a single branch. Right before
 * each of them is another commit, x39 to x0, which left the file alone.
 */
const longSinceMerged = new FakePast([
  ...Array.from({ length: 40 }, (_, i) => i).flatMap((i): [FullCommit, string][] => {
    const text = (from: number): string =>
      Array.from({ length: 40 - from }, (_, k) => `line of c${from + k}\n`).join('') + merged[0][1];
    return [
      [commit(`c${i}`, [`x${i}`]), text(i)],
      [commit(`x${i}`, [i < 39 ? `c${i + 1}` : 'm2']), text(i + 1)],
    ];
  }),
  ...merged,
]);

/** Takes away what tells a local folder, where blame and traces go all the way at once. */
function onHost(provider: FakeProvider): void {
  provider.primeHistories = undefined;
}

/** Has the versions at `shas` be too large to be read. */
function tooLarge(provider: FakeProvider, ...shas: string[]): void {
  const answer = provider.fileAtRefResult;
  provider.fileAtRefResult = (path, ref) =>
    shas.includes(ref)
      ? Promise.resolve({ kind: 'too-large', path, sha: `at-${ref}`, size: 9_000_000 })
      : answer(path, ref);
}

/** c3 made a small file large, and c4 made it small again. */
const swollen = new FakePast([
  [commit('c5', ['c4']), 'A\nB\nC\nD\nE\n'],
  [commit('c4', ['c3']), 'A\nB\nC\nD\n'],
  [commit('c3', ['c2']), 'A\nB\nC\nD\nmuch\nmore\n'],
  [commit('c2', ['c1']), 'A\nB\nC\nD\n'],
  [commit('c1'), 'A\nB\nC\n'],
]);

/**
 * The clock of whoever made b0 was ahead: it is listed before c1, which has its lines
 * from there by way of g, a commit that left the file alone.
 */
const clockAhead = new FakePast([
  [commit('m', ['c1', 's1']), 'S\nA\nB\nC\n'],
  [commit('s1', ['b0']), 'S\nA\nB\n'],
  [commit('b0'), 'A\nB\n'],
  [commit('c1', ['g']), 'A\nB\nC\n'],
  [commit('g', ['b0']), 'A\nB\n'],
]);

/**
 * A file that the commits c0 (the newest) to c199 have changed, listed by a host.
 * Just before each one is another commit (x0 to x199), which left the file alone.
 */
function serveLongPast(provider: FakeProvider): void {
  onHost(provider);
  provider.listCommitsResult = ({ ref, page = 1, perPage = 30 }) => {
    if (ref === 'elsewhere') return Promise.resolve([]);
    const from = ref === 'main' ? 0 : Number(ref!.slice(1));
    const parents = (i: number): string[] => (i < 199 ? [`x${i + 1}`] : []);
    const past = Array.from({ length: 200 - from }, (_, i) =>
      commit(`c${from + i}`, parents(from + i)),
    );
    return Promise.resolve(past.slice((page - 1) * perPage, page * perPage));
  };
  provider.fileAtRefResult = (path, ref) => {
    const text = `line of c${ref.slice(1)}\n`;
    return Promise.resolve({ kind: 'text', path, sha: `at-${ref}`, size: text.length, text });
  };
}

describe('RepoStore', () => {
  let store: RepoStore;
  let provider: FakeProvider;

  /** Opens a version and lists the commits up to there, as a link does. */
  async function follow(at: string): Promise<void> {
    void store.openFile('README.md', at);
    await store.loadHistory('README.md', at);
  }

  beforeEach(() => {
    localStorage.clear();
    provider = new FakeProvider();
    TestBed.configureTestingModule({
      providers: [{ provide: GIT_PROVIDERS, useValue: [provider] }],
    });
    store = TestBed.inject(RepoStore);
  });

  it('loads metadata and tree, then becomes ready', async () => {
    await store.loadRepo(slug);

    expect(store.phase()).toBe('ready');
    expect(store.metadata()).toEqual(metadata);
    expect(store.ref()).toBe('main');
    expect(store.fileCount()).toBe(2);
    expect(store.dirCount()).toBe(2);
    expect(store.tree().map((n) => n.path)).toEqual(['src', 'README.md']);
    expect(provider.treeRefs).toEqual(['main']);
  });

  it('uses the requested ref instead of the default branch', async () => {
    await store.loadRepo(slug, 'v2');

    expect(store.ref()).toBe('v2');
    expect(provider.treeRefs).toEqual(['v2']);
  });

  describe('branches', () => {
    it('loads the branch list lazily and sorts it', async () => {
      await store.loadRepo(slug);
      // Nothing is fetched until the selector asks for the list.
      expect(store.branches()).toBeNull();
      expect(provider.listBranchesCalls).toBe(0);

      provider.listBranchesResult = () =>
        Promise.resolve({ names: ['zeta', 'main', 'alpha'], truncated: false });
      await store.loadBranches();

      expect(store.branches()).toEqual({
        status: 'ready',
        names: ['alpha', 'main', 'zeta'],
        truncated: false,
      });
    });

    it('keeps the loaded list across a branch switch of the same repository', async () => {
      await store.loadRepo(slug);
      await store.loadBranches();
      expect(provider.listBranchesCalls).toBe(1);

      await store.loadRepo(slug, 'dev');
      expect(store.branches()?.status).toBe('ready');

      // A repeated request is served from the kept list.
      await store.loadBranches();
      expect(provider.listBranchesCalls).toBe(1);
    });

    it('drops the list when another repository is loaded', async () => {
      await store.loadRepo(slug);
      await store.loadBranches();

      await store.loadRepo({ ...slug, repo: 'other' });

      expect(store.branches()).toBeNull();
    });

    it('surfaces a failed load and allows retrying', async () => {
      await store.loadRepo(slug);
      provider.listBranchesResult = () =>
        Promise.reject(new RepoProviderError('nope', 'rate-limited'));
      await store.loadBranches();
      expect(store.branches()).toEqual({ status: 'error', message: 'nope' });

      provider.listBranchesResult = () => Promise.resolve({ names: ['main'], truncated: true });
      await store.loadBranches();
      expect(store.branches()).toEqual({ status: 'ready', names: ['main'], truncated: true });
    });

    it('drops a stale response that lands after switching repositories', async () => {
      await store.loadRepo(slug);
      const slow = deferred<RepoBranchList>();
      provider.listBranchesResult = () => slow.promise;
      const loading = store.loadBranches();

      await store.loadRepo({ ...slug, repo: 'other' });
      slow.resolve({ names: ['stale'], truncated: false });
      await loading;

      expect(store.branches()).toBeNull();
    });
  });

  it('reports local data availability from the provider capability', async () => {
    // No repository loaded yet: there is nothing to read locally.
    expect(store.hasLocalData()).toBe(false);

    await store.loadRepo(slug);

    // The fake provider implements primeHistories — the local-database marker
    // that makes bulk passes (the folder ownership scan) free of network calls.
    expect(store.hasLocalData()).toBe(true);
  });

  it('does not reload an already-loaded target', async () => {
    await store.loadRepo(slug);
    await store.loadRepo({ ...slug, owner: 'ACME' });

    expect(provider.metadataCalls).toBe(1);
  });

  describe('a source that changes under the same name (a local folder picked again)', () => {
    it('loads the repository anew instead of showing the previous tree', async () => {
      provider.source = { folder: 'first' };
      await store.loadRepo(slug);
      await store.loadBranches();
      provider.source = { folder: 'second' };
      provider.treeResult = () =>
        Promise.resolve({
          entries: [{ path: 'new.txt', name: 'new.txt', kind: 'file', sha: 'n1', size: 1 }],
          truncated: false,
        });

      const loading = store.loadRepo(slug);
      expect(store.tree()).toEqual([]); // nothing of the other folder in between
      await loading;

      expect(store.tree().map((node) => node.path)).toEqual(['new.txt']);
      expect(store.branches()).toBeNull();
    });

    it('stays on the loaded repository while the source is the same', async () => {
      provider.source = { folder: 'only' };
      await store.loadRepo(slug);
      await store.loadRepo(slug);
      expect(provider.metadataCalls).toBe(1);
    });
  });

  it('dedupes a concurrent load whose host differs only by a trailing slash', async () => {
    // Providers build their API base by stripping trailing slashes, so
    // `https://ghe.example.com` and `https://ghe.example.com/` name the same
    // instance. A load already in flight for one must not be re-issued for the
    // other — that would fetch the identical metadata URL twice.
    const slow = deferred<RepoMetadata>();
    provider.metadataResult = () => slow.promise;

    const hosted: RepoSlug = { ...slug, host: 'https://ghe.example.com' };
    const first = store.loadRepo(hosted);
    const second = store.loadRepo({ ...hosted, host: 'https://ghe.example.com/' });

    slow.resolve(metadata);
    await Promise.all([first, second]);

    expect(provider.metadataCalls).toBe(1);
  });

  it('surfaces provider errors with their kind', async () => {
    provider.metadataResult = () => Promise.reject(new RepoProviderError('nope', 'not-found'));

    await store.loadRepo(slug);

    expect(store.phase()).toBe('error');
    expect(store.error()?.kind).toBe('not-found');
  });

  it('retries after an error', async () => {
    provider.metadataResult = () => Promise.reject(new RepoProviderError('nope', 'network'));
    await store.loadRepo(slug);
    expect(store.phase()).toBe('error');

    provider.metadataResult = () => Promise.resolve(metadata);
    store.retry();
    await vi.waitFor(() => expect(store.phase()).toBe('ready'));
    expect(provider.metadataCalls).toBe(2);
  });

  describe('self-hosted instance host validation', () => {
    it.each([
      // Dangerous / non-web schemes.
      "javascript:alert('xss')",
      'javascript://alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      // Local, private-network and cloud-metadata addresses (SSRF targets).
      'http://localhost',
      'http://127.0.0.1:8080',
      'http://192.168.1.1',
      'http://10.0.0.5',
      'http://169.254.169.254',
      'http://[::1]',
    ])('rejects the dangerous host %s without contacting the provider', async (host) => {
      await store.loadRepo({ provider: 'github', owner: 'acme', repo: 'rocket', host });

      // The host never reaches a fetch(): the provider is not called at all.
      expect(provider.metadataCalls).toBe(0);
      expect(store.phase()).toBe('error');
      // The malicious host is dropped, so nothing can later render it as a link.
      expect(store.slug()?.host).toBeUndefined();
    });

    it('normalises a valid scheme-less host to its origin', async () => {
      await store.loadRepo({
        provider: 'github',
        owner: 'acme',
        repo: 'rocket',
        host: 'git.example.com/',
      });

      expect(store.phase()).toBe('ready');
      expect(store.slug()?.host).toBe('https://git.example.com');
    });

    it('re-rejects the bad host on retry instead of loading the public repo', async () => {
      await store.loadRepo({
        provider: 'github',
        owner: 'acme',
        repo: 'rocket',
        host: "javascript:alert('xss')",
      });
      expect(store.phase()).toBe('error');
      expect(provider.metadataCalls).toBe(0);

      // "Try again" must not silently fall back to the public owner/repo.
      store.retry();
      await vi.waitFor(() => expect(store.phase()).toBe('error'));
      expect(provider.metadataCalls).toBe(0);
      expect(store.slug()?.host).toBeUndefined();
    });
  });

  describe('exploring a partially-loaded repository', () => {
    it('keeps the loaded tree when a reload of the same repo fails, and explores it on demand', async () => {
      await store.loadRepo(slug);
      expect(store.phase()).toBe('ready');
      expect(store.tree().length).toBeGreaterThan(0);

      // A forced reload (retry / ref change) of the SAME repo is then blocked.
      provider.metadataResult = () =>
        Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'));
      await store.loadRepo(slug, undefined, { force: true });

      expect(store.phase()).toBe('error');
      // The previously-loaded tree survived the failed reload.
      expect(store.tree().length).toBeGreaterThan(0);
      expect(store.canExplorePartial()).toBe(true);

      store.exploreAnyway();
      expect(store.phase()).toBe('ready');
      expect(store.incomplete()).toBe(true);
      expect(store.tree().length).toBeGreaterThan(0);
    });

    it('restores the loaded ref when exploring after a failed ref switch', async () => {
      await store.loadRepo(slug); // defaults to the main branch
      expect(store.ref()).toBe('main');

      // Switching to another ref on the same repo is blocked.
      provider.metadataResult = () =>
        Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'));
      await store.loadRepo(slug, 'develop');
      expect(store.phase()).toBe('error');
      expect(store.canExplorePartial()).toBe(true);

      store.exploreAnyway();
      expect(store.phase()).toBe('ready');
      // The kept tree is the main tree, so the ref is restored to match it
      // rather than misrepresenting it as the failed 'develop'.
      expect(store.ref()).toBe('main');
    });

    it('clears a different repo on failure, leaving nothing to explore', async () => {
      await store.loadRepo(slug);
      expect(store.tree().length).toBeGreaterThan(0);

      provider.metadataResult = () =>
        Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'));
      await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });

      expect(store.phase()).toBe('error');
      expect(store.tree().length).toBe(0);
      expect(store.canExplorePartial()).toBe(false);
      // With nothing loaded, exploring is a no-op.
      store.exploreAnyway();
      expect(store.phase()).toBe('error');
    });

    it('clears the incomplete flag once a later load succeeds', async () => {
      await store.loadRepo(slug);
      provider.metadataResult = () =>
        Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'));
      await store.loadRepo(slug, undefined, { force: true });
      store.exploreAnyway();
      expect(store.incomplete()).toBe(true);

      provider.metadataResult = () => Promise.resolve(metadata);
      await store.loadRepo(slug, undefined, { force: true });
      expect(store.phase()).toBe('ready');
      expect(store.incomplete()).toBe(false);
    });
  });

  it('ignores results of a superseded load (race safety)', async () => {
    const slow = deferred<RepoMetadata>();
    provider.metadataResult = () => slow.promise;
    const first = store.loadRepo(slug);

    provider.metadataResult = () => Promise.resolve({ ...metadata, fullName: 'other/repo' });
    const second = store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });

    slow.resolve({ ...metadata, fullName: 'acme/rocket' });
    await Promise.all([first, second]);

    expect(store.metadata()?.fullName).toBe('other/repo');
    expect(store.phase()).toBe('ready');
  });

  it('keeps a commit that arrives late out of the next repository', async () => {
    const late = deferred<FullCommit>();
    provider.commitResult = () => late.promise;
    await store.loadRepo(slug);
    const diff = store.loadDiff('README.md', 'c1');
    await store.loadRepo({ ...slug, repo: 'other' });
    late.resolve(commit('c1'));
    await diff;

    await store.openFile('README.md', 'c1');
    expect(store.viewAtCommit()).toBeNull();
  });

  it('asks for a file that is missing from a truncated listing', async () => {
    provider.treeResult = () => Promise.resolve({ entries, truncated: true, commit: 'c9' });
    await store.loadRepo(slug);

    await store.openFile('z/last.ts');

    expect(provider.fileAtRefCalls).toEqual([{ path: 'z/last.ts', ref: 'c9' }]);
    expect(store.selectedFile()?.status).toBe('ready');
  });

  it('opens a file and caches its content per path', async () => {
    await store.loadRepo(slug);

    await store.openFile('README.md');
    await store.openFile('README.md');

    expect(provider.fileCalls).toEqual(['README.md']);
    const state = store.selectedFile();
    expect(state?.status).toBe('ready');
    expect(state?.status === 'ready' && state.file.kind === 'text' && state.file.text).toBe(
      'content of README.md',
    );
  });

  it('expands all ancestors when opening a nested file', async () => {
    await store.loadRepo(slug);

    await store.openFile('src/deep/main.ts');

    expect(store.expandedDirs().has('src')).toBe(true);
    expect(store.expandedDirs().has('src/deep')).toBe(true);
    expect(store.selectedPath()).toBe('src/deep/main.ts');
  });

  it('expands the folders of a file that was called something else', async () => {
    await store.loadRepo(slug);

    await store.openFile('lib/main.ts', 'c1', 'src/deep/main.ts');

    expect([...store.expandedDirs()]).toEqual(['src', 'src/deep']);
    expect(store.selectedPath()).toBe('lib/main.ts');
  });

  it('marks unknown paths as errors without calling the provider', async () => {
    await store.loadRepo(slug);

    await store.openFile('does/not/exist.ts');

    expect(provider.fileCalls).toEqual([]);
    expect(store.selectedFile()?.status).toBe('error');
  });

  it('records successful loads in recent repos', async () => {
    await store.loadRepo(slug);

    const stored = JSON.parse(localStorage.getItem('time-tracer.recent-repos') ?? '[]') as {
      owner: string;
      repo: string;
    }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ owner: 'acme', repo: 'rocket' });
  });

  it('toggles directories', async () => {
    await store.loadRepo(slug);

    store.toggleDir('src');
    expect(store.expandedDirs().has('src')).toBe(true);
    store.toggleDir('src');
    expect(store.expandedDirs().has('src')).toBe(false);
  });

  describe('time travel (openFile at a commit)', () => {
    const text = async (path: string, content: string): Promise<RepoFile> => ({
      kind: 'text',
      path,
      sha: 'blob',
      size: content.length,
      text: content,
    });

    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    it('fetches historical content via getFileAtRef and caches it separately', async () => {
      await store.openFile('README.md');
      await store.openFile('README.md', 'oldsha');

      expect(provider.fileCalls).toEqual(['README.md']);
      expect(provider.fileAtRefCalls).toEqual([{ path: 'README.md', ref: 'oldsha' }]);
      expect(store.viewAt()).toBe('oldsha');
      const state = store.selectedFile();
      expect(state?.status === 'ready' && state.file.kind === 'text' && state.file.text).toBe(
        'content of README.md at oldsha',
      );
    });

    it('knows the current version by the commit that made it, too, if the host names that', async () => {
      provider.fileResult = async ({ path }) => ({ ...(await text(path, 'A\n')), maker: 'c1' });
      await store.openFile('README.md');
      await store.openFile('README.md', 'c1');

      expect(provider.fileAtRefCalls).toEqual([]);
      expect(store.selectedFile()).toMatchObject({ status: 'ready', file: { text: 'A\n' } });
    });

    it('does not take a file for one of the branch that was loaded meanwhile', async () => {
      const late = deferred<RepoFile>();
      provider.fileResult = () => late.promise;
      const opening = store.openFile('README.md');
      await store.loadRepo(slug, 'v2');
      late.resolve(await text('README.md', 'main\n'));
      await opening;

      provider.fileResult = ({ path }) => text(path, 'v2\n');
      await store.openFile('README.md');
      expect(store.selectedFile()).toMatchObject({ status: 'ready', file: { text: 'v2\n' } });
    });

    it('returns to the cached tip version without refetching', async () => {
      await store.openFile('README.md');
      await store.openFile('README.md', 'oldsha');
      await store.openFile('README.md', null);

      expect(provider.fileCalls).toEqual(['README.md']);
      expect(store.viewAt()).toBeNull();
      const state = store.selectedFile();
      expect(state?.status === 'ready' && state.file.kind === 'text' && state.file.text).toBe(
        'content of README.md',
      );
    });

    it('surfaces a missing path at the commit as a file error', async () => {
      provider.fileAtRefResult = () => Promise.reject(new RepoProviderError('gone', 'not-found'));

      await store.openFile('README.md', 'oldsha');

      expect(store.selectedFile()).toMatchObject({ status: 'error', message: 'gone' });
    });

    it('clearSelection resets the time-travel state', async () => {
      await store.openFile('README.md', 'oldsha');
      await store.startLineTrace('README.md', 'oldsha', { start: 1, end: 1 });
      expect(store.lineTrace()).not.toBeNull();
      store.clearSelection();

      expect(store.selectedPath()).toBeNull();
      expect(store.viewAt()).toBeNull();
      expect(store.lineTrace()).toBeNull();
    });
  });

  // Hosts answer "not found" for everything in a repository they hide, for example
  // when the token of a private one was removed while it is open.
  it.each<[string, () => Promise<void>, () => unknown]>([
    ['a file', () => store.openFile('README.md'), () => store.selectedFile()],
    ['a version', () => store.openFile('README.md', 'c1'), () => store.selectedFile()],
    [
      'the history',
      () => store.openFile('README.md').then(() => store.loadHistory('README.md')),
      () => store.historyError(),
    ],
    ['blame', () => store.loadBlame('README.md'), () => store.blameFor('README.md', null)],
    [
      'a comparison',
      () => store.openFile('README.md', 'c1').then(() => store.loadDiff('README.md', 'c1')),
      () => store.selectedDiff(),
    ],
    ['the commits', () => store.loadBranchGraph(), () => store.branchGraph()],
    ['the overview', () => store.computeCoChange(), () => store.coChange()],
  ])('says that a repository is hidden, not that %s is missing', async (_, ask, answer) => {
    await store.loadRepo(slug);
    const missing = (): Promise<never> =>
      Promise.reject(new RepoProviderError('no such thing', 'not-found'));
    provider.fileResult = provider.fileAtRefResult = provider.listCommitsResult = missing;
    provider.commitResult = provider.commitFilesResult = missing;
    provider.metadataResult = () =>
      Promise.reject(new RepoProviderError('Repository not found.', 'not-found'));

    await ask();

    expect(JSON.stringify(answer())).toContain(
      'Repository not found. Check the access token on the start page.',
    );
  });

  describe('file history', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
      await store.openFile('README.md');
    });

    it('loads the first page for the snapshot ref', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);

      await store.loadHistory('README.md');

      expect(provider.listCommitsCalls).toEqual([{ ref: 'main', path: 'README.md', perPage: 30 }]);
      expect(store.historyStatus()).toBe('ready');
      expect(store.history().map((c) => c.sha)).toEqual(['c1', 'c2']);
      expect(store.historyHasMore()).toBe(false);
    });

    it('does not reload history for the same path', async () => {
      await store.loadHistory('README.md');
      await store.loadHistory('README.md');

      expect(provider.listCommitsCalls).toHaveLength(1);
    });

    it('paginates and appends older commits', async () => {
      const fullPage = Array.from({ length: 30 }, (_, i) => commit(`a${i}`));
      provider.listCommitsResult = () => Promise.resolve(fullPage);
      await store.loadHistory('README.md');
      expect(store.historyHasMore()).toBe(true);

      provider.listCommitsResult = () => Promise.resolve([commit('tail')]);
      await store.loadMoreHistory();

      expect(provider.listCommitsCalls[1]).toMatchObject({ page: 2 });
      expect(store.history()).toHaveLength(31);
      expect(store.history().at(-1)?.sha).toBe('tail');
      expect(store.historyHasMore()).toBe(false);
    });

    it('loads every remaining page at once with loadAllHistory', async () => {
      const page1 = Array.from({ length: 30 }, (_, i) => commit(`a${i}`));
      const page2 = Array.from({ length: 30 }, (_, i) => commit(`b${i}`));
      let calls = 0;
      provider.listCommitsResult = () => {
        calls++;
        // Pages 1–2 are full (more remains); page 3 ends the history.
        return Promise.resolve(calls === 1 ? page1 : calls === 2 ? page2 : [commit('tail')]);
      };
      await store.loadHistory('README.md');
      expect(store.historyHasMore()).toBe(true);

      await store.loadAllHistory();

      // The first page came from loadHistory (no page param); load-all walked on.
      expect(provider.listCommitsCalls.map((c) => c.page)).toEqual([undefined, 2, 3]);
      expect(store.history()).toHaveLength(61);
      expect(store.history().at(-1)?.sha).toBe('tail');
      expect(store.historyHasMore()).toBe(false);
      expect(store.historyStatus()).toBe('ready');
    });

    describe('for an older version', () => {
      beforeEach(() => serveLongPast(provider));
      const pages = () => provider.listCommitsCalls.filter(({ ref }) => ref === 'main').length;

      it.each([
        ['the commit is there', 'c70'],
        ['the commit is there that made it', 'x70'],
      ])('loads pages until %s', async (_, at) => {
        await follow(at);

        expect(store.history().at(-1)?.sha).toBe('c89');
        expect(store.historyHasMore()).toBe(true);
        expect(pages()).toBe(3);
        expect(provider.listCommitsCalls).toHaveLength(4); // and one to look that commit up
      });

      it('leaves it at the first page when that will do', async () => {
        await follow('c29');
        expect(provider.listCommitsCalls).toHaveLength(1);

        await follow('elsewhere'); // no commit made that version
        expect(pages()).toBe(1);
      });

      it('stops after 150 commits on a host', async () => {
        await follow('c170');
        await follow('c170');

        expect(store.history()).toHaveLength(150);
        expect(pages()).toBe(5);
      });

      it('goes all the way in a local folder, where that is free', async () => {
        provider.primeHistories = () => Promise.resolve();
        await follow('c170');
        expect(store.history()).toHaveLength(180);
      });

      it('loads no page more when the one it needs has arrived meanwhile', async () => {
        // The changes view needs the version of a commit and the one before it at once.
        const lookedUp = deferred<void>();
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = async (options) => {
          if (options.ref === 'x40') await lookedUp.promise;
          return answer(options);
        };
        const before = store.loadBlame('README.md', 'x40');
        await follow('c40');
        lookedUp.resolve();
        await before;

        expect(pages()).toBe(2);
      });

      it.each([
        ['another version is on screen', () => store.openFile('README.md')],
        ['another file is', () => store.openFile('src/deep/main.ts', 'c100')],
        ['none is', () => store.clearSelection()],
      ])('ends the search when %s', async (_, leave) => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) => {
          if (options.page === 2) void leave();
          return answer(options);
        };
        await follow('c100');
        expect(pages()).toBe(2);
      });

      it('asks the next repository for nothing when that is loaded meanwhile', async () => {
        const lookedUp = deferred<CommitInfo[]>();
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          options.ref === 'c70' ? lookedUp.promise : answer(options);
        const history = follow('c70');
        await vi.waitFor(() => expect(provider.listCommitsCalls).toHaveLength(2));
        await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
        expect(provider.listCommitsCalls).toHaveLength(2);
        provider.listCommitsResult = answer;
        await follow('c70');
        expect(pages()).toBe(1 + 3);

        lookedUp.resolve([commit('elsewhere')]);
        await history;
        expect(pages()).toBe(1 + 3);
      });

      it.each([
        ['a page', ({ page }: { page?: number }) => page === 3, 60, 'limit reached'],
        ['that commit', ({ ref }: { ref?: string }) => ref === 'c70', 30, null],
      ])('shows what there is when %s cannot be loaded', async (_, down, length, error) => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          down(options)
            ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
            : answer(options);
        await follow('c70');

        expect(store.history()).toHaveLength(length);
        expect(store.historyError()).toBe(error);
      });

      it('goes on to the version when the first page arrives at the second try', async () => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = () => Promise.reject(new RepoProviderError('boom', 'network'));
        await store.openFile('README.md', 'c70');
        await store.loadHistory('README.md', 'c70');
        expect(store.historyError()).toBe('boom');

        provider.listCommitsResult = answer;
        await store.loadMoreHistory(); // "Try again" in the panel
        expect(store.history()).toHaveLength(90);
      });
    });

    it('exposes errors and recovers when asked again', async () => {
      provider.listCommitsResult = () => Promise.reject(new RepoProviderError('boom', 'network'));
      await store.loadHistory('README.md');
      expect(store.historyStatus()).toBe('error');
      expect(store.historyError()).toBe('boom');

      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      await store.loadMoreHistory();
      expect(store.historyStatus()).toBe('ready');
      expect(store.history()).toHaveLength(1);
    });

    it('keeps the pages that arrived when "Load all" fails, and goes on from there', async () => {
      const pageOf = (name: string): CommitInfo[] =>
        Array.from({ length: 30 }, (_, i) => commit(`${name}${i}`));
      let down = true;
      provider.listCommitsResult = ({ page }) => {
        if (page === 3 && down) return Promise.reject(new RepoProviderError('boom', 'network'));
        return Promise.resolve(page === 3 ? [commit('tail')] : pageOf(page === 2 ? 'b' : 'a'));
      };
      await store.loadHistory('README.md');
      await store.loadAllHistory();

      expect(store.historyStatus()).toBe('error');
      expect(store.historyError()).toBe('boom');
      expect(store.history()).toHaveLength(60);
      expect(store.historyHasMore()).toBe(true);

      down = false;
      await store.loadAllHistory();
      expect(store.historyStatus()).toBe('ready');
      expect(store.history().at(-1)?.sha).toBe('tail');
      expect(provider.listCommitsCalls.map((c) => c.page)).toEqual([undefined, 2, 3, 3]);
    });

    it('leaves the message standing when blame goes on with the pages that arrived', async () => {
      provider.listCommitsResult = ({ page = 1 }) =>
        page === 3
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : Promise.resolve(Array.from({ length: 30 }, (_, i) => commit(`p${page}-${i}`)));
      await store.loadHistory('README.md');
      await store.loadAllHistory();
      await store.loadBlame('README.md'); // the viewer does this whenever the history grows

      expect(store.historyError()).toBe('limit reached');
    });

    it('stops loading all when another file is opened, keeping what has arrived', async () => {
      const second = deferred<CommitInfo[]>();
      provider.listCommitsResult = ({ path, page = 1 }) => {
        if (path !== 'README.md') return Promise.resolve([commit('m1')]);
        if (page === 2) return second.promise;
        const size = page === 1 ? 30 : 1;
        return Promise.resolve(Array.from({ length: size }, (_, i) => commit(`p${page}-${i}`)));
      };
      await store.loadHistory('README.md');
      const all = store.loadAllHistory();
      await store.openFile('src/deep/main.ts');
      second.resolve(Array.from({ length: 30 }, (_, i) => commit(`p2-${i}`)));
      await all;

      expect(provider.listCommitsCalls.filter((c) => c.path === 'README.md')).toHaveLength(2);
      expect(store.history()).toEqual([]);
      await store.openFile('README.md');
      expect(store.history()).toHaveLength(60);
      expect(store.historyHasMore()).toBe(true);
    });

    it('shows a history that arrived after the file was left when coming back to it', async () => {
      const slow = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => slow.promise;
      const first = store.loadHistory('README.md');
      provider.listCommitsResult = () => Promise.resolve([commit('m1')]);
      await store.openFile('src/deep/main.ts');
      await store.loadHistory('src/deep/main.ts');
      slow.resolve([commit('r1')]);
      await first;
      expect(store.history().map((c) => c.sha)).toEqual(['m1']);

      await store.openFile('README.md');
      expect(store.history().map((c) => c.sha)).toEqual(['r1']);
      expect(provider.listCommitsCalls).toHaveLength(2);
    });

    describe('the way forwards across a rename', () => {
      const everywhere: readonly Served[] = ['host', 'azure', 'gitlab', 'local'];

      async function load(past: FakePast, tip: string, as: Served): Promise<void> {
        past.serve(provider, tip, as);
        await store.loadRepo({ ...slug, provider: provider.id }, undefined, { force: true });
      }

      /** Steps on up to the current version, as the page does where the file is `today` now. */
      async function walk(path: string, at: string, today?: string): Promise<string[]> {
        const steps: string[] = [];
        for (let sha: string | null = at; sha !== null;) {
          if (today) await store.openFile(path, sha, today);
          const next = await store.newerCommit(path, sha, () => true);
          ({ sha, path } = next);
          steps.push(`${sha ?? 'now'} ${path}${next.base ? ` was ${next.base}` : ''}`);
        }
        return steps;
      }

      const [c5, c4, c3, c2, c1, c0] = inLine('c5', 'c4', 'c3', 'c2', 'c1', 'c0');
      const twice = new FakePast([
        [c5, { 'c.md': 'A\nB\nC\nD\n' }],
        [c4, { 'c.md': 'A\nB\nC\n' }],
        [c3, { 'b.md': 'A\nB\nC\n' }],
        [c2, { 'b.md': 'A\nB\n' }],
        [c1, { 'a.md': 'A\nB\n' }],
        [c0, { 'a.md': 'A\n' }],
      ]);

      it.each(everywhere)('goes on under the new name, each time (%s)', async (as) => {
        await load(twice, 'c5', as);
        const way = ['c1 a.md', 'c2 b.md was a.md', 'c3 b.md', 'c4 c.md was b.md', 'c5 c.md'];
        expect(await walk('a.md', 'c0', 'c.md')).toEqual([...way, 'now c.md']);
        // Only the commits that a name ends with were asked what they have changed.
        expect(provider.commitFilesCalls.filter((sha) => sha !== 'c2' && sha !== 'c4')).toEqual([]);
        // Also by a link that does not know the present name, or to the commit that took it away.
        expect(await walk('a.md', 'c0', 'a.md')).toEqual([...way, 'now c.md']);
        expect(await walk('a.md', 'c2', 'a.md')).toEqual([...way.slice(1), 'now c.md']);
      });

      it.each(everywhere)('goes on under a name that only blame has found out (%s)', async (as) => {
        const moved = new FakePast([
          [c2, { 'lib/a.md': 'A\nB\nC\nD\nE\n' }],
          [c1, { 'lib/a.md': 'A\nB\nC\nD\n' }],
          [c0, { 'a.md': 'A\nB\nC\n' }],
        ]);
        await load(moved, 'c2', as);
        // Of a very large commit, hosts list renamed files as added and removed.
        provider.commitFilesResult = async () => [
          { path: 'lib/a.md', status: 'added' },
          { path: 'a.md', status: 'removed' },
          ...Array.from({ length: 411 }, (_, i) => ({ path: `other/${i}`, status: 'added' })),
        ];
        await store.openFile('lib/a.md', 'c2');
        await store.loadBlame('lib/a.md', 'c2');
        provider.commitFilesResult = () => Promise.reject(new Error('Nobody has to ask again.'));
        const way = ['c1 lib/a.md was a.md', 'c2 lib/a.md', 'now lib/a.md'];
        expect(await walk('a.md', 'c0')).toEqual(way);
        expect(await walk('a.md', 'c1')).toEqual(way);
      });

      it.each(everywhere)(
        'goes on with the open one of the two that a file was split into (%s)',
        async (as) => {
          const split = new FakePast([
            [c3, { 'first.md': 'A\nB\nC\n', 'rest.md': 'X\nY\n' }],
            [c2, { 'first.md': 'A\nB\nC\n', 'rest.md': 'X\n' }],
            [c1, { 'all.md': 'A\nB\nC\nX\n' }],
            [c0, { 'all.md': 'A\nB\n' }],
          ]);
          await load(split, 'c3', as);
          const rest = ['c1 all.md', 'c2 rest.md was all.md', 'c3 rest.md', 'now rest.md'];
          const first = ['c1 all.md', 'c2 first.md was all.md', 'now first.md'];
          expect(await walk('all.md', 'c0', 'rest.md')).toEqual(rest);
          expect(await walk('all.md', 'c0', 'first.md')).toEqual(first);
          // What blame finds out about one of them does not lead the other one astray.
          await store.loadBlame('first.md');
          expect(await walk('all.md', 'c0', 'rest.md')).toEqual(rest);
          await store.loadBlame('rest.md');
          expect(await walk('all.md', 'c0', 'first.md')).toEqual(first);
        },
      );

      it.each(everywhere)(
        'does not go to another file that had the present name at that time (%s)',
        async (as) => {
          const reused = new FakePast([
            [c3, { 'd.md': 'A\nB\nC\n' }],
            [c2, { 'b.md': 'A\nB\nC\n' }],
            [c1, { 'b.md': 'A\nB\nC\n', 'd.md': 'X\nY\n' }],
            [c0, { 'a.md': 'A\nB\n' }],
          ]);
          await load(reused, 'c3', as);
          const way = ['c1 b.md was a.md', 'c3 d.md was b.md', 'now d.md'];
          expect(await walk('a.md', 'c0', 'd.md')).toEqual(way);
        },
      );

      it.each(everywhere)(
        'goes on with the open file where a merge has kept both (%s)',
        async (as) => {
          const kept = new FakePast([
            [commit('m', ['c0', 'c1']), { 'a.md': 'A\nB\nC\n', 'b.md': 'A\nB\nC\nD\n' }],
            [commit('c1', ['c0']), { 'b.md': 'A\nB\nC\nD\n' }],
            [c0, { 'a.md': 'A\nB\nC\n' }],
          ]);
          await load(kept, 'm', as);
          await store.openFile('b.md', 'm');
          await store.loadBlame('b.md', 'm');
          expect(await walk('a.md', 'c0', 'b.md')).toEqual(['c1 b.md was a.md', 'now b.md']);
          // These two list the commit under the old name as well.
          const extra = as === 'local' || as === 'gitlab' ? ['c1 a.md'] : [];
          expect(await walk('a.md', 'c0', 'a.md')).toEqual([...extra, 'now a.md']);

          // Another branch does not have that commit.
          await load(kept, 'c0', as);
          expect(await walk('a.md', 'c0', 'b.md')).toEqual(['now a.md']);
        },
      );

      // Older GitLab servers list no merges, so there nothing comes after one.
      it.each(everywhere.filter((as) => as !== 'gitlab'))(
        'goes on with the merge that has it under the new name (%s)',
        async (as) => {
          const merged = new FakePast([
            [commit('m', ['c2', 'c1']), { 'lib/a.md': 'A\nB\nC\nD\nE\n' }],
            [commit('c2', ['c0']), { 'lib/a.md': 'A\nB\nC\n' }],
            [commit('c1', ['c0']), { 'a.md': 'A\nB\nC\nD\n' }], // on a branch of its own
            [c0, { 'a.md': 'A\nB\nC\n' }],
          ]);
          await load(merged, 'm', as);
          await store.openFile('lib/a.md', 'm');
          await store.loadBlame('lib/a.md', 'm');
          const way = ['c2 lib/a.md was a.md', 'm lib/a.md', 'now lib/a.md'];
          // Only a folder lists what was done on that branch. Then nothing is passed over.
          const [own, rest] = as === 'local' ? [['c1 a.md'], way] : [[], way.slice(1)];
          expect(await walk('a.md', 'c0')).toEqual([...own, ...way]);
          expect(await walk('a.md', 'c1')).toEqual(rest);
        },
      );

      // The others say who made a version only along with its content.
      it.each(['host', 'local'] as const)(
        'goes by what the commit has changed where its version cannot be read (%s)',
        async (as) => {
          await load(twice, 'c5', as);
          const { fileAtRefResult } = provider;
          const fails = () => Promise.reject(new RepoProviderError('Not now', 'rate-limited'));
          provider.fileAtRefResult = (path, ref) =>
            ref === 'c4' ? fails() : fileAtRefResult(path, ref);
          expect(await walk('b.md', 'c4')).toEqual(['c4 c.md was b.md', 'c5 c.md', 'now c.md']);

          provider.commitFilesResult = fails; // now nobody knows whether it goes on
          await store.loadRepo({ ...slug, provider: provider.id }, undefined, { force: true });
          await expect(walk('b.md', 'c4')).rejects.toMatchObject({ kind: 'rate-limited' });
        },
      );

      it.each(everywhere)(
        'does not go to another file that was given the old name later (%s)',
        async (as) => {
          const reused = new FakePast([
            [c4, { 'a.md': 'X\nY\n', 'c.md': 'A\nB\nC\n' }],
            [c3, { 'a.md': 'X\nY\n', 'b.md': 'A\nB\n' }],
            [c2, { 'a.md': 'X\n', 'b.md': 'A\nB\n' }],
            [c1, { 'b.md': 'A\nB\n' }],
            [c0, { 'a.md': 'A\nB\n' }],
          ]);
          await load(reused, 'c4', as);
          const way = ['c1 b.md was a.md', 'c4 c.md was b.md', 'now c.md'];
          expect(await walk('a.md', 'c0', 'c.md')).toEqual(['c1 a.md', ...way]);
          // From the other file, "Older" leads there as well, and this is the way back.
          const back = ['c1 a.md', 'c2 a.md', 'c3 a.md', 'now a.md'];
          expect(await walk('a.md', 'c0', 'a.md')).toEqual(back);
          await store.loadBlame('a.md');
          await store.loadBlame('c.md'); // after that, it is known beforehand
          expect(await walk('a.md', 'c0', 'c.md')).toEqual(way);
          expect(await walk('a.md', 'c0', 'a.md')).toEqual(back);

          // Nor does a key press before it is known that the file is gone from there.
          await store.loadRepo({ ...slug, provider: provider.id }, undefined, { force: true });
          const { fileAtRefResult } = provider;
          provider.fileAtRefResult = async (path, ref) => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return fileAtRefResult(path, ref);
          };
          void store.openFile('a.md', 'c1', 'c.md');
          const renamed = { sha: 'c1', path: 'b.md', base: 'a.md' };
          expect(await store.newerCommit('a.md', 'c1', () => true)).toEqual(renamed);
        },
      );

      it('goes on under the old name as long as a branch had it', async () => {
        const merged = new FakePast([
          [commit('m', ['c1', 'c2']), { 'b.md': 'A\nB\nC\n' }], // as it was on the branch
          [commit('c2', ['c0']), { 'a.md': 'A\nB\nC\n' }],
          [commit('c1', ['c0']), { 'b.md': 'A\nB\n' }],
          [c0, { 'a.md': 'A\nB\n' }],
        ]);
        await load(merged, 'm', 'local');
        await store.loadBlame('b.md');
        const way = ['c1 a.md', 'c2 a.md', 'm b.md', 'now b.md'];
        expect(await walk('a.md', 'c0', 'b.md')).toEqual(way);
      });

      it('goes on under the new name where it was given, although a branch kept the old one', async () => {
        const merged = new FakePast([
          [commit('m', ['c1', 'c2']), { 'b.md': 'A\nB\nC\nD\n' }], // what both have added
          [commit('c2', ['c0']), { 'a.md': 'A\nB\nC\n' }],
          [commit('c1', ['c0']), { 'b.md': 'A\nB\nD\n' }],
          [c0, { 'a.md': 'A\nB\n' }],
        ]);
        await load(merged, 'm', 'local');
        await store.loadBlame('b.md');
        const way = ['c1 b.md was a.md', 'm b.md', 'now b.md'];
        expect(await walk('a.md', 'c1', 'b.md')).toEqual(way);
      });

      it('does not take a folder for the file that had its name before', async () => {
        const moved = new FakePast([
          [c1, { 'setup/main.sh': 'A\nB\n' }],
          [c0, { setup: 'A\nB\n' }],
        ]);
        moved.serve(provider, 'c1', 'host');
        const { entries } = await provider.treeResult('c1');
        const setup: TreeEntry = { path: 'setup', name: 'setup', kind: 'dir', sha: 'tree' };
        provider.treeResult = async () => ({ entries: [setup, ...entries], truncated: false });
        await store.loadRepo({ ...slug, provider: provider.id }, undefined, { force: true });
        const way = ['c1 setup/main.sh was setup', 'now setup/main.sh'];
        expect(await walk('setup', 'c0', 'setup')).toEqual(way); // by a link with that name
      });

      it.each(everywhere)('goes with a file that has moved away and back (%s)', async (as) => {
        const back = new FakePast([
          [c3, { 'a.md': 'A\nB\nC\n' }],
          [c2, { 'b.md': 'A\nB\nC\n' }],
          [c1, { 'b.md': 'A\nB\n' }],
          [c0, { 'a.md': 'A\nB\n' }],
        ]);
        await load(back, 'c3', as);
        // Blame knows the way. Without it, the list of its present name leads on.
        const listed = as === 'gitlab' ? ['c1 a.md', 'c2 a.md', 'c3 a.md'] : ['c1 a.md', 'c3 a.md'];
        expect(await walk('a.md', 'c0', 'a.md')).toEqual([...listed, 'now a.md']);
        await store.loadBlame('a.md');
        const way = ['c1 b.md was a.md', 'c2 b.md', 'c3 a.md was b.md', 'now a.md'];
        expect(await walk('a.md', 'c0', 'a.md')).toEqual(way);
      });

      it.each(everywhere.filter((as) => as !== 'gitlab'))(
        'compares with the old name where a merge has renamed the file itself (%s)',
        async (as) => {
          const merged = new FakePast([
            [commit('m', ['c2', 'c1']), { 'b.md': 'A\nB\nC\nD\nE\n' }],
            [commit('c2', ['c0']), { 'a.md': 'A\nB\nC\nE\n' }],
            [commit('c1', ['c0']), { 'a.md': 'A\nB\nC\nD\n' }],
            [c0, { 'a.md': 'A\nB\nC\n' }],
          ]);
          await load(merged, 'm', as);
          const way = ['m b.md was a.md', 'now b.md'];
          expect(await walk('a.md', 'c2', 'b.md')).toEqual(way);
          await store.loadBlame('b.md', 'm');
          expect(await walk('a.md', 'c2', 'b.md')).toEqual(way);
        },
      );

      it('forgets what blame finds out after another branch was opened', async () => {
        await load(twice, 'c5', 'local');
        const { lastChange } = provider;
        let arrive = (): void => {};
        const late = new Promise<void>((resolve) => (arrive = resolve));
        provider.lastChange = vi.fn<NonNullable<typeof lastChange>>(async (...asked) => {
          if (asked[1] === 'a.md') await late;
          return lastChange!(...asked);
        });
        await store.openFile('c.md');
        const blame = store.loadBlame('c.md');
        const asked = expect.objectContaining({ provider: 'local' });
        await vi.waitFor(() => expect(provider.lastChange).toBeCalledWith(asked, 'a.md', 'c1'));
        await store.loadRepo({ ...slug, provider: provider.id }, 'c1');
        arrive();
        await blame;
        expect(await walk('a.md', 'c1')).toEqual(['now a.md']);
      });

      it('does not take a file for its own successor', async () => {
        const branch = new FakePast([
          [c1, { 'a.md': 'A\n', 'b.md': 'B\n' }],
          [c0, { 'a.md': 'A\n' }],
        ]);
        await load(branch, 'c0', 'host');
        provider.fileAtRefResult = () => Promise.reject(new RepoProviderError('Down', 'network'));
        await store.openFile('b.md', 'c1'); // on a branch that is not merged
        const newer = store.newerCommit('b.md', 'c1', () => true);
        await expect(newer).rejects.toThrow('This version is not listed');
      });

      it.each(everywhere)('leaves a name that only a merged branch had (%s)', async (as) => {
        const branch = new FakePast([
          [commit('m', ['c4', 'c3']), { 'c.md': 'A\nB\nC\nD\n', 'other.md': 'X\n' }],
          [commit('c4', ['c0']), { 'a.md': 'A\nB\n', 'other.md': 'X\n' }], // on main meanwhile
          [commit('c3', ['c2']), { 'c.md': 'A\nB\nC\nD\n' }],
          [commit('c2', ['c1']), { 'b.md': 'A\nB\nC\nD\n' }],
          [commit('c1', ['c0']), { 'b.md': 'A\nB\nC\n' }],
          [c0, { 'a.md': 'A\nB\n' }],
        ]);
        await load(branch, 'm', as);
        await store.openFile('c.md');
        await store.loadBlame('c.md'); // hosts do not list b.md at c1 and c2
        const steps = await walk('b.md', 'c1', 'c.md');
        expect(steps.slice(0, 2)).toEqual(['c2 b.md', 'c3 c.md was b.md']);
        expect(steps.at(-1)).toBe('now c.md');
      });

      it.each(everywhere)('goes by the blame of an old version, too (%s)', async (as) => {
        const away = new FakePast([
          [c5, { 'pkg/a.md': 'X\nY\n' }],
          [c4, { 'a.md': 'X\nY\n' }], // what was there before has no lines today
          [c3, { 'a.md': 'A\nB\nC\n' }],
          [c2, { 'lib/a.md': 'A\nB\nC\n' }],
          [c1, { 'lib/a.md': 'A\nB\n' }],
          [c0, { 'a.md': 'A\nB\n' }],
        ]);
        await load(away, 'c5', as);
        await store.openFile('pkg/a.md');
        await store.loadBlame('pkg/a.md');
        await store.openFile('a.md', 'c3', 'pkg/a.md');
        await store.loadBlame('a.md', 'c3');
        const there = ['c1 lib/a.md was a.md', 'c2 lib/a.md', 'c3 a.md was lib/a.md'];
        const on = ['c4 a.md', 'c5 pkg/a.md was a.md', 'now pkg/a.md'];
        expect(await walk('a.md', 'c0', 'pkg/a.md')).toEqual([...there, ...on]);
      });

      it.each(everywhere)('but rather by that of the current one (%s)', async (as) => {
        const beside = new FakePast([
          [commit('m', ['c3', 'c2']), { 'b.md': 'A\nB\nC\n', 'other.md': 'X\nY\n' }],
          [commit('x', ['c1']), { 'b.md': 'A\nB\nD\n' }], // on a branch that was not merged
          [commit('c3', ['c0']), { 'other.md': 'X\nY\n' }],
          [commit('c2', ['c1']), { 'b.md': 'A\nB\nC\n' }],
          [commit('c1', ['c0']), { 'a.md': 'A\nB\n' }],
          [c0, { 'other.md': 'X\n' }],
        ]);
        await load(beside, 'm', as);
        await store.openFile('b.md');
        await store.loadBlame('b.md');
        await store.openFile('b.md', 'x', 'b.md');
        await store.loadBlame('b.md', 'x');
        expect((await walk('a.md', 'c1', 'b.md'))[0]).toBe('c2 b.md was a.md');
      });

      it('and the open file goes on as itself', async () => {
        const meanwhile = new FakePast([
          [commit('m', ['c1', 'c3']), { 'a.md': 'X\nY\nC\nD\n' }],
          [commit('c3', ['c2']), { 'b.md': 'A\nB\nD\n' }], // on a branch
          [commit('c2', ['c0']), { 'b.md': 'A\nB\n' }],
          [commit('c1', ['c0']), { 'a.md': 'X\nY\nC\n' }], // on main
          [c0, { 'a.md': 'A\nB\n' }],
        ]);
        await load(meanwhile, 'm', 'local');
        await store.openFile('b.md', 'c3', 'a.md');
        await store.loadBlame('b.md', 'c3');
        const steps = await walk('a.md', 'c0', 'a.md');
        expect(steps.filter((step) => !step.endsWith(' a.md'))).toEqual([]);
      });

      it('goes by the list first, which also has what blame has passed over', async () => {
        const parallel = new FakePast([
          [commit('m', ['c2', 'c1']), 'A\nB\nC\n'],
          [commit('c2', ['c0']), 'A\nB\n'],
          [commit('c1', ['c0']), 'A\nC\n'],
          [c0, 'A\n'],
        ]);
        await load(parallel, 'm', 'host');
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        const way = ['c1 README.md', 'c2 README.md', 'm README.md', 'now README.md'];
        expect(await walk('README.md', 'c0', 'README.md')).toEqual(way);

        // And not without it, if it cannot be loaded now.
        await load(twice, 'c5', 'host');
        await store.openFile('c.md');
        await store.loadBlame('c.md');
        const fails = () => Promise.reject(new RepoProviderError('Not now', 'rate-limited'));
        provider.listCommitsResult = fails;
        const newer = store.newerCommit('b.md', 'c2', () => true);
        await expect(newer).rejects.toMatchObject({ kind: 'rate-limited' });
      });

      it.each(everywhere)('ends where the file was deleted (%s)', async (as) => {
        const deleted = new FakePast([
          [c1, { 'other.md': 'X\n' }],
          [c0, { 'a.md': 'A\n', 'other.md': 'X\n' }],
        ]);
        await load(deleted, 'c1', as);
        expect(await walk('a.md', 'c0')).toEqual(['c1 a.md', 'now a.md']);
      });

      it.each(everywhere)(
        'ends there also if that commit has changed the open file (%s)',
        async (as) => {
          const beside = new FakePast([
            [c1, { 'b.md': 'X\nY\nA\nB\n' }],
            [c0, { 'a.md': 'A\nB\n', 'b.md': 'X\nY\n' }],
          ]);
          await load(beside, 'c1', as);
          expect(await walk('a.md', 'c0', 'b.md')).toEqual(['c1 a.md', 'now a.md']);
        },
      );
    });

    describe('the commits next to a version', () => {
      let wanted = true;
      const goOn = (): boolean => wanted;
      const older = async (at: string | null) => (await store.olderCommit('README.md', at))?.sha;
      const newer = async (at: string) => (await store.newerCommit('README.md', at, goOn)).sha;
      const pages = () => provider.listCommitsCalls.filter(({ ref }) => ref === 'main').length;

      beforeEach(() => {
        wanted = true;
        serveLongPast(provider);
      });

      it('are its neighbours in the history', async () => {
        expect(await older('c3')).toBe('c4');
        expect(await newer('c3')).toBe('c2');
        expect(await newer('c1')).toBe('c0');
        expect(provider.listCommitsCalls).toHaveLength(1);
        expect(provider.commitFilesCalls).toEqual([]); // the name goes on
      });

      it('are found although the version itself cannot be read', async () => {
        const down = () => Promise.reject(new RepoProviderError('GitHub is down', 'network'));
        provider.fileAtRefResult = down;
        provider.commitFilesResult = down;
        await store.openFile('README.md', 'c3');
        expect(await older('c3')).toBe('c4');
        expect(await newer('c3')).toBe('c2');
      });

      it.each([false, true])(
        'are at hand while the version itself is still on its way (who made it is said there: %s)',
        async (namesMaker) => {
          provider.namesMaker = namesMaker;
          provider.fileAtRefResult = () => new Promise(() => {});
          expect(await older('c3')).toBe('c4');
          expect(await newer('c3')).toBe('c2');
        },
      );

      it('begin with the newest one before the current version', async () => {
        expect(await older(null)).toBe('c0');
        expect(await newer('c0')).toBeNull();
      });

      it('begin with the one that made it, when the viewed commit left the file alone', async () => {
        expect(await older('x3')).toBe('c3');
        expect(await newer('x3')).toBe('c2');
        expect(await newer('x0')).toBeNull();
      });

      it('are looked for as far back as need be', async () => {
        expect(await older('c29')).toBe('c30');
        expect(pages()).toBe(2);
        expect(await newer('c170')).toBe('c169');
        expect(pages()).toBe(6);
        expect(await older('c179')).toBe('c180');
        expect(pages()).toBe(7);
        expect(await older('c199')).toBeUndefined(); // the oldest
        expect(pages()).toBe(7);
      });

      it.each([
        ['c170', 'c171'],
        ['x170', 'c170'],
        ['c199', undefined],
      ])('take no request once a version too far back is on screen: %s', async (at, before) => {
        await follow(at);
        const { length } = provider.listCommitsCalls;
        expect(await older(at)).toBe(before);
        expect(provider.listCommitsCalls).toHaveLength(length);
      });

      it('are found on a host that names no parents, too', async () => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = async (options) =>
          (await answer(options)).map(({ sha }) => listed(sha));
        expect(await older('c170')).toBe('c171');
      });

      it('are named with one request per step at versions too far back', async () => {
        await follow('c170');
        expect(store.viewAtCommit()?.summary).toBe('commit c170');
        const { length } = provider.listCommitsCalls;
        for (const at of [170, 171, 172]) {
          const next = await store.olderCommit('README.md', `c${at}`);
          await Promise.all([
            store.loadDiff('README.md', next!.sha),
            store.openFile('README.md', next!.sha),
          ]);
          expect(store.viewAtCommit()?.summary).toBe(`commit c${at + 1}`);
          await store.loadHistory('README.md', next!.sha);
        }
        expect(provider.listCommitsCalls).toHaveLength(length + 2);
        expect(provider.getCommitCalls).toEqual([]);
      });

      it.each([
        ['the first page', 'main'],
        ['who made the version', 'c170'],
      ])('are no matter of the next repository, loaded before %s arrives', async (_, ref) => {
        const answer = provider.listCommitsResult;
        const late = deferred<CommitInfo[]>();
        provider.listCommitsResult = (options) =>
          options.ref === ref ? late.promise : answer(options);
        const next = older('c170');
        await vi.waitFor(() => expect(provider.listCommitsCalls.at(-1)).toMatchObject({ ref }));
        await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
        const { length } = provider.listCommitsCalls;
        provider.listCommitsResult = answer;
        late.resolve(await answer({ ref, perPage: 1 }));
        await next;
        expect(provider.listCommitsCalls).toHaveLength(length);

        // It says nothing about the next one either.
        await store.lastTouch('README.md', 'c171');
        expect(provider.listCommitsCalls).toHaveLength(length + 1);
      });

      it('begin with the one that made it also where newer edits were discarded', async () => {
        // m took the file from b1, and x left it alone. Neither is listed, but s1 is.
        new FakePast([
          [commit('x', ['m']), 'P\nA\n'],
          [commit('m', ['b1', 's1']), 'P\nA\n'],
          [commit('s1', ['b0']), 'A\nQ\n'],
          [commit('b1', ['b0']), 'P\nA\n'],
          [commit('b0'), 'A\n'],
        ]).serve(provider, 'x', 'local');
        await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
        await store.openFile('README.md', 'x');

        expect(await older('x')).toBe('b1');
        expect(await older(null)).toBe('b1');
        expect(store.history().map(({ sha }) => sha)).toEqual(['s1', 'b1', 'b0']);
      });

      it('go back to one that a wrong clock lists before the version', async () => {
        clockAhead.serve(provider, 'm', 'local');
        const elsewhere = [commit('z')]; // what the branch on screen has
        provider.listCommitsResult = ({ ref }) =>
          Promise.resolve(ref === 'm' ? elsewhere : [commit('b0'), commit('c1', ['g'])]);
        await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });

        expect(await older('c1')).toBe('b0');
      });

      it('do not wait for a page that they are not on', async () => {
        const answer = provider.listCommitsResult;
        const second = deferred<CommitInfo[]>();
        provider.listCommitsResult = (options) =>
          options.page === 2 ? second.promise : answer(options);
        const next = older('c29');
        expect(await newer('c29')).toBe('c28');

        second.resolve([commit('c30')]);
        expect(await next).toBe('c30');
      });

      it('are refused for a version that no commit made', async () => {
        const reason = { kind: 'not-found', message: expect.stringContaining('not listed in') };
        await expect(older('elsewhere')).rejects.toMatchObject(reason);
        await expect(newer('elsewhere')).rejects.toMatchObject(reason);
      });

      it.each([
        ['on a host', undefined],
        ['in a local folder', () => Promise.resolve()],
      ])('have no newer one for a version of another branch, %s', async (_, prime) => {
        provider.primeHistories = prime as never;
        // c30 has made it, but this branch lists 30 other commits.
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          options.ref === 'main' && options.page === 2 ? Promise.resolve([]) : answer(options);
        const reason = { kind: 'not-found', message: expect.stringContaining('not listed in') };
        await expect(newer('c30')).rejects.toMatchObject(reason);
        expect(await older('c30')).toBe('c31');
      });

      it('are not looked for any further once nobody wants them', async () => {
        const answer = provider.listCommitsResult;
        const second = deferred<CommitInfo[]>();
        provider.listCommitsResult = (options) =>
          options.page === 2 ? second.promise : answer(options);
        const next = newer('c170').catch(() => null);
        await vi.waitFor(() => expect(pages()).toBe(2));
        wanted = false;
        second.resolve(await answer({ ref: 'main', page: 2 }));
        await next;

        expect(pages()).toBe(2);
      });

      it.each([
        ['the first page', 'main', undefined, null, 'c0'],
        ['the first page, at a commit of it,', 'main', undefined, 'c3', 'c4'],
        ['the next page', 'main', 2, 'c29', 'c30'],
        ['an old version', 'c70', undefined, 'c70', 'c71'],
      ])('are missed when %s cannot be loaded, until it can', async (_, ref, page, at, next) => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          // Whoever has no first page asks for the commit alone, and is refused as well.
          (options.ref === ref && options.page === page) || (!page && options.ref === at)
            ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
            : answer(options);
        await expect(older(at)).rejects.toThrow('limit reached');

        provider.listCommitsResult = answer;
        expect(await older(at)).toBe(next);
      });

      it('do not need the page that has failed', async () => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          options.page === 2 ? Promise.reject(new Error('boom')) : answer(options);
        await store.loadHistory('README.md');
        await store.loadMoreHistory();

        expect(store.historyStatus()).toBe('error');
        expect(await older('c3')).toBe('c4');
      });

      it('do not need a page that only another one waits for', async () => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          options.page === 3 ? Promise.reject(new Error('boom')) : answer(options);
        const far = newer('c100');
        const near = newer('c40');
        await expect(far).rejects.toThrow('boom');
        expect(await near).toBe('c39');
      });
    });

    it('knows without asking who made the version of a listed commit', async () => {
      serveLongPast(provider);
      await store.loadHistory('README.md');
      expect((await store.lastTouch('README.md', 'c12'))?.sha).toBe('c12');
      expect(provider.listCommitsCalls).toHaveLength(1);

      expect((await store.lastTouch('README.md', 'x12'))?.sha).toBe('c12');
      expect(provider.listCommitsCalls).toHaveLength(2);
    });

    it('resolves viewAtCommit from the loaded history', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);
      await store.loadHistory('README.md');

      await store.openFile('README.md', 'c2');
      expect(store.viewAtCommit()?.sha).toBe('c2');

      await store.openFile('README.md', 'unknown-sha');
      expect(store.viewAtCommit()).toBeNull();
    });

    it('is reset by a new repository load', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      await store.loadHistory('README.md');
      await store.openFile('README.md', 'c1');

      await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });

      expect(store.historyStatus()).toBe('idle');
      expect(store.history()).toEqual([]);
      expect(store.viewAt()).toBeNull();
    });
  });

  describe('diffs (loadDiff)', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    function textFile(path: string, ref: string, text: string): Promise<RepoFile> {
      return Promise.resolve({ kind: 'text', path, sha: `blob-${ref}`, size: text.length, text });
    }

    it('diffs the commit version against its first parent', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.fileAtRefResult = (path, ref) =>
        textFile(path, ref, ref === 'child' ? 'a\nNEW\nc\n' : 'a\nb\nc\n');

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.baseSha).toBe('parent');
      expect(state.basePath).toBe('README.md');
      expect(state.headPath).toBe('README.md');
      expect(state.diff.added).toBe(1);
      expect(state.diff.removed).toBe(1);
      expect(provider.fileAtRefCalls).toEqual([
        { path: 'README.md', ref: 'child' },
        { path: 'README.md', ref: 'parent' },
      ]);
    });

    it('treats a missing base as an added file (diff vs empty)', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.fileAtRefResult = (path, ref) =>
        ref === 'parent'
          ? Promise.reject(new RepoProviderError('absent', 'not-found'))
          : textFile(path, ref, 'a\nb\n');

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.basePath).toBeNull();
      expect(state.headPath).toBe('README.md');
      expect(state.diff.added).toBe(2);
      expect(state.diff.removed).toBe(0);
    });

    it('shows a file introduced by a rename as added, not diffed against its source', async () => {
      // The oldest commit of a path's recorded history is where it was born:
      // present it as an addition rather than diffing it against the file it
      // was renamed from. That predecessor is reached via the history panel's
      // "Continue past the rename?" step instead (issue #8).
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'README.md', status: 'renamed', previousPath: 'docs/README.md' }]);
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'parent' && path === 'README.md') {
          return Promise.reject(new RepoProviderError('absent', 'not-found'));
        }
        if (ref === 'parent' && path === 'docs/README.md') {
          return textFile(path, ref, 'a\nold\nc\n');
        }
        return textFile(path, ref, 'a\nnew\nc\n');
      };

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.baseSha).toBe('parent');
      expect(state.basePath).toBeNull();
      expect(state.headPath).toBe('README.md');
      expect(state.diff.added).toBe(3);
      expect(state.diff.removed).toBe(0);
      // The file it was renamed from is never fetched as a diff base.
      expect(provider.fileAtRefCalls).not.toContainEqual({ path: 'docs/README.md', ref: 'parent' });
    });

    it('diffs against a chosen predecessor when a base path is given', async () => {
      // "Diff" on a rename candidate: compare the file at its creation against
      // the selected predecessor at the parent (issue #8 follow-up).
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'parent' && path === 'README.md') {
          return Promise.reject(new RepoProviderError('absent', 'not-found'));
        }
        if (ref === 'parent' && path === 'docs/OLD.md') {
          return textFile(path, ref, 'a\nold\nc\n');
        }
        return textFile(path, ref, 'a\nnew\nc\n');
      };

      await store.openFile('README.md', 'child');
      store.setCompareBase('docs/OLD.md');
      await store.loadDiff('README.md', 'child', 'docs/OLD.md');

      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.baseSha).toBe('parent');
      expect(state.basePath).toBe('docs/OLD.md');
      expect(state.headPath).toBe('README.md');
      expect(state.diff.added).toBe(1);
      expect(state.diff.removed).toBe(1);
      expect(provider.fileAtRefCalls).toContainEqual({ path: 'docs/OLD.md', ref: 'parent' });
    });

    it('caches the commit diff and a predecessor comparison separately', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'parent' && path === 'README.md') {
          return Promise.reject(new RepoProviderError('absent', 'not-found'));
        }
        if (ref === 'parent' && path === 'docs/OLD.md') {
          return textFile(path, ref, 'a\nold\nc\n');
        }
        return textFile(path, ref, 'a\nnew\nc\n');
      };

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child'); // the commit's own changes (added)
      await store.loadDiff('README.md', 'child', 'docs/OLD.md'); // vs the predecessor

      store.setCompareBase(null);
      expect(store.selectedDiff()).toMatchObject({ status: 'ready', basePath: null });
      store.setCompareBase('docs/OLD.md');
      expect(store.selectedDiff()).toMatchObject({ status: 'ready', basePath: 'docs/OLD.md' });
    });

    it('diffs a path renamed away against the new path at the commit', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'README.md', status: 'renamed', previousPath: 'docs/README.md' }]);
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'child' && path === 'docs/README.md') {
          return Promise.reject(new RepoProviderError('absent', 'not-found'));
        }
        if (ref === 'child' && path === 'README.md') {
          return textFile(path, ref, 'a\nnew\nc\n');
        }
        return textFile(path, ref, 'a\nold\nc\n');
      };

      await store.openFile('docs/README.md', 'child');
      await store.loadDiff('docs/README.md', 'child');

      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.basePath).toBe('docs/README.md');
      expect(state.headPath).toBe('README.md');
      expect(state.diff.added).toBe(1);
      expect(state.diff.removed).toBe(1);
      expect(provider.fileAtRefCalls).toContainEqual({ path: 'README.md', ref: 'child' });
    });

    it('diffs a root commit against nothing without fetching a base', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, []));
      provider.fileAtRefResult = (path, ref) => textFile(path, ref, 'only\n');

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.baseSha).toBeNull();
      expect(state.basePath).toBeNull();
      expect(state.headPath).toBe('README.md');
      expect(state.diff.added).toBe(1);
      expect(provider.fileAtRefCalls.filter((c) => c.ref !== 'child')).toEqual([]);
    });

    it('marks binary content as unavailable', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      provider.fileAtRefResult = (path, ref) =>
        ref === 'child'
          ? Promise.resolve({ kind: 'binary', path, sha: 'b', size: 10 })
          : textFile(path, ref, 'a\n');

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      expect(store.selectedDiff()).toMatchObject({ status: 'unavailable' });
    });

    it('refetches cached commits that lack parents (Azure DevOps lists)', async () => {
      // A history entry without parent ids must not be mistaken for a root.
      provider.listCommitsResult = () => Promise.resolve([listed('child')]);
      await store.loadHistory('README.md');
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      expect(provider.getCommitCalls).toEqual(['child']);
      const state = store.selectedDiff();
      expect(state?.status).toBe('ready');
      if (state?.status === 'ready') expect(state.baseSha).toBe('parent');
    });

    it('uses the history-populated commit cache instead of getCommit', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('child', ['parent'])]);
      await store.loadHistory('README.md');

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      expect(provider.getCommitCalls).toEqual([]);
      expect(store.selectedDiff()?.status).toBe('ready');
    });

    it('caches the diff per commit and path', async () => {
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));

      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');
      await store.loadDiff('README.md', 'child');

      expect(provider.getCommitCalls).toEqual(['child']);
      expect(provider.fileAtRefCalls.filter((c) => c.ref === 'parent')).toHaveLength(1);
    });

    it('surfaces commit resolution failures and recovers on retry', async () => {
      provider.commitResult = () => Promise.reject(new RepoProviderError('boom', 'network'));
      await store.openFile('README.md', 'child');
      await store.loadDiff('README.md', 'child');
      expect(store.selectedDiff()).toMatchObject({ status: 'error', message: 'boom' });

      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      await store.loadDiff('README.md', 'child');
      expect(store.selectedDiff()?.status).toBe('ready');
    });
  });

  describe('blame (loadBlame)', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    function text(path: string, sha: string, content: string): Promise<RepoFile> {
      return Promise.resolve({ kind: 'text', path, sha, size: content.length, text: content });
    }

    function ownerShas(): (string | null)[] {
      const blame = store.selectedBlame();
      return (blame?.lines ?? []).map((o) =>
        o && o !== 'older' ? o.commit.sha : (o as string | null),
      );
    }

    function ownerLines(): (number | null)[] {
      const blame = store.selectedBlame();
      return (blame?.lines ?? []).map((o) => (o && o !== 'older' ? o.line : null));
    }

    it('attributes every line to the commit that introduced it', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'A\nB2\nC3\n');
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c2' ? 'A\nB2\n' : 'A\n');

      await store.openFile('README.md');
      await store.loadBlame('README.md');

      const blame = store.selectedBlame();
      expect(blame?.status).toBe('ready');
      expect(blame?.truncated).toBe(false);
      expect(ownerShas()).toEqual(['c1', 'c2', 'c3']);
      // Each line's position as of its introducing commit.
      expect(ownerLines()).toEqual([1, 2, 3]);
      // Only the two older versions needed fetching; the tip was cached.
      expect(provider.fileAtRefCalls).toEqual([
        { path: 'README.md', ref: 'c2' },
        { path: 'README.md', ref: 'c1' },
      ]);
    });

    it('blames a historical version from its anchor in the history', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c2' ? 'A\nB2\n' : 'A\n');

      await store.openFile('README.md', 'c2');
      await store.loadBlame('README.md', 'c2');

      expect(store.selectedBlame()?.status).toBe('ready');
      expect(ownerShas()).toEqual(['c1', 'c2']);
    });

    it('keeps a moved line attributed to the commit that introduced it', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1'));
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'A\nC\nB\n');
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c2' ? 'A\nC\nB\n' : 'A\nB\nC\n');

      await store.openFile('README.md');
      await store.loadBlame('README.md');

      expect(store.selectedBlame()?.status).toBe('ready');
      expect(ownerShas()).toEqual(['c1', 'c1', 'c1']);
      expect(ownerLines()).toEqual([1, 3, 2]);
    });

    it('marks lines beyond the loaded pages as older and extends later', async () => {
      onHost(provider);
      // A full page of 30 commits ⇒ hasMore. Version at c_i = lines L_i…L_29.
      const all = inLine(...Array.from({ length: 31 }, (_, i) => `c${i}`));
      const textFor = (i: number): string =>
        Array.from({ length: 30 - i }, (_, k) => `L${i + k}`).join('\n') + '\n';
      provider.listCommitsResult = ({ page = 1 }) =>
        Promise.resolve(all.slice((page - 1) * 30, page * 30));
      provider.fileResult = (entry) => text(entry.path, entry.sha, textFor(0));
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c30' ? textFor(29) : textFor(Number(ref.slice(1))));

      await store.openFile('README.md');
      await store.loadBlame('README.md');

      let blame = store.selectedBlame();
      expect(blame?.status).toBe('ready');
      expect(blame?.truncated).toBe(true);
      expect(ownerShas()[0]).toBe('c0');
      expect(ownerShas()[28]).toBe('c28');
      expect(ownerShas()[29]).toBe('older');

      // The next page completes the history; blame extends incrementally.
      store.blameFurther('README.md', null);
      await store.loadBlame('README.md');

      blame = store.selectedBlame();
      expect(blame?.truncated).toBe(false);
      expect(ownerShas()[29]).toBe('c30');
      // Re-running reused every cached version: only c30 was newly fetched.
      expect(provider.fileAtRefCalls).toHaveLength(30);
    });

    describe('goes back one page of versions, whatever a link has loaded', () => {
      const asked = (): string[] => provider.fileAtRefCalls.map(({ ref }) => ref);
      const versions = (from: number, to: number): string[] =>
        Array.from({ length: to - from + 1 }, (_, i) => `c${from + i}`);
      const further = (at: string | null = null): void => store.blameFurther('README.md', at);
      /** A link to a commit just before c100 has listed 120 of them. */
      const afterLink = async (at: string | null = null, link = 'x100'): Promise<void> => {
        await follow(link);
        provider.fileAtRefCalls.length = 0;
        await store.openFile('README.md', at);
      };

      beforeEach(() => {
        serveLongPast(provider);
        // A single line, as old as the file.
        provider.fileResult = (entry) => text(entry.path, entry.sha, 'same\n');
        provider.fileAtRefResult = (path, ref) => text(path, ref, 'same\n');
      });

      it.each([
        ['the current version', null, versions(1, 29), versions(30, 59)],
        ['an older one', 'c20', versions(20, 49), versions(50, 79)],
      ])('from %s, and one more when asked', async (_, at, first, next) => {
        await afterLink(at);
        await store.loadBlame('README.md', at);
        await store.loadBlame('README.md', at); // no further by itself
        expect(asked()).toEqual(first);
        expect(store.selectedBlame()).toMatchObject({ status: 'ready', truncated: true });
        const requests = provider.listCommitsCalls.length;

        further(at);
        await store.loadBlame('README.md', at);
        expect(asked()).toEqual([...first, ...next]);
        expect(provider.listCommitsCalls).toHaveLength(requests); // those commits were there
      });

      it('a whole one also where the version is the last of its page', async () => {
        await store.openFile('README.md', 'c29');
        await store.loadBlame('README.md', 'c29');
        expect(asked()).toEqual(versions(29, 58));

        further('c29');
        await store.loadBlame('README.md', 'c29');
        expect(asked()).toEqual(versions(29, 88));
      });

      it.each([
        ['one after the other', () => [further(), further()]],
        [
          'while it is on its way',
          async () => {
            further();
            const version = deferred<void>();
            provider.fileAtRefResult = async (path, ref) => {
              await version.promise;
              return text(path, ref, 'same\n');
            };
            const blame = store.loadBlame('README.md');
            await vi.waitFor(() => expect(asked()).toHaveLength(30));
            further();
            version.resolve();
            await blame;
          },
        ],
      ])('only one more after two clicks, %s', async (_, twice) => {
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        await twice();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 59));
      });

      it('no further from other versions when every line of this one has its commit', async () => {
        provider.fileResult = (entry) => text(entry.path, entry.sha, 'new\n');
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(ownerShas()).toEqual(['c0']);
        further();
        await store.loadBlame('README.md', 'c1');
        expect(asked()).toEqual(versions(1, 30));
      });

      it.each(['c171', 'x171'])('from one far back, without looking for it: %s', async (at) => {
        await store.openFile('README.md', at);
        await store.loadBlame('README.md', at);
        expect(asked()).toEqual([at, ...versions(172, 199)]);
        expect(ownerShas()).toEqual(['c199']);
        const requests = provider.listCommitsCalls.map(({ ref, page = 1 }) => [ref, page]);
        expect(requests).toEqual([
          ['main', 1],
          [at, 1],
        ]);

        // The way to that version does not count for others.
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(asked().slice(29)).toEqual(versions(1, 29));
      });

      it.each([
        ['the current version', null],
        ['one far back', 'c100'],
      ])('with a page on its way when the reader turns away: from %s', async (_, at) => {
        await store.openFile('README.md', at);
        await store.loadBlame('README.md', at);
        provider.fileAtRefCalls.length = 0;
        const answer = provider.listCommitsResult;
        let waits = true;
        provider.listCommitsResult = (options) => {
          waits = false; // the reader leaves before the answer
          return answer(options);
        };
        const { length } = provider.listCommitsCalls;
        further(at);
        await store.loadBlame('README.md', at, () => waits);
        expect(provider.listCommitsCalls).toHaveLength(length + 1);

        await store.loadBlame('README.md', at); // back again
        expect(asked()).toEqual(at ? versions(130, 159) : versions(30, 59));
      });

      it('to the beginning in the end, without another page when all are there', async () => {
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = async (options) =>
          (await answer(options)).filter(({ sha }) => Number(sha.slice(1)) < 40);
        await afterLink(null, 'x35');
        await store.loadBlame('README.md');
        expect(ownerShas()).toEqual(['older']);
        const requests = provider.listCommitsCalls.length;

        const version = deferred<void>();
        provider.fileAtRefResult = async (path, ref) => {
          await version.promise;
          return text(path, ref, 'same\n');
        };
        further();
        const again = store.loadBlame('README.md');
        await vi.waitFor(() => expect(asked()).toEqual(versions(1, 30)));
        // The mark stays meanwhile, and the view can tell that there is more to come.
        expect(store.selectedBlame()).toMatchObject({ status: 'computing', truncated: true });
        expect(ownerShas()).toEqual(['older']);
        version.resolve();
        await again;
        expect(ownerShas()).toEqual(['c39']);
        expect(store.selectedBlame()?.truncated).toBe(false);
        expect(provider.listCommitsCalls).toHaveLength(requests);
      });

      it('no further than asked after a page was refused', async () => {
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = () =>
          Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
        further();
        await store.loadBlame('README.md');
        expect(store.selectedBlame()).toMatchObject({ status: 'error', message: 'limit reached' });
        expect(asked()).toEqual(versions(1, 29));

        provider.listCommitsResult = answer;
        further(); // in vain: it is to be tried again
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 59));
      });

      it.each([
        ['Load older commits', false, 29, () => store.loadMoreHistory()],
        ['Load older commits', true, 59, () => store.loadMoreHistory(true)],
        ['Load all', false, 29, () => store.loadAllHistory()],
        ['Load all', true, 199, () => store.loadAllHistory(true)],
      ])('further after "%s" only if it is on screen: %s', async (_, _blamed, last, load) => {
        await afterLink();
        await load();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, last));

        await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
        await afterLink();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 29)); // asked for another file
      });

      it('further with each "Load older commits", also while it is still on its way', async () => {
        const version = deferred<void>();
        provider.fileAtRefResult = async (path, ref) => {
          await version.promise;
          return text(path, ref, 'same\n');
        };
        await store.openFile('README.md');
        await store.loadHistory('README.md');
        const blame = store.loadBlame('README.md');
        await store.loadMoreHistory(true);
        await store.loadMoreHistory(true);
        version.resolve();
        await blame;
        expect(asked()).toEqual(versions(1, 89));
      });

      it('one page further when "Load older commits" has to be tried again', async () => {
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = () =>
          Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
        await store.loadMoreHistory(true);
        await store.loadMoreHistory(true);
        provider.listCommitsResult = answer;
        await store.loadMoreHistory(true);
        await afterLink();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(30, 59));
      });

      it('all the way after "Load all", also with a click on its heels', async () => {
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        await store.loadAllHistory(true);
        further();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 199));
      });

      it('no further in the next repository, when that is loaded meanwhile', async () => {
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        const answer = provider.listCommitsResult;
        const page = deferred<CommitInfo[]>();
        provider.listCommitsResult = () => page.promise;
        further();
        const run = store.loadBlame('README.md');
        await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
        page.resolve([]);
        await run;

        provider.listCommitsResult = answer;
        await afterLink();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 29));
      });

      it.each([
        ['a single line of commits', []],
        ['parallel branches', ['c5']],
      ])(
        'no further once nobody needs it, and from there for the next one: %s',
        async (_, more) => {
          const answer = provider.listCommitsResult;
          provider.listCommitsResult = async (options) =>
            (await answer(options)).map(({ sha }) =>
              commit(sha, [`c${Number(sha.slice(1)) + 1}`, ...(sha === 'c0' ? more : [])]),
            );
          await store.openFile('README.md');
          let needed = true;
          provider.fileAtRefResult = (path, ref) => {
            if (ref === 'c7') needed = false;
            return text(path, ref, 'same\n');
          };
          await store.loadBlame('README.md', null, () => needed);
          expect(new Set(asked())).toEqual(new Set(versions(1, 7)));

          await store.loadBlame('README.md');
          expect(new Set(asked()).size).toBe(asked().length);
          expect(asked().length).toBeGreaterThanOrEqual(29);
          expect(store.selectedBlame()?.status).toBe('ready');
          expect(ownerShas()).toEqual(['older']);
        },
      );

      it('on as long as one of those who wait for it needs it', async () => {
        await store.openFile('README.md');
        let needed = true;
        const first = store.loadBlame('README.md', null, () => needed);
        const second = store.loadBlame('README.md');
        needed = false;
        await Promise.all([first, second]);
        expect(asked()).toEqual(versions(1, 29));
      });

      it('on for whoever comes before it has noticed that nobody needs it', async () => {
        await store.openFile('README.md');
        const version = deferred<void>();
        provider.fileAtRefResult = async (path, ref) => {
          await version.promise;
          return text(path, ref, 'same\n');
        };
        let needed = true;
        const first = store.loadBlame('README.md', null, () => needed);
        await vi.waitFor(() => expect(asked()).toEqual(['c1']));
        needed = false;
        const second = store.loadBlame('README.md');
        needed = true;
        version.resolve();
        await Promise.all([first, second]);
        expect(asked()).toEqual(versions(1, 29));
        expect(store.selectedBlame()?.status).toBe('ready');
      });

      it('anew for whoever comes when it has just ended, and for all after that one', async () => {
        await store.openFile('README.md');
        let gone = false;
        const next: Promise<void>[] = [];
        await store.loadBlame('README.md', null, () => {
          if (gone || asked().length < 3) return true;
          gone = true; // and back again at once
          queueMicrotask(() => next.push(store.loadBlame('README.md')));
          return false;
        });
        expect(store.loadBlame('README.md')).toBe(next[0]);
        await next[0];
        expect(asked()).toEqual(versions(1, 29));
        expect(store.selectedBlame()?.status).toBe('ready');
      });

      it('no further when there is more to go by, but nobody needs it', async () => {
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        further();
        await store.loadBlame('README.md', null, () => false);
        expect(asked()).toEqual(versions(1, 29));
      });

      it.each([
        ['a single line of commits', () => false],
        ['parallel branches', (i: number) => i % 4 === 0],
      ])('and asks for nothing from when nobody needs it: %s', async (_, isMerge) => {
        let needed = true;
        let requests = 0;
        let late = 0;
        let atRequest: (n: number) => void = () => {};
        const count = (): void => {
          if (!needed) late++;
          atRequest(++requests);
        };
        const answer = provider.listCommitsResult;
        provider.listCommitsResult = async (options) => {
          count();
          return (await answer(options)).map(({ sha }) => {
            const i = Number(sha.slice(1));
            return commit(sha, [`x${i + 1}`, ...(isMerge(i) ? [`x${i + 3}`] : [])]);
          });
        };
        provider.fileAtRefResult = (path, ref) => {
          count();
          return text(path, ref, 'same\n');
        };
        const walk = async (): Promise<number> => {
          await store.loadRepo(slug, undefined, { force: true });
          needed = true;
          requests = 0;
          await store.loadBlame('README.md', 'x70', () => needed);
          return requests;
        };

        const all = await walk();
        expect(all).toBeGreaterThan(20);
        const leave = (): boolean => (needed = false);
        for (let last = 1; last < all; last++) {
          atRequest = (n) => n === last && leave();
          expect(await walk()).toBe(last);
          atRequest = (n) => n === last && setTimeout(leave); // in a pause for the page
          await walk();
          while (needed) await new Promise((resolve) => setTimeout(resolve));
        }
        expect(late).toBe(0);
      });

      it('all the way in a local folder, where that is free', async () => {
        provider.primeHistories = () => Promise.resolve();
        await afterLink();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 199));
      });

      it('also along parallel branches', async () => {
        const answer = provider.listCommitsResult;
        const parents = (sha: string): string[] =>
          sha === 'c0' ? ['c1', 'c50'] : [`c${Number(sha.slice(1)) + 1}`];
        provider.listCommitsResult = async (options) =>
          (await answer(options)).map(({ sha }) => commit(sha, parents(sha)));
        provider.fileAtRefResult = (path, ref) => text(path, ref, 'same\ngone\n');
        await afterLink();
        await store.loadBlame('README.md');
        expect(asked()).toEqual(versions(1, 29)); // c1 has all lines, so c50 is not read
        expect(ownerShas()).toEqual(['older']);
      });
    });

    it.each<[string, 'host' | 'local', number, boolean]>([
      ['keeps the older versions of a host', 'host', 2, true],
      ['keeps the older versions of a local folder', 'local', 2, true],
      ['keeps only the latest of them if they would fill the memory', 'local', 100_000_000, false],
    ])('%s', async (_, as, size, isKept) => {
      new FakePast([
        [commit('c2', ['c1']), 'A\nB2\n'],
        [commit('c1', ['c0']), 'A\nB1\n'],
        [commit('c0'), 'A\n'],
      ]).serve(provider, 'c2', as);
      const { fileAtRefResult } = provider;
      provider.fileAtRefResult = async (path, ref) => ({
        ...(await fileAtRefResult(path, ref)),
        size,
      });
      await store.loadRepo({ ...slug, provider: provider.id }, undefined, { force: true });
      await store.openFile('README.md');
      await store.loadBlame('README.md');
      expect(ownerShas()).toEqual(['c0', 'c2']);

      provider.fileAtRefCalls.length = 0;
      await store.startLineTrace('README.md', 'c2', { start: 2, end: 2 });
      expect(store.lineTrace()?.hits.map(({ commit }) => commit.sha)).toEqual(['c2', 'c1']);
      expect(provider.fileAtRefCalls.some(({ ref }) => ref === 'c1')).toBe(!isKept);
    });

    it('keeps the versions of a local folder until another repository is opened', async () => {
      swollen.serve(provider, 'c5', 'local');
      tooLarge(provider, 'c3'); // as it is not read, it takes no memory
      const { fileAtRefResult } = provider;
      provider.fileAtRefResult = async (path, ref) => {
        const file = await fileAtRefResult(path, ref);
        return file.kind === 'too-large' ? { ...file, size: 200_000_000 } : file;
      };
      const isRead = async (repo: string): Promise<boolean> => {
        await store.loadRepo({ ...slug, repo, provider: provider.id });
        provider.fileAtRefCalls.length = 0;
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        return provider.fileAtRefCalls.some(({ ref }) => ref === 'c4');
      };
      expect(await isRead('rocket')).toBe(true);
      await store.loadRepo({ ...slug, provider: provider.id }, undefined, { force: true });
      expect(await isRead('rocket')).toBe(false);
      expect(await isRead('engine')).toBe(true);

      // Nor does it keep one that arrives after that.
      const { fileAtRefResult: read } = provider;
      let arrive = (): void => {};
      provider.fileAtRefResult = async (path, ref) => {
        if (ref === 'c4') await new Promise<void>((resolve) => (arrive = resolve));
        return read(path, ref);
      };
      const first = isRead('rocket');
      await vi.waitFor(() => expect(provider.fileAtRefCalls.at(-1)?.ref).toBe('c4'));
      await store.loadRepo({ ...slug, repo: 'engine', provider: provider.id });
      arrive();
      await first;
      provider.fileAtRefResult = read;
      expect(await isRead('engine')).toBe(true);
    });

    it('is unavailable for binary files', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.fileResult = (entry) =>
        Promise.resolve({ kind: 'binary', path: entry.path, sha: entry.sha, size: 4 });

      await store.openFile('README.md');
      await store.loadBlame('README.md');

      expect(store.selectedBlame()).toMatchObject({ status: 'unavailable' });
    });

    it('is unavailable at a commit that has not got the file', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1'));
      const gone = new RepoProviderError('"README.md" does not exist at c2.', 'not-found');
      provider.fileAtRefResult = () => Promise.reject(gone);
      await store.openFile('README.md', 'c2');
      await store.loadBlame('README.md', 'c2');
      // No failure: that is how it is at this commit.
      expect(store.selectedBlame()).toMatchObject({ status: 'unavailable', message: gone.message });
    });

    it('is unavailable for a file that the branch has deleted, or never had', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1'));
      for (const path of ['deleted.md', 'src']) {
        await store.loadBlame(path);
        expect(store.blameFor(path, null)).toMatchObject({ status: 'unavailable' });
      }

      provider.listCommitsResult = () => Promise.resolve([]);
      await store.loadBlame('elsewhere.md', 'side');
      const message = 'No commit history found for this file.';
      expect(store.blameFor('elsewhere.md', 'side')).toMatchObject({
        status: 'unavailable',
        message,
      });
    });

    it('blames a version from another branch by its own past', async () => {
      provider.listCommitsResult = ({ ref }) =>
        Promise.resolve(
          ref === 'main' ? inLine('c2', 'c1') : inLine('s1', 'b0').slice(ref === 'b0' ? 1 : 0),
        );
      provider.fileAtRefResult = (path, ref) => text(path, ref, ref === 'b0' ? 'A\n' : 'A\nS\n');

      await store.openFile('README.md', 'side');
      await store.loadBlame('README.md', 'side');

      expect(store.selectedBlame()?.status).toBe('ready');
      expect(ownerShas()).toEqual(['b0', 's1']);
    });

    it('attributes a deleted-then-re-added file to the re-add, not a not-found error', async () => {
      // README.md was deleted at c2 and re-added at c3, so its history lists all
      // three commits — but the file is absent from c2's tree.
      onHost(provider);
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'A\nB\n');
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'c2') {
          return Promise.reject(
            new RepoProviderError(
              `"${path}" does not exist at c2 — deleted by this commit.`,
              'not-found',
            ),
          );
        }
        return text(path, `blob-${ref}`, 'A\nB\n');
      };

      await store.openFile('README.md');
      await store.loadBlame('README.md');

      const blame = store.selectedBlame();
      // The gap at c2 is not surfaced as an error: every line is attributed to
      // the re-add (c3), exactly as if c3 had created the file.
      expect(blame?.status).toBe('ready');
      expect(blame?.truncated).toBe(false);
      expect(ownerShas()).toEqual(['c3', 'c3']);
      // The walk stopped at the gap and never fetched the older c1.
      expect(provider.fileAtRefCalls).toEqual([{ path: 'README.md', ref: 'c2' }]);
      // It only made sure that the repository itself can still be seen.
      expect(provider.metadataCalls).toBe(2);

      // Nobody else asks for the gap again.
      await store.openFile('README.md', 'c3');
      await store.loadBlame('README.md', 'c3');
      await store.startLineTrace('README.md', 'c3', { start: 1, end: 1 });
      expect(ownerShas()).toEqual(['c3', 'c3']);
      expect(store.lineTrace()?.origin?.sha).toBe('c3');
      expect(provider.fileAtRefCalls.map(({ ref }) => ref)).toEqual(['c2', 'c3']);
    });

    it('asks only once for a version that is not there', async () => {
      new FakePast([
        [commit('m', ['b2', 's2']), 'A\nB\nC\n'],
        [commit('s2', ['b0']), 'A\nC\n'],
        [commit('b2', ['b0']), 'A\nB\n'],
        [commit('b0'), 'A\n'],
      ]).serve(provider, 'm');
      const { listCommitsResult, fileAtRefResult } = provider;
      // b0 has added the file to a repository that was there before.
      provider.listCommitsResult = async (options) =>
        (await listCommitsResult(options)).map((c) => (c.sha === 'b0' ? commit('b0', ['old']) : c));
      const gone = new RepoProviderError('"README.md" does not exist at old.', 'not-found');
      provider.fileAtRefResult = (path, ref) =>
        ref === 'old' ? Promise.reject(gone) : fileAtRefResult(path, ref);

      for (const at of [null, 's2', 'b0']) {
        await store.openFile('README.md', at);
        await store.loadBlame('README.md', at);
        expect(store.selectedBlame()).toMatchObject({ status: 'ready', truncated: false });
      }
      await store.loadDiff('README.md', 'b0');
      const asked = (): number => provider.fileAtRefCalls.filter(({ ref }) => ref === 'old').length;
      expect(asked()).toBe(1);

      await store.openFile('README.md', 'old'); // the reader may insist
      expect(asked()).toBe(2);
    });

    it('fails when the host hides the repository instead of taking that for the beginning', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'A\nB\n');
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'c2') return text(path, 'blob-c2', 'A\nB\n');
        provider.metadataResult = missing;
        return missing();
      };
      const missing = (): Promise<never> =>
        Promise.reject(new RepoProviderError('Repository not found.', 'not-found'));

      await store.openFile('README.md');
      await store.loadBlame('README.md');

      expect(store.selectedBlame()).toMatchObject({ status: 'error', lines: [] });
    });

    it.each(['unauthorized', 'network', 'rate-limited', 'disconnected', 'unknown'] as const)(
      'fails when a version cannot be read (%s) instead of crediting its lines to a newer commit',
      async (kind) => {
        provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
        provider.fileResult = (entry) => text(entry.path, entry.sha, 'A\nB\n');
        provider.fileAtRefResult = (path, ref) =>
          ref === 'c1'
            ? Promise.reject(new RepoProviderError('refused', kind))
            : text(path, `blob-${ref}`, 'A\nB\n');

        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(store.selectedBlame()).toMatchObject({
          status: 'error',
          message: 'refused',
          lines: [],
        });
      },
    );

    it('names no commit for lines from before a version that is too large to be read', async () => {
      swollen.serve(provider, 'c5');
      tooLarge(provider, 'c3');
      await store.openFile('README.md');
      await store.loadBlame('README.md');

      expect(ownerShas()).toEqual([null, null, null, null, 'c5']);
      expect(store.selectedBlame()).toMatchObject({
        status: 'ready',
        truncated: false,
        message: expect.stringContaining('too large'),
      });
    });

    it('takes the marks back when it comes to such a version later', async () => {
      serveLongPast(provider);
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'same\n');
      provider.fileAtRefResult = (path, ref) => text(path, ref, 'same\n');
      tooLarge(provider, 'c40');
      await store.openFile('README.md');
      await store.loadBlame('README.md');
      expect(ownerShas()).toEqual(['older']);

      store.blameFurther('README.md', null);
      await store.loadBlame('README.md');
      expect(ownerShas()).toEqual([null]);
      expect(store.selectedBlame()?.truncated).toBe(false);
    });

    describe('with parallel branches', () => {
      const past = new FakePast(merged);

      it('credits each line to its own branch, not to the merge or the other branch', async () => {
        past.serve(provider, 'm2');
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        const blame = store.selectedBlame();
        expect(blame?.status).toBe('ready');
        expect(blame?.truncated).toBe(false);
        // A, P1, B, P2, C — pairing m2 with b2 would have credited P1 to m2.
        expect(ownerShas()).toEqual(['b0', 'b1', 'b0', 'b2', 'b0']);
        expect(ownerLines()).toEqual([1, 2, 2, 3, 3]);
      });

      it('names no commit for lines that only a version too large to be read can have', async () => {
        past.serve(provider, 'm2');
        tooLarge(provider, 'b2');
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(ownerShas()).toEqual(['b0', 'b1', 'b0', null, 'b0']);
        expect(store.selectedBlame()).toMatchObject({
          status: 'ready',
          truncated: false,
          message: expect.stringContaining('too large'),
        });
      });

      it('does not mind a version too large to be read when others have all the lines', async () => {
        new FakePast([
          [commit('m2', ['b2', 'b1']), 'P1\nB\n'],
          [commit('b2', ['b0']), 'A\nB\nP2\n'],
          [commit('b1', ['b0']), 'A\nP1\nB\n'],
          [commit('b0'), 'A\nB\n'],
        ]).serve(provider, 'm2');
        tooLarge(provider, 'b2');
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(ownerShas()).toEqual(['b1', 'b0']);
        expect(store.selectedBlame()?.message).toBeUndefined();
      });

      it('follows branches that no page has listed yet', async () => {
        const pageOne = [
          commit('m2', ['m1', 'b2']),
          ...Array.from({ length: 29 }, (_, i) => commit(`x${i}`, ['b0'])),
        ];
        past.serve(provider, 'm2');
        provider.listCommitsResult = ({ ref }) =>
          Promise.resolve(ref === 'main' ? pageOne : past.simplified(ref!));

        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(store.selectedBlame()).toMatchObject({ status: 'ready', truncated: false });
        expect(ownerShas()).toEqual(['b0', 'b1', 'b0', 'b2', 'b0']);
        expect(provider.listCommitsCalls.map(({ ref }) => ref)).toEqual(['main', 'm1', 'b2']);
      });

      it('keeps to the branch a version comes from when both made the same change', async () => {
        twins.serve(provider, 'm');
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        // The next commit in the listing with u1's content is s1, but u1 has it from b1.
        expect(ownerShas()).toEqual(['b1', 'b0', 'b2', 'b0', 's2']);
      });

      it('reads nothing again when it finds a merge further back', async () => {
        longSinceMerged.serve(provider, 'c0');
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        const read = provider.fileAtRefCalls.length;
        const asked = provider.listCommitsCalls.length;
        expect(read).toBe(29);

        store.blameFurther('README.md', null);
        await store.loadBlame('README.md');
        const lines = Array.from({ length: 40 }, (_, i) => `c${i}`);
        expect(ownerShas()).toEqual([...lines, 'b0', 'b1', 'b0', 'b2', 'b0']);
        const since = provider.fileAtRefCalls.slice(read).map(({ ref }) => ref);
        expect(since).toEqual([...lines.slice(30), 'm2', 'm1', 'b2', 'b0']);
        const lookUps = provider.listCommitsCalls.slice(asked).map(({ ref }) => ref);
        expect(lookUps).toEqual(['main', 'm1']); // the next page, and who made what m1 has
      });

      it('begins a local blame at the commit that made the current version', async () => {
        // The merge has the file from both sides alike; git asks the first.
        new FakePast([
          [commit('m', ['b1', 's1']), 'P\nA\n'],
          [commit('s1', ['b0']), 'P\nA\n'],
          [commit('b1', ['b0']), 'P\nA\n'],
          [commit('b0'), 'A\n'],
        ]).serve(provider, 'm', 'local');
        await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(store.history().map((entry) => entry.sha)).toEqual(['s1', 'b1', 'b0']);
        expect(ownerShas()).toEqual(['b1', 'b0']);
      });

      it('blames a version whose commit left the file alone', async () => {
        twins.serve(provider, 'm');
        await store.openFile('README.md', 'u1');
        await store.loadBlame('README.md', 'u1');

        expect(ownerShas()).toEqual(['b1', 'b0', 'b0']);
      });

      it('returns to a commit that a wrong clock listed before one of its children', async () => {
        // b1 kept one of the lines from b0, s1 the other.
        new FakePast([
          [commit('m', ['b1', 's1']), 'P\nA\nB\nQ\n'],
          [commit('b1', ['b0']), 'P\nA\n'],
          [commit('b0'), 'A\nB\n'],
          [commit('s1', ['b0']), 'B\nQ\n'],
        ]).serve(provider, 'm');
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(ownerShas()).toEqual(['b1', 'b0', 'b0', 's1']);
      });

      it.each([
        ['on a host', false],
        ['in a local folder', true],
      ])('finds who made a version, however wrong the clock was, %s', async (_, local) => {
        clockAhead.serve(provider, 'm', local ? 'local' : 'host');
        if (local) await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(ownerShas()).toEqual(['s1', 'b0', 'b0', 'c1']);
      });

      it('comes to an end when a host names a newer commit for an older version', async () => {
        twins.serve(provider, 'm');
        provider.listCommitsResult = () => Promise.resolve(twins.simplified('m'));
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        // Whoever made u1's version stays unknown, and so do the lines from there.
        expect(store.selectedBlame()).toMatchObject({
          status: 'ready',
          truncated: false,
          message: expect.stringContaining('does not say which commit'),
        });
        expect(ownerShas()).toEqual([null, null, 'b2', null, 's2']);
      });

      it('reports a lookup that failed, and asks again on the next try', async () => {
        twins.serve(provider, 'm');
        const serve = provider.listCommitsResult;
        provider.listCommitsResult = (options) =>
          options.ref === 'b2'
            ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
            : serve(options);
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(store.selectedBlame()).toMatchObject({ status: 'error', message: 'limit reached' });
        expect(ownerShas()).toEqual([null, null, null, null, 's2']); // s2 is newer than b2

        provider.listCommitsResult = serve;
        await store.loadBlame('README.md');
        expect(ownerShas()).toEqual(['b1', 'b0', 'b2', 'b0', 's2']);
      });
    });

    describe('past a rename', () => {
      // r has given notes.md the name README.md, and changed a line.
      const [c2, r, c1, c0] = inLine('c2', 'r', 'c1', 'c0');
      const renamed = new FakePast([
        [c2, { 'README.md': 'A\nB\nC2\nD\n' }],
        [r, { 'README.md': 'A\nB\nC\nD\n' }],
        [c1, { 'notes.md': 'A\nB\nc\nD\n' }],
        [c0, { 'notes.md': 'A\nB\n' }],
      ]);
      const owners = (): string[] =>
        store
          .selectedBlame()!
          .lines.map((o) => (o && o !== 'older' ? `${o.commit.sha} ${o.path}:${o.line}` : `${o}`));

      it.each(['host', 'azure', 'gitlab', 'local'] as const)(
        'goes on with the old name: %s',
        async (as) => {
          renamed.serve(provider, 'c2', as);
          if (as === 'local') {
            await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
          }
          await store.openFile('README.md');
          await store.loadBlame('README.md');

          expect(store.selectedBlame()).toMatchObject({ status: 'ready', truncated: false });
          expect(owners()).toEqual([
            'c0 notes.md:1',
            'c0 notes.md:2',
            'c2 README.md:3',
            'c1 notes.md:4',
          ]);
        },
      );

      it.each(['host', 'azure', 'gitlab', 'local'] as const)(
        'knows the old name itself: %s',
        async (as) => {
          renamed.serve(provider, 'c2', as);
          if (as === 'local') {
            await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
          }
          await store.openFile('notes.md', 'c1');
          await store.loadBlame('notes.md', 'c1');

          expect(store.selectedBlame()?.status).toBe('ready');
          const added = ['c1 notes.md:3', 'c1 notes.md:4'];
          expect(owners()).toEqual(['c0 notes.md:1', 'c0 notes.md:2', ...added]);
          expect((await store.olderCommit('notes.md', 'c1'))?.sha).toBe('c0');
        },
      );

      it('tells what the file was called before the commit that has changed a line', async () => {
        renamed.serve(provider, 'c2');
        await store.openFile('README.md', 'r');
        await store.loadBlame('README.md', 'r');
        const names = store.selectedBlame()!.lines.map((o) => o && o !== 'older' && o.previousPath);
        expect(names).toEqual([undefined, undefined, 'notes.md', undefined]);
      });

      it('tells no name before when only another parent than the first has it', async () => {
        const merged = new FakePast([
          [commit('m', ['a1', 'b1']), { 'README.md': 'A\nB\nC!\n' }],
          [commit('a1'), { 'README.md': 'x\n' }],
          [commit('b1'), { 'notes.md': 'A\nB\nC\n' }],
        ]);
        merged.serve(provider, 'm', 'local');
        await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(owners()).toEqual(['b1 notes.md:1', 'b1 notes.md:2', 'm README.md:3']);
        expect(store.selectedBlame()!.lines[2]).not.toHaveProperty('previousPath', 'notes.md');
      });

      it('takes three more requests on a host, one of them for what r has changed', async () => {
        renamed.serve(provider, 'c2');
        await store.openFile('README.md');
        await store.loadBlame('README.md');

        expect(provider.commitFilesCalls).toEqual(['r']);
        expect(provider.fileAtRefCalls).toEqual([
          { path: 'README.md', ref: 'r' },
          { path: 'notes.md', ref: 'c1' },
          { path: 'notes.md', ref: 'c0' },
        ]);
        expect(provider.listCommitsCalls.map(({ path, ref }) => [path, ref])).toEqual([
          ['README.md', 'main'],
          ['notes.md', 'c1'],
        ]);
      });

      it('credits what it has found, and says why, when the old name is not to be had', async () => {
        renamed.serve(provider, 'c2');
        const answer = provider.commitFilesResult;
        provider.commitFilesResult = () =>
          Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(store.selectedBlame()).toMatchObject({ status: 'error', message: 'limit reached' });
        expect(owners()).toEqual(['null', 'null', 'c2 README.md:3', 'null']);

        provider.commitFilesResult = answer;
        await store.loadBlame('README.md');
        expect(store.selectedBlame()?.status).toBe('ready');
        expect(owners()[0]).toBe('c0 notes.md:1');
      });

      it('credits nobody when the host leaves the old name out of all its lists', async () => {
        renamed.serve(provider, 'c2');
        provider.commitFilesResult = () => Promise.resolve([]);
        provider.treeResult = () => Promise.resolve({ entries: [], truncated: true });
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(store.selectedBlame()?.message).toContain('so many files');
        expect(owners()).toEqual(['null', 'null', 'c2 README.md:3', 'null']);
      });

      it('asks once more for all files of a commit when that has failed', async () => {
        renamed.serve(provider, 'c2');
        provider.commitFilesResult = () => Promise.resolve([]);
        const { treeResult } = provider;
        provider.treeResult = () =>
          Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(store.selectedBlame()).toMatchObject({ status: 'error', message: 'limit reached' });

        provider.treeResult = treeResult;
        await store.loadBlame('README.md');
        expect(owners()[0]).toBe('c0 notes.md:1');
      });

      it('has no older version for a reason when the listing from there fails', async () => {
        renamed.serve(provider, 'c2', 'azure'); // who made a version is said along with it
        const gone = new RepoProviderError('no such file', 'not-found');
        const limit = new RepoProviderError('limit reached', 'rate-limited');
        provider.listCommitsResult = ({ ref }) => Promise.reject(ref === 'c1' ? limit : gone);
        await expect(store.olderCommit('notes.md', 'c1')).rejects.toThrow('limit reached');
      });

      it('leaves all lines to the parent that has the same content, whatever others have', async () => {
        // Both branches added B and had a name of their own, but only b2 had what m has.
        new FakePast([
          [commit('m', ['b1', 'b2']), { 'README.md': 'A\nB\nC\n' }],
          [commit('b1', ['b0']), { 'guide.md': 'A\nB\n' }],
          [commit('b2', ['b0']), { 'notes.md': 'A\nB\nC\n' }],
          [commit('b0'), { 'guide.md': 'A\n', 'notes.md': 'A\n' }],
        ]).serve(provider, 'm');
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(owners()).toEqual(['b0 notes.md:1', 'b2 notes.md:2', 'b2 notes.md:3']);
      });

      it('reads no more versions than of a file that kept its name', async () => {
        const all = inLine(...Array.from({ length: 80 }, (_, i) => `c${i}`));
        const file = (i: number): string => (i < 10 ? 'README.md' : 'notes.md');
        const past = all.map((c, i) => [c, { [file(i)]: 'same\n' + 'x\n'.repeat(i % 2) }] as const);
        new FakePast(past).serve(provider, 'c0');
        await store.openFile('README.md');
        await store.loadBlame('README.md');
        expect(provider.fileAtRefCalls).toHaveLength(29);
        expect(owners()).toEqual(['older']);

        for (const versions of [59, 79]) {
          store.blameFurther('README.md', null);
          await store.loadBlame('README.md');
          expect(provider.fileAtRefCalls).toHaveLength(versions);
        }
        expect(owners()).toEqual(['c79 notes.md:1']);
      });
    });

    it('shares the history request that the panel has already sent', async () => {
      const page = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => page.promise;
      await store.openFile('README.md');
      // The viewer asks for both as soon as a file is opened.
      const history = store.loadHistory('README.md');
      const blame = store.loadBlame('README.md');
      page.resolve([commit('c1')]);
      await Promise.all([history, blame]);

      expect(ownerShas()).toEqual(['c1']);
      expect(provider.listCommitsCalls).toHaveLength(1);
    });

    it('keeps what is attributed when the older versions cannot be read', async () => {
      onHost(provider);
      // Each commit has put one line on top.
      const all = inLine(...Array.from({ length: 32 }, (_, i) => `c${i}`));
      const textFor = (i: number): string =>
        Array.from({ length: 32 - i }, (_, k) => `L${i + k}`).join('\n') + '\n';
      provider.listCommitsResult = ({ page = 1 }) =>
        Promise.resolve(all.slice((page - 1) * 30, page * 30));
      provider.fileResult = (entry) => text(entry.path, entry.sha, textFor(0));
      const readable = (versions: number): void => {
        provider.fileAtRefResult = (path, ref) => {
          const i = Number(ref.slice(1));
          return i <= versions
            ? text(path, `blob-${ref}`, textFor(i))
            : Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
        };
      };
      const attributed = (lines: number): (string | null)[] =>
        all.map(({ sha }, i) => (i < lines ? sha : null));
      const failed = { status: 'error', message: 'limit reached' };

      readable(0);
      await store.openFile('README.md');
      await store.loadBlame('README.md');
      expect(store.selectedBlame()).toMatchObject({ ...failed, lines: [] });
      expect(store.selectedOwnership()).toBeNull();
      expect(store.selectedFileRisk()).toBeNull();

      readable(9);
      await store.loadBlame('README.md');
      expect(store.selectedBlame()).toMatchObject(failed);
      expect(ownerShas()).toEqual(attributed(9));
      expect(store.selectedOwnership()).toMatchObject({ attributedLines: 9, pendingLines: 23 });
      expect(store.selectedFileRisk()?.attributedLines).toBe(9);

      // Trying again goes on from there, and the lines stay on screen meanwhile.
      readable(30);
      const asked = provider.fileAtRefCalls.length;
      const again = store.loadBlame('README.md');
      expect(store.selectedBlame()).toMatchObject({ status: 'computing', message: undefined });
      expect(ownerShas()).toEqual(attributed(9));
      await again;
      expect(provider.fileAtRefCalls[asked].ref).toBe('c10'); // the first one it was refused
      expect(store.selectedBlame()).toMatchObject({ status: 'ready', truncated: true });

      // A page more, and it is stopped again.
      store.blameFurther('README.md', null);
      let running = true;
      const further = store.loadBlame('README.md').finally(() => (running = false));
      while (running) {
        expect(ownerShas().slice(0, 29)).toEqual(attributed(29).slice(0, 29));
        await new Promise((resolve) => setTimeout(resolve));
      }
      await further;
      expect(store.selectedBlame()).toMatchObject(failed);
      expect(ownerShas()).toEqual([...attributed(30).slice(0, 30), 'older', 'older']);

      readable(31);
      await store.loadBlame('README.md');
      expect(ownerShas()).toEqual(all.map((c) => c.sha));
      expect(store.selectedBlame()?.status).toBe('ready');
      expect(store.selectedBlame()?.message).toBeUndefined();
    });

    it('comes to an end when the page after the last commit is empty', async () => {
      onHost(provider);
      const [, ...all] = inLine(...Array.from({ length: 32 }, (_, i) => `c${i - 1}`));
      all.pop(); // the parent of c29 has not got the file yet
      provider.listCommitsResult = ({ page = 1 }) => Promise.resolve(page === 1 ? all : []);
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'A\n');
      provider.fileAtRefResult = (path, ref) => text(path, `blob-${ref}`, 'A\n');
      await store.openFile('README.md');
      await store.loadHistory('README.md');
      await store.loadBlame('README.md');
      expect(ownerShas()).toEqual(['older']);
      const blame = store.selectedBlame();
      await store.loadBlame('README.md');
      expect(store.selectedBlame()).toBe(blame); // there is nothing new to go by

      store.blameFurther('README.md', null);
      await store.loadBlame('README.md');
      expect(store.selectedBlame()?.truncated).toBe(false);
      expect(ownerShas()).toEqual(['c29']);
      expect(provider.fileAtRefCalls).toHaveLength(29); // nobody asks for it before c29
    });

    it('takes in the pages that arrive while it is on its way', async () => {
      serveLongPast(provider);
      const version = deferred<void>();
      provider.fileAtRefResult = async (path, ref) => {
        if (ref === 'c1') await version.promise;
        return text(path, ref, 'same\n');
      };
      provider.fileResult = (entry) => text(entry.path, entry.sha, 'same\n');
      await store.openFile('README.md');
      const blame = store.loadBlame('README.md');
      await vi.waitFor(() => expect(provider.fileAtRefCalls).toHaveLength(1));
      await store.loadAllHistory(true);
      version.resolve();
      await blame;

      expect(store.selectedBlame()).toMatchObject({ status: 'ready', truncated: false });
      expect(ownerShas()).toEqual(['c199']);
    });

    it('says nothing about the next repository when the last one was left on the way', async () => {
      const slow = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => slow.promise;
      const blame = store.loadBlame('README.md');
      await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
      await store.openFile('README.md');
      slow.resolve([commit('c1')]);
      await blame;

      expect(store.selectedBlame()).toBeNull();
    });

    it('is unavailable for a version that no commit made', async () => {
      serveLongPast(provider);
      await store.openFile('README.md', 'elsewhere');
      await store.loadBlame('README.md', 'elsewhere');
      expect(store.selectedBlame()).toMatchObject({ status: 'unavailable', lines: [] });
    });

    it('finds nothing to attribute in an empty file', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.fileResult = (entry) => text(entry.path, entry.sha, '');
      await store.openFile('README.md');
      await store.loadBlame('README.md');

      expect(store.selectedBlame()).toMatchObject({ status: 'ready', lines: [] });
      expect(store.selectedOwnership()).toMatchObject({ totalLines: 0 });
    });

    it('says why the history could not be loaded', async () => {
      provider.listCommitsResult = () =>
        Promise.reject(new RepoProviderError('The token has expired.', 'unauthorized'));
      await store.openFile('README.md');
      await store.loadBlame('README.md');
      expect(store.selectedBlame()).toMatchObject({
        status: 'error',
        message: 'The token has expired.',
      });

      void store.loadBlame('README.md'); // another try
      expect(store.selectedBlame()?.status).toBe('computing');
      expect(store.selectedOwnership()).toBeNull(); // or the panel would find nothing to attribute
    });

    it.each(['c70', 'x70'])('does not load the pages up to an older version: %s', async (at) => {
      serveLongPast(provider);
      await store.openFile('README.md', at);
      await store.loadBlame('README.md', at);

      expect(ownerShas()).toEqual(['c70']);
      expect(store.history()).toHaveLength(30);
      expect(provider.fileAtRefCalls.map(({ ref }) => ref)).toEqual([at, 'c71']); // walked once
    });

    it.each([
      ['too far back', 'c171', 'ready', undefined],
      ['that no commit made', 'elsewhere', 'unavailable', 'No commit history found for this file.'],
    ])('does not take an old refusal for its own: a version %s', async (_, at, status, message) => {
      serveLongPast(provider);
      const answer = provider.listCommitsResult;
      await follow(at);
      provider.listCommitsResult = () =>
        Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
      await store.loadMoreHistory();
      provider.listCommitsResult = answer;
      await store.loadBlame('README.md', at);

      expect(store.selectedBlame()?.status).toBe(status);
      expect(store.selectedBlame()?.message).toEqual(message);
      expect(store.historyError()).toBe('limit reached'); // of the page
    });

    it('says why it cannot tell who made an older version, and asks again', async () => {
      serveLongPast(provider);
      const answer = provider.listCommitsResult;
      provider.listCommitsResult = (options) =>
        options.ref === 'c70'
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : answer(options);
      await store.openFile('README.md', 'c70');
      await store.loadBlame('README.md', 'c70');
      expect(store.selectedBlame()).toMatchObject({ status: 'error', message: 'limit reached' });

      provider.listCommitsResult = answer;
      await store.loadBlame('README.md', 'c70');
      expect(ownerShas()).toEqual(['c70']);
    });
  });

  describe('line trace (startLineTrace)', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    function text(path: string, sha: string, content: string): Promise<RepoFile> {
      return Promise.resolve({ kind: 'text', path, sha, size: content.length, text: content });
    }

    const line1 = { start: 1, end: 1 };

    function traceShas(): string[] {
      return (store.lineTrace()?.hits ?? []).map(({ commit }) => commit.sha);
    }

    function traceHits(): { sha: string; range: { start: number; end: number } }[] {
      return (store.lineTrace()?.hits ?? []).map((hit) => ({
        sha: hit.commit.sha,
        range: hit.range,
      }));
    }

    it('keeps only the commits that changed the traced lines', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      // c1: A B C — c2 appends D (line 2 untouched) — c3 rewrites line 2.
      provider.fileAtRefResult = (path, ref) =>
        text(
          path,
          `blob-${ref}`,
          ref === 'c3' ? 'A\nX\nC\nD\n' : ref === 'c2' ? 'A\nB\nC\nD\n' : 'A\nB\nC\n',
        );

      await store.openFile('README.md', 'c3');
      await store.startLineTrace('README.md', 'c3', { start: 2, end: 2 });

      const state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.truncated).toBe(false);
      // c2 only appended a line below the range — filtered out; c1 (the
      // oldest known commit) introduced the file and with it the range.
      expect(traceShas()).toEqual(['c3', 'c1']);

      // Other lines are another trace.
      await store.startLineTrace('README.md', 'c3', { start: 4, end: 4 });
      expect(traceShas()).toEqual(['c2']);
    });

    it('follows same-file moved lines back to their previous position', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      // c2 moves line B below C without editing it; c3 edits that moved line.
      provider.fileAtRefResult = (path, ref) =>
        text(
          path,
          `blob-${ref}`,
          ref === 'c3' ? 'A\nC\nB changed\n' : ref === 'c2' ? 'A\nC\nB\n' : 'A\nB\nC\n',
        );

      await store.openFile('README.md', 'c3');
      await store.startLineTrace('README.md', 'c3', { start: 3, end: 3 });

      const state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.origin).toEqual({ sha: 'c1', path: 'README.md', range: { start: 2, end: 2 } });
      expect(traceShas()).toEqual(['c3', 'c2', 'c1']);
      expect(traceHits()).toEqual([
        { sha: 'c3', range: { start: 3, end: 3 } },
        { sha: 'c2', range: { start: 3, end: 3 } },
        { sha: 'c1', range: { start: 2, end: 2 } },
      ]);
    });

    it('ends the walk where the traced lines were introduced', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      // c2 inserted lines 2–3; c3 edited line 2. c1 never contained them.
      provider.fileAtRefResult = (path, ref) =>
        text(
          path,
          `blob-${ref}`,
          ref === 'c3' ? 'A\nN1x\nN2\n' : ref === 'c2' ? 'A\nN1\nN2\n' : 'A\n',
        );

      await store.openFile('README.md', 'c3');
      await store.startLineTrace('README.md', 'c3', { start: 2, end: 2 });

      const state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.truncated).toBe(false);
      expect(traceShas()).toEqual(['c3', 'c2']);
    });

    it('keeps a single traced line single across a block rewrite', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1', 'c0'));
      // c0 has six lines; c1 edits line 4 (d→D); c2 rewrites the whole middle
      // block (b,c,D,e) into P,Q; c3 edits the first of those (P→P2). Tracing
      // line 2 must keep following a single line — not balloon to the whole
      // replaced block, which would also wrongly flag c1 (it touched line 4).
      provider.fileAtRefResult = (path, ref) =>
        text(
          path,
          `blob-${ref}`,
          ref === 'c3'
            ? 'a\nP2\nQ\nf\n'
            : ref === 'c2'
              ? 'a\nP\nQ\nf\n'
              : ref === 'c1'
                ? 'a\nb\nc\nD\ne\nf\n'
                : 'a\nb\nc\nd\ne\nf\n',
        );

      await store.openFile('README.md', 'c3');
      await store.startLineTrace('README.md', 'c3', { start: 2, end: 2 });

      const state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.origin).toEqual({ sha: 'c0', path: 'README.md', range: { start: 2, end: 2 } });
      // c1 only touched line 4 — it stays out, and every hit is one line.
      expect(traceShas()).toEqual(['c3', 'c2', 'c0']);
      expect(traceHits()).toEqual([
        { sha: 'c3', range: { start: 2, end: 2 } },
        { sha: 'c2', range: { start: 2, end: 2 } },
        { sha: 'c0', range: { start: 2, end: 2 } },
      ]);
    });

    it('keeps a multi-line range its size across a block rewrite', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1', 'c0'));
      // c1 introduces a four-line block (b,c,d,e); c2 rewrites it into X,Y.
      // Tracing the two-line selection X,Y follows two lines back (2..3), not
      // the block's whole old extent (2..5): a selection keeps its size as it
      // travels through history rather than ballooning (issue #9).
      provider.fileAtRefResult = (path, ref) =>
        text(
          path,
          `blob-${ref}`,
          ref === 'c2' ? 'a\nX\nY\nf\n' : ref === 'c1' ? 'a\nb\nc\nd\ne\nf\n' : 'a\nf\n',
        );

      await store.openFile('README.md', 'c2');
      await store.startLineTrace('README.md', 'c2', { start: 2, end: 3 });

      const state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.origin).toEqual({ sha: 'c1', path: 'README.md', range: { start: 2, end: 3 } });
      expect(traceShas()).toEqual(['c2', 'c1']);
      expect(traceHits()).toEqual([
        { sha: 'c2', range: { start: 2, end: 3 } },
        { sha: 'c1', range: { start: 2, end: 3 } },
      ]);
    });

    it('does not balloon a multi-line range across a near-whole-file rewrite', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1', 'c0'));
      // c0 already has the lines; c1 rewrites the whole top block (a..g →
      // A..G) — the degenerate diff that broke MemoizR's ReactionBase.cs in
      // issue #9; c2 edits one line inside it (C → C2). Tracing the two-line
      // selection must stay two lines at every commit, never expanding to the
      // whole rewritten block ("the earlier commits select all the lines").
      provider.fileAtRefResult = (path, ref) =>
        text(
          path,
          `blob-${ref}`,
          ref === 'c2'
            ? 'A\nB\nC2\nD\nE\nF\nG\nh\n'
            : ref === 'c1'
              ? 'A\nB\nC\nD\nE\nF\nG\nh\n'
              : 'a\nb\nc\nd\ne\nf\ng\nh\n',
        );

      await store.openFile('README.md', 'c2');
      await store.startLineTrace('README.md', 'c2', { start: 3, end: 4 });

      const state = store.lineTrace();
      expect(state?.status).toBe('ready');
      // Every hit is the two lines that were selected — including across the
      // c1→c0 whole-block rewrite, which previously ballooned to 1..7.
      expect(traceShas()).toEqual(['c2', 'c1', 'c0']);
      expect(traceHits()).toEqual([
        { sha: 'c2', range: { start: 3, end: 4 } },
        { sha: 'c1', range: { start: 3, end: 4 } },
        { sha: 'c0', range: { start: 3, end: 4 } },
      ]);
    });

    it('waits for the history when it is still being loaded', async () => {
      const page = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => page.promise;
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c1' ? 'A\n' : 'A\nB\n');
      await store.openFile('README.md', 'c2');
      void store.loadHistory('README.md'); // sent by the viewer on opening the file
      const trace = store.startLineTrace('README.md', 'c2', { start: 2, end: 2 });
      page.resolve(inLine('c2', 'c1'));
      await trace;

      expect(store.lineTrace()?.status).toBe('ready');
      expect(traceShas()).toEqual(['c2']);
      expect(provider.listCommitsCalls).toHaveLength(1);
    });

    it.each(['c170', 'x170'])('begins at an older version, however far back: %s', async (at) => {
      serveLongPast(provider);
      await store.openFile('README.md', at);
      await store.startLineTrace('README.md', at, { start: 1, end: 1 });

      expect(store.lineTrace()?.status).toBe('ready');
      expect(traceShas()[0]).toBe('c170');
    });

    it('goes all the way in a local folder, where that is free', async () => {
      serveLongPast(provider);
      provider.primeHistories = () => Promise.resolve();
      await store.startLineTrace('README.md', 'c100', { start: 1, end: 1 });
      expect(store.lineTrace()).toMatchObject({ truncated: false, scanned: 100 });
    });

    it.each(['arrives', 'fails'])('is dropped for good before its page %s', async (what) => {
      serveLongPast(provider);
      const answer = provider.listCommitsResult;
      const second = deferred<CommitInfo[]>();
      provider.listCommitsResult = (options) =>
        options.page === 2 ? second.promise : answer(options);
      await store.openFile('README.md', 'c100');
      await store.startLineTrace('README.md', 'c100', { start: 1, end: 1 });
      expect(store.lineTrace()).toMatchObject({ truncated: true, scanned: 29 });
      const trace = store.extendLineTrace();
      await vi.waitFor(() => expect(provider.listCommitsCalls.at(-1)?.page).toBe(2));
      store.clearLineTrace();
      if (what === 'fails') second.reject(new RepoProviderError('boom', 'network'));
      else second.resolve(await answer({ ref: 'c100', page: 2 }));
      await trace;

      expect(provider.listCommitsCalls.at(-1)?.page).toBe(2);
      expect(store.lineTrace()).toBeNull();
    });

    it('leaves the panel to the open file when another one is traced', async () => {
      provider.listCommitsResult = ({ path }) =>
        Promise.resolve([commit(path === 'README.md' ? 'r1' : 'm1')]);
      provider.fileAtRefResult = (path, ref) => text(path, `blob-${ref}`, 'A\n');
      await store.openFile('README.md');
      await store.loadHistory('README.md');
      await store.startLineTrace('src/deep/main.ts', 'm1', { start: 1, end: 1 });

      expect(traceShas()).toEqual(['m1']);
      expect(store.history().map((c) => c.sha)).toEqual(['r1']);
    });

    it('can be tried again when older commits could not be loaded', async () => {
      onHost(provider);
      const all = inLine(...Array.from({ length: 31 }, (_, i) => `c${i}`));
      provider.listCommitsResult = ({ page }) =>
        page === 2
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : Promise.resolve(all.slice(0, 30));
      provider.fileAtRefResult = (path, ref) => text(path, `blob-${ref}`, 'A\n');
      await store.openFile('README.md', 'c0');
      await store.startLineTrace('README.md', 'c0', { start: 1, end: 1 });
      await store.extendLineTrace();
      expect(store.lineTrace()).toMatchObject({ truncated: true, message: 'limit reached' });

      provider.listCommitsResult = () => Promise.resolve([commit('c30')]);
      await store.extendLineTrace();
      expect(store.lineTrace()).toMatchObject({ status: 'ready', truncated: false });
      expect(store.lineTrace()?.message).toBeUndefined();
      expect(traceShas()).toEqual(['c30']);
    });

    it.each([
      ['with "Search older commits"', () => store.extendLineTrace()],
      ['when it is asked for again', () => store.startLineTrace('README.md', 'c2', line1)],
    ])('begins again after it could not read the version at hand: %s', async (_, again) => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1'));
      provider.fileAtRefResult = () =>
        Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
      await store.startLineTrace('README.md', 'c2', line1);
      expect(store.lineTrace()).toMatchObject({
        status: 'ready',
        truncated: true,
        message: 'limit reached',
        origin: null,
      });

      provider.fileAtRefResult = (path, ref) => text(path, `blob-${ref}`, 'A\n');
      await again();
      expect(store.lineTrace()).toMatchObject({ status: 'ready', truncated: false });
      expect(store.lineTrace()?.message).toBeUndefined();
      expect(traceShas()).toEqual(['c1']);
    });

    it('cannot begin at a version that is not there', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1'));
      provider.fileAtRefResult = () =>
        Promise.reject(new RepoProviderError('no such file', 'not-found'));
      await store.startLineTrace('README.md', 'c2', line1);

      expect(store.lineTrace()).toMatchObject({ status: 'error', truncated: false });
    });

    it('goes as far as blame has been asked to go', async () => {
      const all = inLine(...Array.from({ length: 50 }, (_, i) => `c${i}`));
      const nameAt = (i: number): string => (i < 5 ? 'README.md' : 'notes.md'); // a short list
      new FakePast(
        all.map((commit, i) => [commit, { [nameAt(i)]: 'A\n' + 'more\n'.repeat(50 - i) }]),
      ).serve(provider, 'c0');
      await store.openFile('README.md');
      await store.loadHistory('README.md');
      await store.loadBlame('README.md');
      expect(store.selectedBlame()?.truncated).toBe(true);
      await store.loadAllHistory(true);
      await store.startLineTrace('README.md', 'c0', line1);

      expect(store.lineTrace()).toMatchObject({ status: 'ready', truncated: false });
      expect(traceShas()).toEqual(['c49']);
    });

    it('goes on with a page that is already on its way', async () => {
      onHost(provider);
      const older = deferred<CommitInfo[]>();
      const all = inLine(...Array.from({ length: 31 }, (_, i) => `c${i}`));
      provider.listCommitsResult = ({ page }) =>
        page === 2 ? older.promise : Promise.resolve(all.slice(0, 30));
      provider.fileAtRefResult = (path, ref) => text(path, `blob-${ref}`, 'A\n');
      await store.openFile('README.md', 'c0');
      await store.startLineTrace('README.md', 'c0', { start: 1, end: 1 });
      expect(store.lineTrace()?.truncated).toBe(true);

      const paging = store.loadMoreHistory(); // "Load older commits" in the panel
      const trace = store.extendLineTrace(); // "Search older commits" meanwhile
      older.resolve([commit('c30')]);
      await Promise.all([paging, trace]);

      expect(store.lineTrace()).toMatchObject({ status: 'ready', truncated: false });
      expect(traceShas()).toEqual(['c30']);
      expect(provider.listCommitsCalls).toHaveLength(2);
    });

    it('pauses after a page of versions and continues on demand', async () => {
      onHost(provider);
      // One full page ⇒ hasMore. Nothing in it touches line 1.
      const all = inLine(...Array.from({ length: 31 }, (_, i) => `c${i}`));
      provider.listCommitsResult = () => Promise.resolve(all.slice(0, 30));
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c30' ? 'A\n' : 'A\nB\n');

      await store.openFile('README.md', 'c0');
      await store.startLineTrace('README.md', 'c0', { start: 1, end: 1 });

      let state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.truncated).toBe(true);
      expect(state?.hits).toEqual([]);

      // The next page ends the history; the walk resumes and finds that
      // c30 created the file (and so introduced line 1). c29's step only
      // added line 2 — still filtered out.
      provider.listCommitsResult = () => Promise.resolve([commit('c30')]);
      await store.extendLineTrace();

      state = store.lineTrace();
      expect(state?.status).toBe('ready');
      expect(state?.truncated).toBe(false);
      expect(traceShas()).toEqual(['c30']);
    });

    it('follows a version from another branch by its own past', async () => {
      provider.listCommitsResult = ({ ref }) =>
        Promise.resolve(ref === 'main' ? inLine('c2', 'c1') : inLine('s1', 'b0'));
      provider.fileAtRefResult = (path, ref) => text(path, ref, ref === 'b0' ? 'A\n' : 'A\nS\n');

      await store.openFile('README.md', 'side');
      await store.startLineTrace('README.md', 'side', { start: 1, end: 2 });

      expect(traceShas()).toEqual(['s1', 'b0']);
    });

    it('errors when no commit made the version', async () => {
      provider.listCommitsResult = () => Promise.resolve([]);
      await store.startLineTrace('README.md', 'ghost', { start: 1, end: 1 });

      expect(store.lineTrace()).toMatchObject({
        status: 'error',
        message: 'No commit history found for this file.',
      });
    });

    it('ends the trail at the re-add when the file is absent before it', async () => {
      // README.md was deleted at c2 and re-added at c3 (history lists all three).
      provider.listCommitsResult = () => Promise.resolve(inLine('c3', 'c2', 'c1'));
      provider.fileAtRefResult = (path, ref) => {
        if (ref === 'c2') {
          return Promise.reject(
            new RepoProviderError(
              `"${path}" does not exist at c2 — deleted by this commit.`,
              'not-found',
            ),
          );
        }
        return text(path, `blob-${ref}`, 'A\nB\n');
      };

      await store.openFile('README.md', 'c3');
      await store.startLineTrace('README.md', 'c3', { start: 1, end: 1 });

      const state = store.lineTrace();
      // The gap at c2 ends the trail at the re-add (c3) instead of erroring.
      expect(state?.status).toBe('ready');
      expect(state?.truncated).toBe(false);
      expect(state?.origin).toEqual({ sha: 'c3', path: 'README.md', range: { start: 1, end: 1 } });
      expect(traceShas()).toEqual(['c3']);
    });

    it('survives time travel within the file but not a file switch', async () => {
      provider.listCommitsResult = () => Promise.resolve(inLine('c2', 'c1'));
      provider.fileAtRefResult = (path, ref) =>
        text(path, `blob-${ref}`, ref === 'c2' ? 'A\nB\n' : 'A\n');

      await store.openFile('README.md', 'c2');
      await store.startLineTrace('README.md', 'c2', { start: 1, end: 1 });
      expect(store.lineTrace()?.status).toBe('ready');

      await store.openFile('README.md', 'c1');
      expect(store.lineTrace()).not.toBeNull();

      await store.openFile('src/deep/main.ts');
      expect(store.lineTrace()).toBeNull();
    });

    it('is cleared by a new repository load', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      await store.openFile('README.md', 'c1');
      await store.startLineTrace('README.md', 'c1', { start: 1, end: 1 });
      expect(store.lineTrace()).not.toBeNull();

      await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });

      expect(store.lineTrace()).toBeNull();
    });

    it('names no origin before a version that is too large to be read', async () => {
      swollen.serve(provider, 'c5');
      tooLarge(provider, 'c3');
      await store.openFile('README.md');
      await store.startLineTrace('README.md', 'c5', { start: 1, end: 5 });

      const trace = store.lineTrace();
      expect(trace).toMatchObject({
        status: 'error',
        origin: null,
        message: expect.stringContaining('too large'),
      });
      expect(traceShas()).toEqual(['c5']);
    });

    it.each(['host', 'azure', 'gitlab', 'local'] as const)(
      'goes on past a rename: %s',
      async (as) => {
        const [c3, r, c1, c0] = inLine('c3', 'r', 'c1', 'c0');
        new FakePast([
          [c3, { 'README.md': 'new\nA\nB2\nC\n' }],
          [r, { 'README.md': 'A\nB2\nC\n' }],
          [c1, { 'notes.md': 'A\nB\nC\n' }],
          [c0, { 'notes.md': 'A\n' }],
        ]).serve(provider, 'c3', as);
        if (as === 'local') {
          await store.loadRepo({ provider: 'local', owner: 'local', repo: 'rocket' });
        }
        await store.openFile('README.md', 'c3');
        await store.startLineTrace('README.md', 'c3', { start: 3, end: 3 });

        const line2 = { start: 2, end: 2 };
        expect(store.lineTrace()).toMatchObject({
          status: 'ready',
          hits: [
            { commit: { sha: 'r' }, path: 'README.md', range: line2, previousPath: 'notes.md' },
            { commit: { sha: 'c1' }, path: 'notes.md', range: line2 },
          ],
          origin: { sha: 'c1', path: 'notes.md', range: line2 },
        });

        // It stays while the reader goes through what it has found, under either name.
        await store.openFile('notes.md', 'c1', 'README.md');
        await store.openFile('README.md', 'r');
        expect(store.lineTrace()?.status).toBe('ready');
        await store.openFile('src/deep/main.ts');
        expect(store.lineTrace()).toBeNull();
      },
    );

    it('stays with the file under every name, also one that it has not come to', async () => {
      const [c2, r, c0] = inLine('c2', 'r', 'c0');
      new FakePast([
        [c2, { 'README.md': 'A\nB\n' }],
        [r, { 'README.md': 'A\n' }],
        [c0, { 'notes.md': 'A\n' }],
      ]).serve(provider, 'c2');
      await store.openFile('README.md');
      await store.startLineTrace('README.md', 'c2', { start: 2, end: 2 });
      const found = store.lineTrace();
      expect(traceShas()).toEqual(['c2']);

      await store.openFile('notes.md', 'c0', 'README.md');
      expect(store.lineTrace()).toBe(found);
      await store.openFile('notes.md', 'c0'); // now for itself
      expect(store.lineTrace()).toBeNull();
    });

    describe('with parallel branches', () => {
      beforeEach(() => new FakePast(merged).serve(provider, 'm2'));

      it.each([
        ['names no origin that only a version too large to be read can tell', 'b2', 4, null],
        ['takes no merge for it when such a version may have the lines', 'b2', 3, null],
        ['follows the lines past a version too large to be read', 'm1', 4, 'b2'],
      ])('%s', async (_, large, start, origin) => {
        tooLarge(provider, large);
        await store.openFile('README.md');
        await store.startLineTrace('README.md', 'm2', { start, end: 4 }); // P2, or B and P2

        const trace = store.lineTrace();
        expect(traceShas()).toEqual(origin ? [origin] : []);
        expect(trace?.origin?.sha ?? null).toBe(origin);
        expect(trace?.status).toBe(origin ? 'ready' : 'error');
        expect(trace?.message?.includes('too large') ?? false).toBe(origin === null);
      });

      it('follows them beyond the page it began with', async () => {
        // The first page, n1 … n30, is a straight line. Each has put a line on top.
        const newer = Array.from({ length: 30 }, (_, i) => `n${i + 1}`);
        new FakePast([
          ...newer.map((sha, i): [FullCommit, string] => [
            commit(sha, [newer[i + 1] ?? 'm2']),
            'on top\n'.repeat(30 - i) + merged[0][1],
          ]),
          ...merged,
        ]).serve(provider, 'n1');
        await store.openFile('README.md', 'n1');
        await store.startLineTrace('README.md', 'n1', { start: 32, end: 32 }); // P1
        expect(store.lineTrace()).toMatchObject({ truncated: true, hits: [] });

        await store.extendLineTrace();
        expect(traceShas()).toEqual(['b1']);
        expect(store.lineTrace()?.origin).toEqual({
          sha: 'b1',
          path: 'README.md',
          range: { start: 2, end: 2 },
        });
      });

      it('reads no version and no commit twice on the way to them', async () => {
        longSinceMerged.serve(provider, 'c0');
        await store.openFile('README.md');
        await store.loadBlame('README.md'); // c1 to c29
        await store.loadAllHistory();
        const read = provider.fileAtRefCalls.length;
        const asked = provider.listCommitsCalls.length;
        await store.startLineTrace('README.md', 'c0', { start: 42, end: 42 }); // P1

        expect(traceShas()).toEqual(['b1']);
        const since = provider.fileAtRefCalls.slice(read).map(({ ref }) => ref);
        const lines = Array.from({ length: 10 }, (_, i) => `c${30 + i}`);
        expect(since).toEqual(['c0', ...lines, 'm2', 'm1', 'b0']);
        expect(provider.listCommitsCalls.slice(asked).map(({ ref }) => ref)).toEqual(['m1']);
      });

      it('follows a line from the first-parent side back to its own commit', async () => {
        await store.openFile('README.md', 'm2');
        await store.startLineTrace('README.md', 'm2', { start: 2, end: 2 });

        const state = store.lineTrace();
        expect(state?.status).toBe('ready');
        // Pairing m2 with b2 would have reported the merge as the origin.
        expect(traceShas()).toEqual(['b1']);
        expect(state?.origin).toEqual({
          sha: 'b1',
          path: 'README.md',
          range: { start: 2, end: 2 },
        });
      });

      it('follows a line from the merged branch through the second parent', async () => {
        await store.openFile('README.md', 'm2');
        await store.startLineTrace('README.md', 'm2', { start: 4, end: 4 });

        const state = store.lineTrace();
        expect(state?.status).toBe('ready');
        expect(traceShas()).toEqual(['b2']);
        expect(state?.origin).toEqual({
          sha: 'b2',
          path: 'README.md',
          range: { start: 3, end: 3 },
        });
      });

      it.each([
        ['has it unchanged from the second parent', 'B2', ['b2', 'b0']],
        ['has changed it since both parents', 'B3', ['m', 'b2', 'b1', 'b0']],
      ])('follows a line that all branches have when the merge %s', async (_, line, hits) => {
        new FakePast([
          [commit('m', ['b1', 'b2']), `A\n${line}\nC1\n`],
          [commit('b2', ['b0']), 'A\nB2\nC\n'],
          [commit('b1', ['b0']), 'A\nB1\nC1\n'],
          [commit('b0'), 'A\nB\nC\n'],
        ]).serve(provider, 'm');
        await store.startLineTrace('README.md', 'm', { start: 2, end: 2 });

        expect(traceShas()).toEqual(hits);
      });

      it('keeps to the branch a version comes from when both made the same change', async () => {
        twins.serve(provider, 'm');
        await store.startLineTrace('README.md', 'm', { start: 1, end: 1 });

        expect(traceShas()).toEqual(['b1']);
        expect(store.lineTrace()?.origin).toEqual({
          sha: 'b1',
          path: 'README.md',
          range: { start: 1, end: 1 },
        });
      });

      it('finds who made a version, however wrong the clock was', async () => {
        clockAhead.serve(provider, 'm');
        await store.startLineTrace('README.md', 'm', { start: 2, end: 2 });

        expect(traceShas()).toEqual(['b0']);
        expect(store.lineTrace()?.origin).toEqual({
          sha: 'b0',
          path: 'README.md',
          range: { start: 1, end: 1 },
        });
      });

      it('comes to an end when a host names a newer commit for an older version', async () => {
        clockAhead.serve(provider, 'm');
        provider.listCommitsResult = () => Promise.resolve(clockAhead.simplified('m'));
        await store.startLineTrace('README.md', 'm', { start: 2, end: 2 });

        // Whoever made g's version stays unknown, and with it the origin of the line.
        expect(store.lineTrace()).toMatchObject({
          status: 'error',
          origin: null,
          message: expect.stringContaining('does not say which commit'),
        });
      });
    });
  });

  describe('hunk origin search (searchTraceOrigins)', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    function text(path: string, sha: string, content: string): Promise<RepoFile> {
      return Promise.resolve({ kind: 'text', path, sha, size: content.length, text: content });
    }

    /** Traces README lines 2–3, which c2 (repo parent: c1) introduced. */
    async function traceIntroducedBlock(): Promise<void> {
      provider.listCommitsResult = () => Promise.resolve([commit('c2', ['c1']), commit('c1', [])]);
      provider.fileAtRefResult = (path, ref) => {
        if (path === 'README.md') {
          return text(
            path,
            `blob-${ref}`,
            ref === 'c2' ? 'A\nalpha block line\nbeta block line\n' : 'A\n',
          );
        }
        // The moved block's source, as it was at the parent commit c1.
        return text(
          path,
          `blob-${ref}`,
          'header line\nalpha block line\nbeta block line\nfooter line\n',
        );
      };
      await store.openFile('README.md', 'c2');
      await store.startLineTrace('README.md', 'c2', { start: 2, end: 3 });
    }

    it('records where the trace ended', async () => {
      await traceIntroducedBlock();

      expect(store.lineTrace()).toMatchObject({
        status: 'ready',
        origin: { sha: 'c2', range: { start: 2, end: 3 } },
      });
    });

    it('finds the source among the files the commit touched', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'README.md', status: 'modified' },
          { path: 'src/old.ts', status: 'removed' },
        ]);

      await store.searchTraceOrigins('commit');

      const state = store.traceOrigins();
      expect(state?.status).toBe('ready');
      // src/old.ts is 4 lines, the traced file 3, sharing the 2 block lines →
      // whole-file similarity 2/4 = 0.5, alongside the exact (1.0) block match.
      expect(state?.candidates).toEqual([
        {
          path: 'src/old.ts',
          line: 2,
          score: 1,
          fileSimilarity: 0.5,
          deleted: true,
          parentSha: 'c1',
        },
      ]);
    });

    it('ranks a more file-similar source above an equally-matched one', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'README.md', status: 'modified' },
          { path: 'src/near.ts', status: 'removed' },
          { path: 'src/far.ts', status: 'removed' },
        ]);
      // Both hold the exact block (score 1), but near.ts is otherwise the
      // traced file's twin while far.ts is padded with unrelated lines, so the
      // whole-file similarity is what tells them apart and orders them.
      provider.fileAtRefResult = (path, ref) => {
        if (path === 'src/far.ts') {
          return text(
            path,
            `blob-${ref}`,
            'x1\nx2\nx3\nalpha block line\nbeta block line\nx4\nx5\n',
          );
        }
        return text(path, `blob-${ref}`, 'A\nalpha block line\nbeta block line\n');
      };

      await store.searchTraceOrigins('commit');

      const candidates = store.traceOrigins()?.candidates ?? [];
      expect(candidates.map((c) => c.path)).toEqual(['src/near.ts', 'src/far.ts']);
      expect(candidates.map((c) => c.score)).toEqual([1, 1]);
      expect(candidates[0].fileSimilarity).toBe(1);
      expect(candidates[1].fileSimilarity).toBeLessThan(1);
    });

    it('asks for the files of the commit only once, like the changes view', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/old.ts', status: 'removed' }]);
      await store.searchTraceOrigins('commit');
      await store.searchTraceOrigins('snapshot');
      provider.fileAtRefResult = () => Promise.reject(new RepoProviderError('gone', 'not-found'));
      await store.loadDiff('src/old.ts', 'c2');

      expect(provider.commitFilesCalls).toEqual(['c2']);
    });

    it('widens to the whole snapshot on demand', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'README.md', status: 'modified' }]);
      provider.treeResult = (ref) =>
        ref === 'c1'
          ? Promise.resolve({
              truncated: false,
              entries: [
                { path: 'README.md', name: 'README.md', kind: 'file', sha: 'r0', size: 2 },
                { path: 'src/old.ts', name: 'old.ts', kind: 'file', sha: 'o1', size: 40 },
              ],
            })
          : Promise.resolve({ entries, truncated: false });

      await store.searchTraceOrigins('commit');
      expect(store.traceOrigins()).toMatchObject({ status: 'ready', candidates: [] });

      await store.searchTraceOrigins('snapshot');
      const state = store.traceOrigins();
      expect(state?.status).toBe('ready');
      expect(state?.candidates).toMatchObject([{ path: 'src/old.ts', line: 2, deleted: false }]);
      // The traced file itself is never searched.
      expect(state?.total).toBe(1);
    });

    it('keeps the files the commit touched in the wider search', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/old.ts', status: 'removed' }]);
      // More files of the traced one's type than the wider search compares.
      const others = Array.from({ length: 40 }, (_, i) => `docs/${i}.md`);
      const all = ['README.md', 'src/old.ts', ...others].map((path): TreeEntry => ({
        path,
        name: path,
        kind: 'file',
        sha: path,
        size: 2,
      }));
      provider.treeResult = () => Promise.resolve({ entries: all, truncated: false });
      const fileAt = provider.fileAtRefResult;
      provider.fileAtRefResult = (path, ref) =>
        others.includes(path) ? text(path, path, 'something else\n') : fileAt(path, ref);

      await store.searchTraceOrigins('snapshot');

      expect(store.traceOrigins()).toMatchObject({
        status: 'ready',
        candidates: [{ path: 'src/old.ts', score: 1 }],
        capped: true,
      });
    });

    it('begins at the name that the file had then', async () => {
      const [r, c1, c0] = inLine('r', 'c1', 'c0');
      const block = 'alpha block line\nbeta block line\n';
      new FakePast([
        [r, { 'README.md': `A\nB\nC\n${block}` }],
        [c1, { 'notes.md': `A\nB\nC\n${block}`, 'src/old.ts': 'x\n' }],
        [c0, { 'notes.md': 'A\nB\nC\n', 'src/old.ts': `x\n${block}` }],
      ]).serve(provider, 'r');
      await store.openFile('README.md', 'r');
      await store.startLineTrace('README.md', 'r', { start: 4, end: 5 });
      expect(store.lineTrace()?.origin).toMatchObject({ sha: 'c1', path: 'notes.md' });

      await store.searchTraceOrigins('commit');
      expect(store.traceOrigins()).toMatchObject({
        status: 'ready',
        candidates: [{ path: 'src/old.ts', line: 2, score: 1 }],
        total: 1, // notes.md is what was traced
      });
    });

    it('does not count a file it could not read as one without a match', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'src/old.ts', status: 'removed' },
          { path: 'src/older.ts', status: 'removed' },
        ]);
      const fileAt = provider.fileAtRefResult;
      provider.fileAtRefResult = (path, ref) =>
        path === 'src/older.ts'
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : fileAt(path, ref);

      await store.searchTraceOrigins('commit');
      expect(store.traceOrigins()).toMatchObject({
        status: 'error',
        message: 'limit reached',
        candidates: [{ path: 'src/old.ts' }], // found before that
      });

      provider.fileAtRefResult = fileAt;
      await store.searchTraceOrigins('commit');
      expect(store.traceOrigins()).toMatchObject({
        status: 'ready',
        candidates: [{ path: 'src/old.ts' }, { path: 'src/older.ts' }],
      });
    });

    it('is unavailable when the introducing commit is the root', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1', [])]);
      provider.fileAtRefResult = (path, ref) => text(path, `blob-${ref}`, 'A\n');
      await store.openFile('README.md', 'c1');
      await store.startLineTrace('README.md', 'c1', { start: 1, end: 1 });
      expect(store.lineTrace()?.origin).toMatchObject({ sha: 'c1', path: 'README.md' });

      await store.searchTraceOrigins('commit');

      expect(store.traceOrigins()).toMatchObject({ status: 'unavailable' });
    });

    it('is cleared with the trace', async () => {
      await traceIntroducedBlock();
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/old.ts', status: 'removed' }]);
      await store.searchTraceOrigins('commit');
      expect(store.traceOrigins()).not.toBeNull();

      store.clearLineTrace();

      expect(store.traceOrigins()).toBeNull();
    });
  });

  describe('rename candidates (loadRenameCandidates)', () => {
    function parentTree(): RepoTree {
      return {
        truncated: false,
        entries: [
          { path: 'docs', name: 'docs', kind: 'dir', sha: 'd1' },
          // Same blob sha as README at its creation → identical content.
          { path: 'docs/old-name.md', name: 'old-name.md', kind: 'file', sha: 'BLOB0', size: 12 },
          // Reported by the provider's rename detection.
          {
            path: 'docs/renamed-from.md',
            name: 'renamed-from.md',
            kind: 'file',
            sha: 'R1',
            size: 12,
          },
          // Same extension + similar size + similar content at the root.
          { path: 'SIMILAR.md', name: 'SIMILAR.md', kind: 'file', sha: 'S1', size: 13 },
          // Should not surface: different in every respect.
          { path: 'unrelated.bin', name: 'unrelated.bin', kind: 'file', sha: 'U1', size: 90000 },
        ],
      };
    }

    beforeEach(async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () => Promise.resolve([commit('create', ['parent'])]);
      provider.fileAtRefResult = (path, ref) =>
        Promise.resolve({
          kind: 'text',
          path,
          sha: path === 'README.md' ? 'BLOB0' : `c-${path}`,
          size: 12,
          text: path === 'SIMILAR.md' ? 'line1\nline2\nline3\n' : 'line1\nline2\n',
        });
      provider.treeResult = (ref) =>
        ref === 'parent'
          ? Promise.resolve(parentTree())
          : Promise.resolve({ entries, truncated: false });
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'README.md', status: 'renamed', previousPath: 'docs/renamed-from.md' },
        ]);
      await store.openFile('README.md');
      await store.loadHistory('README.md');
    });

    it('ranks provider renames, identical blobs and similar files', async () => {
      await store.loadRenameCandidates('README.md');

      const state = store.selectedRenames();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.parentSha).toBe('parent');
      expect(state.endCommit.sha).toBe('create');

      const byPath = new Map(state.candidates.map((c) => [c.path, c]));
      expect(byPath.get('docs/old-name.md')).toMatchObject({
        confidence: 1,
        reasons: ['identical-content'],
      });
      expect(byPath.get('docs/renamed-from.md')?.reasons).toContain('github-rename');
      const similar = byPath.get('SIMILAR.md');
      expect(similar?.reasons).toContain('similar-content');
      expect(similar!.confidence).toBeGreaterThan(0.6);
      expect(byPath.has('unrelated.bin')).toBe(false);
      // Sorted by confidence, identical first.
      expect(state.candidates[0].path).toBe('docs/old-name.md');
    });

    it.each(['README.md', 'SIMILAR.md'])(
      'asks again when %s could not be read',
      async (failing) => {
        const fileAt = provider.fileAtRefResult;
        provider.fileAtRefResult = (path, ref) =>
          path === failing
            ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
            : fileAt(path, ref);
        await store.loadRenameCandidates('README.md');
        expect(store.selectedRenames()).toEqual({ status: 'error', message: 'limit reached' });

        provider.fileAtRefResult = fileAt;
        await store.loadRenameCandidates('README.md');
        const state = store.selectedRenames();
        const similar =
          state?.status === 'ready' && state.candidates.find((c) => c.path === 'SIMILAR.md');
        expect(similar).toMatchObject({ reasons: ['similar-content', 'heuristic'] });
      },
    );

    it('caches the result and does not rerun the search', async () => {
      await store.loadRenameCandidates('README.md');
      const treeCallsAfterFirst = provider.treeCalls;
      await store.loadRenameCandidates('README.md');

      expect(provider.treeCalls).toBe(treeCallsAfterFirst);
    });

    it('is unavailable when the file was created in the first commit', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('root', [])]);
      await store.loadRepo(slug, undefined, { force: true });
      await store.openFile('README.md');
      await store.loadHistory('README.md');

      await store.loadRenameCandidates('README.md');

      expect(store.selectedRenames()).toMatchObject({ status: 'unavailable' });
    });

    it('resolves parents the history listing omitted before calling it a root commit', async () => {
      // Azure DevOps commit lists carry no parents; the full commit does.
      provider.listCommitsResult = () => Promise.resolve([listed('create')]);
      provider.commitResult = (sha) => Promise.resolve(commit(sha, ['parent']));
      await store.loadRepo(slug, undefined, { force: true });
      await store.openFile('README.md');
      await store.loadHistory('README.md');

      await store.loadRenameCandidates('README.md');

      const state = store.selectedRenames();
      expect(provider.getCommitCalls).toContain('create');
      expect(state).toMatchObject({ status: 'ready', parentSha: 'parent' });
    });

    it('does nothing while the history is incomplete', async () => {
      const fullPage = Array.from({ length: 30 }, (_, i) => commit(`c${i}`, [`c${i + 1}`]));
      provider.listCommitsResult = () => Promise.resolve(fullPage);
      await store.loadRepo(slug, undefined, { force: true });
      await store.openFile('README.md');
      await store.loadHistory('README.md');

      await store.loadRenameCandidates('README.md');

      expect(store.selectedRenames()).toBeNull();
    });

    it('ranks files the creating commit deleted by fuzzy content similarity', async () => {
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'README.md', status: 'added' },
          { path: 'docs/legacy.md', status: 'removed' },
        ]);
      provider.treeResult = (ref) =>
        ref === 'parent'
          ? Promise.resolve({
              truncated: false,
              entries: [
                { path: 'docs', name: 'docs', kind: 'dir', sha: 'd1' },
                { path: 'docs/legacy.md', name: 'legacy.md', kind: 'file', sha: 'L1', size: 13 },
              ],
            })
          : Promise.resolve({ entries, truncated: false });
      // README at creation is 'line1\nline2\n'; the deleted file differs by
      // one character in line 2 — exact-line similarity would see only 50%.
      let refused = true;
      provider.fileAtRefResult = (path) =>
        path === 'docs/legacy.md' && refused
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : Promise.resolve({
              kind: 'text',
              path,
              sha: path === 'README.md' ? 'BLOB0' : `c-${path}`,
              size: 12,
              text: path === 'docs/legacy.md' ? 'line1\nline2x\n' : 'line1\nline2\n',
            });

      // Without the text of the deleted file, its rank would be a guess.
      await store.loadRenameCandidates('README.md');
      expect(store.selectedRenames()).toMatchObject({ status: 'error', message: 'limit reached' });

      refused = false;
      await store.loadRenameCandidates('README.md');

      const state = store.selectedRenames();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      const legacy = state.candidates.find((c) => c.path === 'docs/legacy.md');
      expect(legacy?.reasons).toContain('deleted-in-commit');
      expect(legacy?.reasons).toContain('similar-content');
      expect(legacy!.confidence).toBeGreaterThan(0.85);
      // The deleted file outranks every generic heuristic candidate.
      expect(state.candidates[0].path).toBe('docs/legacy.md');
    });
  });

  it('names the commit that a shortened id stands for', async () => {
    await store.loadRepo(slug);
    provider.commitResult = () => Promise.resolve(commit('a1b2c3d4e5'));
    expect(await store.fullSha('a1b2c3d')).toBe('a1b2c3d4e5');
    expect(provider.getCommitCalls).toEqual(['a1b2c3d']);

    provider.commitResult = () => Promise.reject(new RepoProviderError('no such', 'not-found'));
    await expect(store.fullSha('fffffff')).rejects.toThrow('no such');
  });

  it('asks for a commit once, whether it is there or not', async () => {
    await store.loadRepo(slug);
    const answer = deferred<FullCommit>();
    provider.commitResult = () => answer.promise;
    const both = [store.fullSha('c1'), store.loadDiff('README.md', 'c1')];
    answer.resolve(commit('c1')); // the first commit: it has no parents to wait for
    await Promise.all(both);
    await store.loadDiff('docs/guide.md', 'c1');
    expect(provider.getCommitCalls).toEqual(['c1']);

    const kinds = { f1: 'not-found', f2: 'invalid-ref' } as const;
    provider.commitResult = (sha) =>
      Promise.reject(new RepoProviderError('no such', kinds[sha as keyof typeof kinds]));
    for (const sha of ['f1', 'f1', 'f2', 'f2']) {
      await expect(store.fullSha(sha)).rejects.toThrow('no such');
    }
    expect(provider.getCommitCalls).toEqual(['c1', 'f1', 'f2']);

    await store.loadRepo(slug, undefined, { force: true }); // it may have come since
    await expect(store.fullSha('f1')).rejects.toThrow('no such');
    expect(provider.getCommitCalls).toEqual(['c1', 'f1', 'f2', 'f1']);
  });

  it('asks for a commit again when that has failed', async () => {
    await store.loadRepo(slug);
    provider.commitResult = () => Promise.reject(new RepoProviderError('offline', 'network'));
    await expect(store.fullSha('c1c1')).rejects.toThrow('offline');
    provider.commitResult = (sha) => Promise.resolve(commit(sha));
    expect(await store.fullSha('c1c1')).toBe('c1c1');
  });

  describe('lastTouch', () => {
    it('returns the most recent commit touching a path before a ref', async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () => Promise.resolve([commit('g1')]);

      const result = await store.lastTouch('docs/renamed-from.md', 'parent');

      expect(result?.sha).toBe('g1');
      expect(provider.listCommitsCalls.at(-1)).toEqual({
        ref: 'parent',
        path: 'docs/renamed-from.md',
        perPage: 30,
      });
    });

    it('keeps what is known of a commit: a listing can lack the parents', async () => {
      await store.loadRepo(slug);
      provider.commitResult = () => Promise.resolve(commit('g1', ['g0']));
      provider.listCommitsResult = () => Promise.resolve([commit('g1')]);
      await store.loadDiff('README.md', 'g1');
      await store.lastTouch('docs/old.md', 'parent');
      await store.loadDiff('docs/old.md', 'g1');

      expect(provider.getCommitCalls).toEqual(['g1']);
    });

    it('is no matter of the next repository when that is loaded meanwhile', async () => {
      await store.loadRepo(slug);
      const late = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => late.promise;
      const last = store.lastTouch('README.md', 'g1');
      await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
      late.resolve([commit('g1')]);
      await last;

      await store.openFile('README.md', 'g1');
      expect(store.viewAtCommit()).toBeNull();
    });

    it('is not asked for again there because it was refused here', async () => {
      await store.loadRepo(slug);
      const late = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => late.promise;
      const last = store.lastTouch('README.md', 'g1');
      await store.loadRepo({ provider: 'github', owner: 'other', repo: 'repo' });
      provider.listCommitsResult = () => Promise.resolve([commit('g1')]);
      await store.lastTouch('README.md', 'g1');
      const { length } = provider.listCommitsCalls;

      late.reject(new Error('too late'));
      await last;
      await store.lastTouch('README.md', 'g1');
      expect(provider.listCommitsCalls).toHaveLength(length);
    });

    it('resolves null when nothing touched the path', async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () => Promise.resolve([]);

      await expect(store.lastTouch('nope.md', 'parent')).resolves.toBeNull();
    });

    it('takes the current version from the listing at hand', async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () => Promise.resolve([commit('c2'), commit('c1')]);
      await store.loadHistory('README.md');
      const asked = provider.listCommitsCalls.length;

      expect((await store.lastTouch('README.md', 'main'))?.sha).toBe('c2');
      expect(provider.listCommitsCalls).toHaveLength(asked);
    });

    it('rejects when it could not look, and looks again when asked again', async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () =>
        Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
      await expect(store.lastTouch('README.md', 'parent')).rejects.toThrow('limit reached');

      provider.listCommitsResult = () => Promise.resolve([commit('g1')]);
      expect((await store.lastTouch('README.md', 'parent'))?.sha).toBe('g1');
    });

    it('leaves it to a provider that lists what all branches did', async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () => Promise.resolve([commit('side'), commit('c1')]);
      provider.lastChange = () => Promise.resolve(commit('c1'));
      await store.loadHistory('README.md');

      expect((await store.lastTouch('README.md', 'main'))?.sha).toBe('c1');
    });
  });

  describe('folder ownership (computeFolderOwnership)', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    it("aggregates authorship across the folder's files", async () => {
      // A single-commit history attributes every line to that commit's author.
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);

      await store.computeFolderOwnership('');

      const state = store.folderOwnership();
      expect(state?.status).toBe('ready');
      expect(state?.path).toBe('');
      // Two files under the root (README.md and the nested src/deep/main.ts).
      expect(state?.filesTotal).toBe(2);
      expect(state?.filesScanned).toBe(2);
      expect(state?.matchedTotal).toBe(2);
      expect(state?.capped).toBe(false);
      // Largest first: src/deep/main.ts (size 10) before README.md (size 5).
      expect(state?.files).toEqual(['src/deep/main.ts', 'README.md']);
      expect(state?.summary.attributedLines).toBe(2); // one content line per file
      expect(state?.summary.authors).toEqual([
        expect.objectContaining({ name: 'Ada', lines: 2, share: 1 }),
      ]);
      expect(state?.summary.busFactor).toBe(1);
    });

    it("waits for a file's blame that is already running instead of taking its partial state", async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c2'), commit('c1')]);
      provider.fileResult = (entry) => {
        const content = entry.path === 'README.md' ? 'A\nB\n' : 'x\n';
        return Promise.resolve({
          kind: 'text',
          path: entry.path,
          sha: entry.sha,
          size: content.length,
          text: content,
        });
      };
      let releaseOlder!: () => void;
      const olderReadme = new Promise<void>((resolve) => (releaseOlder = resolve));
      provider.fileAtRefResult = async (path, ref) => {
        if (path === 'README.md' && ref === 'c1') await olderReadme;
        const content = path === 'README.md' ? (ref === 'c1' ? 'A\n' : 'A\nB\n') : 'x\n';
        return { kind: 'text', path, sha: `blob-${ref}`, size: content.length, text: content };
      };

      // The open file's blame starts first and is still walking when the
      // folder scan reaches the same file.
      const ownBlame = store.loadBlame('README.md');
      const scan = store.computeFolderOwnership('');
      await new Promise((resolve) => setTimeout(resolve));
      releaseOlder();
      await Promise.all([ownBlame, scan]);

      const state = store.folderOwnership();
      expect(state?.status).toBe('ready');
      // README's two lines and main.ts's one, every one attributed.
      expect(state?.summary.attributedLines).toBe(3);
    });

    it('scans every file uncapped when asked to load all', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);

      await store.computeFolderOwnership('', { all: true });

      const state = store.folderOwnership();
      expect(state?.status).toBe('ready');
      expect(state?.capped).toBe(false);
      expect(state?.filesScanned).toBe(state?.matchedTotal);
      expect(state?.files).toEqual(['src/deep/main.ts', 'README.md']);
    });

    it('stops at a file it cannot read, and does not count it', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.fileResult = (entry) =>
        entry.path === 'README.md'
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : Promise.resolve({ kind: 'text', path: entry.path, sha: 's', size: 2, text: 'x\n' });

      await store.computeFolderOwnership('');

      expect(store.folderOwnership()).toMatchObject({
        status: 'error',
        message: 'limit reached',
        filesScanned: 1,
        filesTotal: 2,
      });
      expect(store.folderOwnership()?.summary.attributedLines).toBe(1);
    });

    it('passes over a listed file that is not there, such as a submodule', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      const { fileResult } = provider;
      provider.fileResult = (entry, ref) =>
        entry.path === 'README.md'
          ? Promise.reject(new RepoProviderError('File was not found.', 'not-found'))
          : fileResult(entry, ref);

      await store.computeFolderOwnership('');

      expect(store.folderOwnership()).toMatchObject({ status: 'ready', filesScanned: 2 });
      expect(store.folderOwnership()?.summary.attributedLines).toBe(1);

      // Should it turn up after all, it is read the next time.
      provider.fileResult = fileResult;
      await store.computeFolderOwnership('');
      expect(store.folderOwnership()?.summary.attributedLines).toBe(2);
    });

    it('stops at a file whose older versions it cannot read, annotated before or not', async () => {
      const newer = Array.from({ length: 30 }, (_, i) => `n${i + 1}`); // one page
      const all = inLine(...newer, 'oldest');
      provider.listCommitsResult = ({ page = 1 }) =>
        Promise.resolve(all.slice((page - 1) * 30, page * 30));
      const { fileAtRefResult } = provider;
      provider.fileAtRefResult = (path, ref) =>
        ref === 'oldest'
          ? Promise.reject(new RepoProviderError('limit reached', 'rate-limited'))
          : fileAtRefResult(path, 'any');
      provider.fileResult = (entry) => fileAtRefResult(entry.path, 'any');
      for (const path of ['README.md', 'src/deep/main.ts']) {
        await store.openFile(path);
        await store.loadHistory(path);
        await store.loadBlame(path);
        expect(store.selectedBlame()).toMatchObject({ status: 'error', message: 'limit reached' });
      }

      expect(store.folderOwnershipFromCache('')).toBeNull();
      await store.computeFolderOwnership('');
      expect(store.folderOwnership()).toMatchObject({ status: 'error', message: 'limit reached' });
    });

    it('scans recursively under a subfolder', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);

      await store.computeFolderOwnership('src');

      const state = store.folderOwnership();
      expect(state?.status).toBe('ready');
      expect(state?.filesTotal).toBe(1); // only the nested src/deep/main.ts
      expect(state?.summary.attributedLines).toBe(1);
    });

    it('primes every path history once before blaming the files', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);

      await store.computeFolderOwnership('');

      // One bulk precompute for the active ref, instead of a per-file walk storm.
      expect(provider.primeHistoriesCalls).toEqual(['main']);
      expect(store.folderOwnership()?.status).toBe('ready');
    });

    it.each([
      ['after every file that takes a while', 1000, [1, 2, 3, 4, 5, 6]],
      ['only now and then else, for that takes adding up all lines', 10, [1, 1, 1, 1, 1, 1]],
    ])('shows how far it is %s', async (_, duration, shown) => {
      provider.treeResult = async () => ({
        entries: Array.from({ length: 12 }, (_, i) => ({ ...entries[3], path: `${i}.md` })),
        truncated: false,
      });
      let clock = 1_000_000;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const seen: (number | undefined)[] = [];
      provider.fileResult = async ({ path }) => {
        seen.push(store.folderOwnership()?.filesScanned);
        clock += duration;
        return { kind: 'text', path, sha: 'same', size: 5, text: 'same\n' };
      };
      await store.loadRepo(slug, undefined, { force: true });
      await store.computeFolderOwnership('');

      expect(seen.slice(6)).toEqual(shown); // six at a time
      expect(store.folderOwnership()).toMatchObject({ status: 'ready', filesScanned: 12 });
      now.mockRestore();
    });

    it('cancels an in-flight scan when cleared', async () => {
      const pending = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => pending.promise;

      const scan = store.computeFolderOwnership('');
      expect(store.folderOwnership()?.status).toBe('computing');

      store.clearFolderOwnership();
      pending.resolve([commit('c1')]);
      await scan;

      expect(store.folderOwnership()).toBeNull();
    });

    it.each([
      ['no version more, once cleared,', false, 1],
      ['the versions that the open file still needs', true, 29],
    ])('asks for %s', async (_, open, versions) => {
      serveLongPast(provider);
      const same = (path: string): Promise<RepoFile> =>
        Promise.resolve({ kind: 'text', path, sha: 'same', size: 5, text: 'same\n' });
      provider.fileResult = ({ path }) => same(path);
      const version = deferred<void>();
      provider.fileAtRefResult = async (path) => {
        await version.promise;
        return same(path);
      };
      const scan = store.computeFolderOwnership('src/deep');
      await vi.waitFor(() => expect(provider.fileAtRefCalls).toHaveLength(1));
      const blame = open ? store.loadBlame('src/deep/main.ts') : null;
      store.clearFolderOwnership();
      version.resolve();
      await Promise.all([scan, blame]);

      expect(provider.fileAtRefCalls).toHaveLength(versions);
    });

    it('folds the folder chart from cached blame, with no scan and no requests', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);

      // Nothing blamed yet: the chart cannot be shown for free.
      expect(store.folderOwnershipFromCache('')).toBeNull();

      // Blaming one of the two root files is not enough on its own.
      await store.loadBlame('src/deep/main.ts', null);
      expect(store.folderOwnershipFromCache('')).toBeNull();

      // Once every file the scan would cover is blamed, the summary is ready —
      // built purely from cache, marked so the panel knows it wasn't scanned.
      await store.loadBlame('README.md', null);
      const cached = store.folderOwnershipFromCache('');
      expect(cached?.status).toBe('ready');
      expect(cached?.fromCache).toBe(true);
      expect(cached?.filesScanned).toBe(2);
      expect(cached?.summary.authors).toEqual([
        expect.objectContaining({ name: 'Ada', lines: 2, share: 1 }),
      ]);

      // It read the blame cache only — no extra commit/file scan was kicked off.
      expect(store.folderOwnership()).toBeNull();
    });
  });

  describe('branch graph (loadBranchGraph)', () => {
    /** listCommits stub answering per requested ref/page. */
    function answer(pages: Record<string, CommitInfo[][]>): void {
      provider.listCommitsResult = () => {
        const options = provider.listCommitsCalls.at(-1)!;
        const branch = pages[options.ref ?? ''] ?? [];
        return Promise.resolve(branch[(options.page ?? 1) - 1] ?? []);
      };
    }

    it('loads one page of the viewed ref and records its tip', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m2', ['m1']), commit('m1')]] });

      await store.loadBranchGraph();

      const graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.map((c) => c.sha)).toEqual(['m2', 'm1']);
      expect([...graph.heads.entries()]).toEqual([['main', 'm2']]);
      expect(graph.hasMore).toBe(false);
      expect(provider.listCommitsCalls).toEqual([{ ref: 'main', perPage: 100 }]);
    });

    it('no-ops when a graph is already loaded', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph();
      await store.loadBranchGraph();

      expect(provider.listCommitsCalls.length).toBe(1);
    });

    it('reports more history when a full page arrives, and pages it in', async () => {
      await store.loadRepo(slug);
      const first = Array.from({ length: 100 }, (_, i) =>
        commit(`m${100 - i}`, 100 - i > 1 ? [`m${100 - i - 1}`] : []),
      );
      answer({ main: [first], m100: [first, [commit('m0')]] });

      await store.loadBranchGraph();
      let graph = store.branchGraph();
      expect(graph?.status === 'ready' && graph.hasMore).toBe(true);

      await store.loadMoreBranchGraph();
      graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.length).toBe(101);
      expect(graph.hasMore).toBe(false);
      // From the same commit as before, whatever was pushed meanwhile.
      expect(provider.listCommitsCalls.at(-1)).toEqual({ ref: 'm100', perPage: 100, page: 2 });
    });

    it('merges an added branch into one deduped DAG', async () => {
      await store.loadRepo(slug);
      answer({
        main: [[commit('m2', ['m1']), commit('m1')]],
        dev: [[commit('d1', ['m1']), commit('m1')]],
      });

      await store.loadBranchGraph();
      await store.addGraphBranches(['dev']);

      const graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.map((c) => c.sha).sort()).toEqual(['d1', 'm1', 'm2']);
      expect([...graph.heads.entries()]).toEqual([
        ['main', 'm2'],
        ['dev', 'd1'],
      ]);
    });

    it('adds several branches in one load cycle, skipping loaded ones', async () => {
      await store.loadRepo(slug);
      answer({
        main: [[commit('m1')]],
        dev: [[commit('d1', ['m1']), commit('m1')]],
        feat: [[commit('f1', ['m1']), commit('m1')]],
      });

      await store.loadBranchGraph();
      const before = provider.listCommitsCalls.length;
      await store.addGraphBranches(['main', 'dev', 'feat']);

      const graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.map((c) => c.sha).sort()).toEqual(['d1', 'f1', 'm1']);
      expect([...graph.heads.keys()]).toEqual(['main', 'dev', 'feat']);
      // 'main' was already loaded — only the two new branches cost a request.
      expect(provider.listCommitsCalls.length).toBe(before + 2);
    });

    it('remembers which ref first brought each commit in', async () => {
      await store.loadRepo(slug);
      answer({
        main: [[commit('m2', ['m1']), commit('m1')]],
        dev: [[commit('d1', ['m1']), commit('m1')]],
      });

      await store.loadBranchGraph();
      await store.addGraphBranches(['dev']);

      // 'm1' arrived with the viewed ref's own listing; 'd1' only via dev —
      // navigation leaving the graph must switch the ref for 'd1' alone.
      expect(store.graphCommitRef('m2')).toBe('main');
      expect(store.graphCommitRef('m1')).toBe('main');
      expect(store.graphCommitRef('d1')).toBe('dev');
      expect(store.graphCommitRef('nope')).toBeNull();
    });

    it('keeps the graph usable when an added branch fails', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph();

      provider.listCommitsResult = () => Promise.reject(new RepoProviderError('nope', 'not-found'));
      await store.addGraphBranches(['ghost']);

      const graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.map((c) => c.sha)).toEqual(['m1']);
      expect(graph.message).toContain('ghost');
    });

    it('surfaces a failed initial load and retries on the next call', async () => {
      await store.loadRepo(slug);
      provider.listCommitsResult = () =>
        Promise.reject(new RepoProviderError('rate limited', 'rate-limited'));
      await store.loadBranchGraph();
      expect(store.branchGraph()).toEqual({ status: 'error', message: 'rate limited' });

      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph();
      expect(store.branchGraph()?.status).toBe('ready');
    });

    it('is dropped when another ref is loaded', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph();
      expect(store.branchGraph()).not.toBeNull();

      await store.loadRepo(slug, 'dev');
      expect(store.branchGraph()).toBeNull();
      expect(store.graphCommitRef('m1')).toBeNull();
    });

    it('sizes every commit, merges included', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m', ['c2', 'f2']), commit('c2', ['c1']), commit('c1')]] });
      await store.loadBranchGraph();
      provider.commitFilesResult = (sha) =>
        Promise.resolve([{ path: `${sha}.ts`, status: 'modified', additions: 5, deletions: 2 }]);

      await store.loadGraphSizes();

      const sizes = store.graphSizes();
      expect(sizes?.status).toBe('ready');
      expect(sizes?.sizes.get('c2')).toEqual({ additions: 5, deletions: 2, files: 1 });
      expect(sizes?.sizes.get('c1')).toEqual({ additions: 5, deletions: 2, files: 1 });
      // Merges are sized too — the UI gauges them against other merges only.
      expect(sizes?.sizes.get('m')).toEqual({ additions: 5, deletions: 2, files: 1 });
      expect(sizes?.scanned).toBe(3);
    });

    it('sizes only what is still missing on a second run', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('c2', ['c1']), commit('c1')]] });
      await store.loadBranchGraph();
      let fetched: string[] = [];
      provider.commitFilesResult = (sha) => {
        fetched.push(sha);
        return Promise.resolve([{ path: 'a', status: 'modified' }]);
      };

      await store.loadGraphSizes();
      expect(fetched.sort()).toEqual(['c1', 'c2']);

      fetched = [];
      await store.loadGraphSizes();
      expect(fetched).toEqual([]);
      expect(store.graphSizes()?.status).toBe('ready');
    });

    it('stops sizing on a failure but keeps the graph and message', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('c1')]] });
      await store.loadBranchGraph();
      provider.commitFilesResult = () =>
        Promise.reject(new RepoProviderError('rate limited', 'rate-limited'));

      await store.loadGraphSizes();

      const sizes = store.graphSizes();
      expect(sizes?.status).toBe('ready');
      expect(sizes?.message).toBe('rate limited');
      expect(sizes?.sizes.size).toBe(0);
    });

    it('flags a listing without parents and resolves them commit by commit', async () => {
      await store.loadRepo(slug);
      // Azure DevOps style: the bulk listing reports no parents at all.
      answer({ main: [[listed('m2'), listed('m1')]] });
      await store.loadBranchGraph();
      let graph = store.branchGraph();
      expect(graph?.status === 'ready' && graph.commits.map((c) => c.parentShas)).toEqual([
        null,
        null,
      ]);

      provider.commitResult = (sha) => Promise.resolve(commit(sha, sha === 'm2' ? ['m1'] : []));
      await store.resolveGraphParents();

      graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.map((c) => c.parentShas)).toEqual([['m1'], []]);
    });

    it('keeps offering parent resolution while unresolved commits remain', async () => {
      await store.loadRepo(slug);
      // Azure DevOps style: the bulk listing reports no parents anywhere.
      answer({ main: [[listed('m3'), listed('m2'), listed('m1')]] });
      await store.loadBranchGraph();

      // The first resolution run fails part-way: only m3 gets its parents.
      let calls = 0;
      provider.commitResult = (sha) => {
        calls++;
        if (calls > 1) return Promise.reject(new RepoProviderError('rate limited', 'rate-limited'));
        return Promise.resolve(commit(sha, ['m2']));
      };
      await store.resolveGraphParents();

      let graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.map((c) => c.parentShas)).toEqual([['m2'], null, null]);
      expect(graph.message).toBe('rate limited');

      // The next run finishes the job; m1 turns out to be a genuine root.
      provider.commitResult = (sha) => Promise.resolve(commit(sha, sha === 'm1' ? [] : ['m1']));
      await store.resolveGraphParents();
      graph = store.branchGraph();
      expect(graph?.status).toBe('ready');
      if (graph?.status !== 'ready') return;
      expect(graph.commits.at(-1)?.parentShas).toEqual([]);

      // No commit is fetched again.
      const fetches = provider.getCommitCalls.length;
      await store.resolveGraphParents();
      expect(provider.getCommitCalls.length).toBe(fetches);
    });

    it('loads tags grouped by target commit, alongside the graph', async () => {
      await store.loadRepo(slug);
      provider.listTagsResult = () =>
        Promise.resolve({
          tags: [
            { name: 'v1.0.0', sha: 'm1' },
            { name: 'stable', sha: 'm1' },
            { name: 'v1.1.0', sha: 'm2' },
          ],
          truncated: false,
        });

      await store.loadGraphTags();

      const tags = store.graphTags();
      expect(tags?.status).toBe('ready');
      if (tags?.status !== 'ready') return;
      expect(tags.bySha.get('m1')).toEqual(['v1.0.0', 'stable']);
      expect(tags.bySha.get('m2')).toEqual(['v1.1.0']);

      // A repeated request is served from the loaded state.
      await store.loadGraphTags();
      expect(provider.listTagsCalls).toBe(1);
    });

    it('finishes an in-flight tag load even when a failed graph load is retried', async () => {
      await store.loadRepo(slug);
      const tags = deferred<RepoTagList>();
      provider.listTagsResult = () => tags.promise;
      provider.listCommitsResult = () => Promise.reject(new RepoProviderError('boom', 'network'));

      const tagLoad = store.loadGraphTags(); // in flight while the graph fails
      await store.loadBranchGraph();
      expect(store.branchGraph()?.status).toBe('error');

      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph(); // the retry bumps the graph run

      tags.resolve({ tags: [{ name: 'v1', sha: 'm1' }], truncated: false });
      await tagLoad;

      // The tag state must not be stranded at 'loading' by the graph retry.
      const state = store.graphTags();
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.bySha.get('m1')).toEqual(['v1']);
    });

    it('surfaces a failed tag listing and retries on the next call', async () => {
      await store.loadRepo(slug);
      provider.listTagsResult = () => Promise.reject(new RepoProviderError('nope', 'network'));
      await store.loadGraphTags();
      expect(store.graphTags()).toEqual({ status: 'error', message: 'nope' });

      provider.listTagsResult = () => Promise.resolve({ tags: [], truncated: false });
      await store.loadGraphTags();
      expect(store.graphTags()?.status).toBe('ready');
    });

    it('loads a selected commit’s changed files once and caches them', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph();
      let fetches = 0;
      provider.commitFilesResult = (sha) => {
        fetches++;
        return Promise.resolve([
          { path: `${sha}.ts`, status: 'modified', additions: 3, deletions: 1 },
        ]);
      };

      await store.loadGraphCommitFiles('m1');

      const state = store.graphCommitFiles().get('m1');
      expect(state?.status).toBe('ready');
      if (state?.status !== 'ready') return;
      expect(state.files).toEqual([
        { path: 'm1.ts', status: 'modified', additions: 3, deletions: 1 },
      ]);

      await store.loadGraphCommitFiles('m1');
      expect(fetches).toBe(1);
    });

    it('resolves one commit’s file entry for a path, null when absent', async () => {
      await store.loadRepo(slug);
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'new.ts', status: 'renamed', previousPath: 'old.ts' },
          { path: 'other.ts', status: 'modified' },
        ]);

      await expect(store.commitFileChange('new.ts', 'e1')).resolves.toEqual({
        path: 'new.ts',
        status: 'renamed',
        previousPath: 'old.ts',
      });
      await expect(store.commitFileChange('gone.ts', 'e1')).resolves.toBeNull();

      provider.commitFilesResult = () =>
        Promise.reject(new RepoProviderError('rate limited', 'rate-limited'));
      await expect(store.commitFileChange('new.ts', 'e2')).rejects.toThrow('rate limited');
    });

    it('surfaces a failed file listing per commit and retries', async () => {
      await store.loadRepo(slug);
      answer({ main: [[commit('m1')]] });
      await store.loadBranchGraph();
      provider.commitFilesResult = () =>
        Promise.reject(new RepoProviderError('rate limited', 'rate-limited'));

      await store.loadGraphCommitFiles('m1');
      expect(store.graphCommitFiles().get('m1')).toEqual({
        status: 'error',
        message: 'rate limited',
      });

      provider.commitFilesResult = () => Promise.resolve([]);
      await store.loadGraphCommitFiles('m1');
      expect(store.graphCommitFiles().get('m1')?.status).toBe('ready');
    });
  });

  describe('co-change (computeCoChange)', () => {
    beforeEach(async () => {
      await store.loadRepo(slug);
    });

    /** Serves `all` in provider-realistic pages honoring the requested perPage/page. */
    const pagedCommits = (all: readonly CommitInfo[]) => () => {
      const { perPage = 30, page = 1 } = provider.listCommitsCalls.at(-1)!;
      return Promise.resolve(all.slice((page - 1) * perPage, page * perPage));
    };

    /** Answers a listing by the path and ref asked for (`path@ref`, `@ref` without a path). */
    const historyOf = (listings: Record<string, readonly CommitInfo[]>) => () => {
      const { path = '', ref, page = 1 } = provider.listCommitsCalls.at(-1)!;
      return Promise.resolve(page > 1 ? [] : [...(listings[`${path}@${ref}`] ?? [])]);
    };

    /** Serves each commit's changed files; a move is written `old > new`. */
    const changing = (files: Record<string, readonly string[]>) => (sha: string) =>
      Promise.resolve(
        (files[sha] ?? []).map((text): CommitFileChange => {
          const [from, to] = text.split(' > ');
          return to
            ? { path: to, previousPath: from, status: 'renamed' }
            : { path: from, status: 'modified' };
        }),
      );

    it('walks recent commits and couples files that change together', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([commit('c1'), commit('c2'), commit('c3')]);
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c3'
            ? [
                { path: 'a.ts', status: 'modified' },
                { path: 'c.ts', status: 'modified' },
              ]
            : [
                { path: 'a.ts', status: 'modified' },
                { path: 'b.ts', status: 'modified' },
              ],
        );

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('ready');
      expect(state?.history.scope).toMatchObject({
        limit: 75,
        complete: true,
        commits: 3,
        counted: 3,
      });
      // a.ts↔b.ts in c1 & c2 (support 2); a.ts↔c.ts only once (dropped).
      expect(state?.result.pairs.map((p) => `${p.a}-${p.b}`)).toEqual(['a.ts-b.ts']);
      // The same walk ranks hotspots: a.ts changed in all 3 commits.
      expect(state?.hotspots[0]?.path).toBe('a.ts');
      expect(state?.hotspots[0]?.metric.revisions).toBe(3);
      // The commits themselves ride along, for what the view computes on top.
      expect(state?.history.commits.map((c) => c.sha)).toEqual(['c1', 'c2', 'c3']);
    });

    it('ends in an error when the commits were read but evaluating them fails', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);
      provider.commitFilesResult = () => Promise.resolve([{ path: 'a.ts', status: 'modified' }]);
      const run = vi
        .spyOn(TestBed.inject(AnalysisRunner), 'run')
        .mockRejectedValue(new TypeError('x is undefined'));

      await store.computeCoChange();

      expect(store.coChange()).toMatchObject({
        status: 'error',
        message: 'The analysis failed: x is undefined',
      });

      run.mockRestore();
      await store.computeCoChange();
      expect(store.coChange()?.status).toBe('ready');
    });

    it('passes over merge commits instead of counting the merged changes twice', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([commit('merge', ['c2', 'side']), commit('side', ['c2']), commit('c2')]);
      const fetched: string[] = [];
      provider.commitFilesResult = (sha) => {
        fetched.push(sha);
        // A merge's file list is the merged branch's diff against main.
        return Promise.resolve([
          { path: 'README.md', status: 'modified' },
          { path: 'src/deep/main.ts', status: 'modified' },
        ]);
      };

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('ready');
      expect(fetched).not.toContain('merge');
      expect(state?.hotspots.map((h) => [h.path, h.metric.revisions])).toEqual([
        ['README.md', 2],
        ['src/deep/main.ts', 2],
      ]);
      expect(state?.history.scope).toMatchObject({ commits: 2, mergesSkipped: 1 });
    });

    it('counts the merges among the commits it read, not those beyond the cap', async () => {
      // Every other commit is a merge: 75 others are read from 149 listed commits.
      provider.listCommitsResult = pagedCommits(
        Array.from({ length: 400 }, (_, i) =>
          i % 2 ? commit(`m${i}`, [`c${i + 1}`, 'side']) : commit(`c${i}`, [`m${i + 1}`]),
        ),
      );

      await store.computeCoChange();

      expect(store.coChange()?.history.scope).toMatchObject({
        commits: 75,
        mergesSkipped: 74,
        complete: false,
      });
    });

    it('excludes generated/vendored files from the metrics', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'src/deep/main.ts', status: 'modified' }, // a real, in-tree source file
          { path: 'package-lock.json', status: 'modified' },
          { path: 'dist/bundle.js', status: 'modified' },
        ]);

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('ready');
      // Only the authored source file survives into the metrics…
      expect(state?.hotspots.map((h) => h.path)).toEqual(['src/deep/main.ts']);
      expect(state?.knowledge.files.map((f) => f.path)).toEqual(['src/deep/main.ts']);
      // …and the two generated files are reported as held out.
      expect(state?.history.scope.generatedFiles).toBe(2);
    });

    it('excludes generated/vendored files from the deletion tally', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'src/deep/main.ts', status: 'modified', deletions: 5 },
          { path: 'package-lock.json', status: 'modified', deletions: 900 },
          { path: 'dist/bundle.js', status: 'removed', deletions: 4000 },
        ]);

      await store.computeCoChange();

      // Only the real source file's removed lines count toward the eliminator
      // tally; the lockfile/build-output churn is held out like every metric.
      expect(store.coChange()?.knowledge.authors[0]?.deletions).toBe(5);
    });

    it('keeps partial insights explorable when the walk is blocked mid-way', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([commit('c1'), commit('c2'), commit('c3')]);
      provider.commitFilesResult = (sha) =>
        sha === 'c3'
          ? Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'))
          : Promise.resolve([
              { path: 'a.ts', status: 'modified' },
              { path: 'b.ts', status: 'modified' },
            ]);

      await store.computeCoChange();

      const state = store.coChange();
      // A blocking error is avoided: the partial results are published instead.
      expect(state?.status).toBe('ready');
      expect(state?.incomplete).toContain('rate limit');
      // The two commits that loaded, flagged as not being everything.
      expect(state?.history.scope).toMatchObject({ commits: 2, complete: false });
    });

    it('still surfaces a blocking error when nothing was gathered before the block', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.commitFilesResult = () =>
        Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'));

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('error');
      expect(state?.incomplete).toBeUndefined();
    });

    it('keeps the finished overview when "Load all" does not get anywhere', async () => {
      provider.listCommitsResult = pagedCommits(
        Array.from({ length: 80 }, (_, i) => commit(`a${i}`)),
      );
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/app.ts', status: 'modified' }]);
      await store.computeCoChange();
      const { hotspots } = store.coChange()!;

      provider.listCommitsResult = () =>
        Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));
      await store.computeCoChange({ all: true });

      const state = store.coChange()!;
      expect(state).toMatchObject({ status: 'ready', incomplete: 'limit reached', hotspots });
      expect(state.history.scope).toMatchObject({ commits: 75, limit: 75 });
    });

    it('counts files that are missing from a truncated listing as knowledge', async () => {
      provider.treeResult = () => Promise.resolve({ entries, truncated: true });
      await store.loadRepo(slug, 'dev');
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'z/last.ts', status: 'modified' }]);

      await store.computeCoChange();

      expect(store.coChange()!.knowledge.files.map((file) => file.path)).toEqual(['z/last.ts']);
    });

    it('reports a walk complete when history is exhausted exactly at the cap', async () => {
      // 75 commits (= CO_CHANGE_COMMIT_CAP) in total: the walk's final page
      // comes back short, marking the end of history, so the result must not
      // be partial even though it ends exactly at the cap.
      provider.listCommitsResult = pagedCommits(
        Array.from({ length: 75 }, (_, i) => commit(`a${i}`)),
      );
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/app.ts', status: 'modified' }]);

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('ready');
      expect(state?.history.scope).toMatchObject({ commits: 75, complete: true });
    });

    it('stays partial when the cap stops partway through a short final page', async () => {
      // 80 commits, cap 75: the last page is short (end of history in sight),
      // but the cap halts the walk with 5 of its commits unread — so the
      // result is still partial despite the short page.
      provider.listCommitsResult = pagedCommits(
        Array.from({ length: 80 }, (_, i) => commit(`a${i}`)),
      );
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/app.ts', status: 'modified' }]);

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('ready');
      expect(state?.history.scope).toMatchObject({ commits: 75, complete: false });
    });

    it('reports a walk partial when it stops at the cap with history remaining', async () => {
      // Every page is full, so the walk fills the cap without ever seeing the end.
      provider.listCommitsResult = () => {
        const { perPage = 30, page = 1 } = provider.listCommitsCalls.at(-1)!;
        return Promise.resolve(Array.from({ length: perPage }, (_, i) => commit(`p${page}c${i}`)));
      };
      provider.commitFilesResult = () =>
        Promise.resolve([{ path: 'src/app.ts', status: 'modified' }]);

      await store.computeCoChange();

      const state = store.coChange();
      expect(state?.status).toBe('ready');
      expect(state?.history.scope).toMatchObject({ commits: 75, complete: false });
    });

    it('drops files deleted from the current tree from the knowledge risk', async () => {
      // src/deep/main.ts is in the tree; src/gone.ts is not (deleted in this branch).
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'src/deep/main.ts', status: 'modified' },
          { path: 'src/gone.ts', status: 'modified' },
        ]);

      await store.computeCoChange();

      const paths = store.coChange()?.knowledge.files.map((f) => f.path);
      expect(paths).toContain('src/deep/main.ts');
      expect(paths).not.toContain('src/gone.ts');
    });

    it('surfaces related files for the selected file', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'README.md', status: 'modified' },
          { path: 'src/deep/main.ts', status: 'modified' },
        ]);

      await store.openFile('README.md');
      await store.computeCoChange();

      expect(store.selectedRelated().map((r) => r.path)).toEqual(['src/deep/main.ts']);
    });

    it('cancels an in-flight walk when cleared', async () => {
      const pending = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => pending.promise;

      const walk = store.computeCoChange();
      expect(store.coChange()?.status).toBe('computing');
      await vi.waitFor(() => expect(provider.listCommitsCalls).toHaveLength(1));

      store.clearCoChange();
      pending.resolve([commit('c1')]);
      await walk;

      expect(store.coChange()).toBeNull();
    });

    it('does not resurrect state if a cleared walk later rejects', async () => {
      const pending = deferred<CommitInfo[]>();
      provider.listCommitsResult = () => pending.promise;

      const walk = store.computeCoChange();
      await vi.waitFor(() => expect(provider.listCommitsCalls).toHaveLength(1));
      store.clearCoChange();
      pending.reject(new RepoProviderError('boom', 'network'));
      await walk;

      expect(store.coChange()).toBeNull();
    });

    it('walks the full history when asked to load all commits', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.commitFilesResult = () => Promise.resolve([{ path: 'a.ts', status: 'modified' }]);

      await store.computeCoChange({ all: true });

      expect(store.coChange()?.history.scope).toMatchObject({ limit: null, complete: true });
      expect(store.coChange()?.status).toBe('ready');
    });

    it('focuses a single file’s full history, keeping low-support couplings', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1'), commit('c2')]);
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c2'
            ? [
                { path: 'README.md', status: 'modified' },
                { path: 'rare.ts', status: 'modified' },
              ]
            : [
                { path: 'README.md', status: 'modified' },
                { path: 'src/deep/main.ts', status: 'modified' },
              ],
        );

      await store.computeCoChangeFor('README.md');

      // The file filter publishes to its own signal, not the repo-wide overview.
      const state = store.coupleFocus();
      expect(state?.history.scope.focus).toBe('README.md');
      expect(state?.status).toBe('ready');
      // minSupport 1 in focus mode, so even the single co-change is kept.
      const partners = state!.result.pairs
        .filter((p) => p.a === 'README.md' || p.b === 'README.md')
        .map((p) => (p.a === 'README.md' ? p.b : p.a))
        .sort();
      expect(partners).toEqual(['rare.ts', 'src/deep/main.ts']);
    });

    it('says why the filter for a file has failed, instead of showing the one before', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      await store.computeCoChangeFor('README.md');
      provider.listCommitsResult = () =>
        Promise.reject(new RepoProviderError('limit reached', 'rate-limited'));

      await store.computeCoChangeFor('src/deep/main.ts');

      expect(store.coupleFocus()).toMatchObject({ status: 'error', message: 'limit reached' });
      expect(store.coupleFocus()?.history.scope.focus).toBe('src/deep/main.ts');
    });

    it('keeps the overview when a file filter is applied and then cleared', async () => {
      provider.listCommitsResult = () => Promise.resolve([commit('c1')]);
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'README.md', status: 'modified' },
          { path: 'src/deep/main.ts', status: 'modified' },
        ]);

      await store.computeCoChange();
      expect(store.coChange()?.status).toBe('ready');

      await store.computeCoChangeFor('README.md');
      // The filter is set; the repo-wide overview survives alongside it.
      expect(store.coupleFocus()?.history.scope.focus).toBe('README.md');
      expect(store.coChange()?.status).toBe('ready');

      store.clearCoupleFocus();
      // Only the filter is dropped — the overview is still there.
      expect(store.coupleFocus()).toBeNull();
      expect(store.coChange()?.status).toBe('ready');
    });

    describe('renamed files', () => {
      it('counts the changes from before a rename for the file of today', async () => {
        provider.listCommitsResult = () =>
          Promise.resolve([commit('c3', ['c2']), commit('c2', ['c1']), commit('c1')]);
        provider.commitFilesResult = changing({
          c3: ['src/deep/main.ts', 'README.md'],
          c2: ['src/main.ts > src/deep/main.ts'],
          c1: ['src/main.ts', 'README.md'],
        });

        await store.computeCoChange();

        const { hotspots, result, knowledge } = store.coChange()!;
        expect(hotspots.map((h) => [h.path, h.metric.revisions])).toEqual([
          ['src/deep/main.ts', 3],
          ['README.md', 2],
        ]);
        expect(result.pairs).toMatchObject([{ a: 'README.md', b: 'src/deep/main.ts', support: 2 }]);
        // Its earlier authorship is not dropped as that of a deleted file.
        expect(knowledge.files.map((f) => f.path)).toContain('src/deep/main.ts');
      });

      it('follows the file it is about to where it was before', async () => {
        provider.listCommitsResult = historyOf({
          // git lists a path's own history only, so it ends at the rename.
          'src/deep/main.ts@main': [commit('c4', ['c3']), commit('c3', ['c2'])],
          'src/main.ts@c2': [commit('c2', ['c1']), commit('c1')],
        });
        provider.commitFilesResult = changing({
          c4: ['src/deep/main.ts', 'README.md'],
          c3: ['src/main.ts > src/deep/main.ts'],
          c2: ['src/main.ts', 'README.md'],
          c1: ['src/main.ts', 'README.md'],
        });

        await store.computeCoChangeFor('src/deep/main.ts');

        const { history, result } = store.coupleFocus()!;
        expect(history.commits.map((c) => c.sha)).toEqual(['c4', 'c3', 'c2', 'c1']);
        expect(history.scope).toMatchObject({ commits: 4, complete: true });
        expect(relatedFiles(result, 'src/deep/main.ts')).toEqual([
          { path: 'README.md', support: 3, confidence: 3 / 4 },
        ]);
      });

      it('does not take up a listing again where a rename has cut it short', async () => {
        // Another file had the path before: what it did is not this file's history.
        provider.listCommitsResult = historyOf({
          'src/deep/main.ts@main': [
            commit('c3', ['c2']),
            commit('merge', ['c2', 'side']),
            commit('c0'),
          ],
          'src/main.ts@c2': [commit('c2', ['c0'])],
        });
        provider.commitFilesResult = changing({
          c3: ['src/main.ts > src/deep/main.ts'],
          c2: ['src/main.ts'],
          c0: ['src/deep/main.ts'],
        });

        await store.computeCoChangeFor('src/deep/main.ts');

        const { commits, scope } = store.coupleFocus()!.history;
        expect(commits.map((c) => c.sha)).toEqual(['c3', 'c2']);
        expect(scope).toMatchObject({ mergesSkipped: 0, complete: true });
      });

      it('does not learn where a file went from a change that was only looked at', async () => {
        // util.ts became text.ts, came back, changed with README.md, and moved again.
        const dated = (sha: string, day: number): FullCommit => ({
          ...commit(sha, ['parent']),
          authoredAt: `2026-01-0${day}T00:00:00Z`,
        });
        const [first, along, second] = [dated('c1', 1), dated('c2', 2), dated('c3', 3)];
        provider.commitResult = () => Promise.resolve(first);
        provider.listCommitsResult = historyOf({
          'README.md@main': [along],
          'util.ts@main': [second, along, first],
        });
        provider.commitFilesResult = changing({
          c1: ['util.ts > text.ts'],
          c2: ['README.md', 'util.ts'],
          c3: ['util.ts > src/deep/main.ts'],
        });
        provider.fileAtRefResult = (path, ref) =>
          path === 'util.ts' && ref === 'c1'
            ? Promise.reject(new RepoProviderError('gone', 'not-found'))
            : Promise.resolve({ kind: 'text', path, sha: ref, size: 1, text: 'x' });
        await store.openFile('util.ts', 'c1');
        await store.loadDiff('util.ts', 'c1');

        await store.computeCoChangeFor('README.md');

        const related = relatedFiles(store.coupleFocus()!.result, 'README.md');
        expect(related.map((file) => file.path)).toEqual(['src/deep/main.ts']);
      });

      it('looks up where a file that changed along has gone', async () => {
        // README.md and old.ts changed together; old.ts moved in a commit of its
        // own, while a parallel branch went on editing it under the old name.
        provider.listCommitsResult = historyOf({
          'README.md@main': [commit('c3', ['c2']), commit('c1')],
          'old.ts@main': [commit('side', ['c1']), commit('c2', ['c1']), commit('c1')],
        });
        provider.commitFilesResult = changing({
          c3: ['README.md', 'src/deep/main.ts'],
          side: ['old.ts'],
          c2: ['old.ts > src/deep/main.ts'],
          c1: ['README.md', 'old.ts'],
        });

        await store.computeCoChangeFor('README.md');

        expect(relatedFiles(store.coupleFocus()!.result, 'README.md')).toEqual([
          { path: 'src/deep/main.ts', support: 2, confidence: 1 },
        ]);
        expect(provider.listCommitsCalls.filter((call) => call.path === 'old.ts')).toHaveLength(1);
      });

      it('does not take a deleted file for the one that had its path before', async () => {
        // Long ago util.ts became text.ts. The util.ts that README.md changed with
        // came later, and has been deleted since in a commit of its own.
        const dated = (sha: string, day: number) => ({
          ...commit(sha),
          authoredAt: `2026-01-0${day}T00:00:00Z`,
        });
        const [gone, both, moved] = [dated('gone', 3), dated('both', 2), dated('moved', 1)];
        provider.listCommitsResult = historyOf({
          '@main': [gone, both, moved],
          'README.md@main': [both],
        });
        provider.commitFilesResult = (sha) =>
          sha === 'gone'
            ? Promise.resolve([{ path: 'util.ts', status: 'removed' }])
            : changing({
                both: ['README.md', 'util.ts'],
                moved: ['util.ts > src/deep/main.ts'],
              })(sha);

        await store.computeCoChange(); // sees all three
        await store.computeCoChangeFor('README.md');

        const partners = relatedFiles(store.coupleFocus()!.result, 'README.md');
        expect(partners.map((r) => r.path)).toEqual(['util.ts']);
        // Its end is known by now, so nothing has to be looked up.
        expect(provider.listCommitsCalls.some((call) => call.path === 'util.ts')).toBe(false);
      });

      it('looks up a rename from before the recent commits as well', async () => {
        // A parallel branch changed the old path after the file had moved on main.
        const recent = Array.from({ length: 74 }, (_, i) => commit(`c${i}`));
        provider.listCommitsResult = historyOf({
          '@main': [...recent, commit('side', ['fork']), commit('move', ['fork']), commit('fork')],
          'old.ts@main': [commit('side', ['fork']), commit('move', ['fork']), commit('fork')],
        });
        provider.commitFilesResult = changing({
          c0: ['src/deep/main.ts'],
          side: ['old.ts'],
          move: ['old.ts > src/deep/main.ts'],
          fork: ['old.ts'],
        });

        await store.computeCoChange();

        const { history, hotspots } = store.coChange()!;
        expect(history.scope).toMatchObject({ limit: 75, commits: 75, complete: false });
        expect(hotspots.map((h) => [h.path, h.metric.revisions])).toEqual([
          ['src/deep/main.ts', 2],
        ]);
      });

      it('asks for no more commits when every file is accounted for', async () => {
        provider.listCommitsResult = () => Promise.resolve([commit('c2', ['c1']), commit('c1')]);
        provider.commitFilesResult = (sha) =>
          Promise.resolve([
            { path: 'gone.ts', status: sha === 'c2' ? 'removed' : 'modified' },
            { path: 'README.md', status: 'modified' },
          ]);

        await store.computeCoChange();

        expect(provider.listCommitsCalls).toHaveLength(1);
      });

      it('leaves such a file under its old name when the lookup fails', async () => {
        const list = historyOf({ 'README.md@main': [commit('c1')] });
        provider.listCommitsResult = () =>
          provider.listCommitsCalls.at(-1)!.path === 'old.ts'
            ? Promise.reject(new RepoProviderError('rate limit exhausted', 'rate-limited'))
            : list();
        provider.commitFilesResult = changing({ c1: ['README.md', 'old.ts'] });

        await store.computeCoChangeFor('README.md');

        const state = store.coupleFocus()!;
        expect(state.status).toBe('ready');
        expect(state.incomplete).toBeUndefined(); // the file's history itself was read whole
        expect(relatedFiles(state.result, 'README.md').map((r) => r.path)).toEqual(['old.ts']);
      });
    });

    describe('people', () => {
      const by = (sha: string, authorName: string, authorEmail: string | null = null) => ({
        ...commit(sha),
        authorName,
        authorEmail,
      });
      const names = (): string[] => store.coChange()!.teamGraph.developers.map((d) => d.name);

      it('lists a person once, whatever their commits call them, and in every tab', async () => {
        provider.listCommitsResult = () =>
          Promise.resolve([by('c3', 'Timon'), by('c2', 'timon'), by('c1', 'Timon')]);
        provider.commitFilesResult = changing({
          c3: ['README.md'],
          c2: ['README.md'],
          c1: ['src/deep/main.ts'],
        });

        await store.computeCoChange();

        const { knowledge, hotspots } = store.coChange()!;
        expect(names()).toEqual(['Timon']);
        expect(knowledge.authors.map((a) => [a.name, a.commits])).toEqual([['Timon', 3]]);
        expect(hotspots.map((h) => h.metric.authors)).toEqual([1, 1]);
      });

      it('follows the .mailmap of the repository', async () => {
        const mailmap: TreeEntry = { path: '.mailmap', name: '.mailmap', kind: 'file', sha: 'mm' };
        provider.treeResult = () =>
          Promise.resolve({ entries: [...entries, mailmap], truncated: false });
        provider.fileResult = (entry) =>
          Promise.resolve({
            kind: 'text',
            path: entry.path,
            sha: entry.sha,
            size: 0,
            text: 'Timon Krebs <timon@x.io> <tsharp@old.io>\n',
          });
        await store.loadRepo({ ...slug, repo: 'mapped' });
        provider.listCommitsResult = () =>
          Promise.resolve([by('c2', 'timon', 'timon@x.io'), by('c1', 'tsharp', 'tsharp@old.io')]);
        provider.commitFilesResult = changing({ c2: ['README.md'], c1: ['README.md'] });

        await store.computeCoChange();

        expect(names()).toEqual(['Timon Krebs']);
        expect(provider.fileCalls).toEqual(['.mailmap']); // once, although everything needs it
      });

      it('asks again for the .mailmap when it could not be read', async () => {
        const mailmap: TreeEntry = { path: '.mailmap', name: '.mailmap', kind: 'file', sha: 'mm' };
        provider.treeResult = () =>
          Promise.resolve({ entries: [...entries, mailmap], truncated: false });
        await store.loadRepo({ ...slug, repo: 'mapped' });
        provider.listCommitsResult = () =>
          Promise.resolve([by('c2', 'timon', 'timon@x.io'), by('c1', 'tsharp', 'tsharp@old.io')]);
        provider.commitFilesResult = changing({ c2: ['README.md'], c1: ['README.md'] });
        const text = 'Timon Krebs <timon@x.io> <tsharp@old.io>\n';

        const answer = provider.fileResult;
        provider.fileResult = () => Promise.reject(new RepoProviderError('offline', 'network'));
        await store.computeCoChange();
        expect(names()).toHaveLength(2);

        provider.fileResult = async (...of) => ({ ...(await answer(...of)), text }) as RepoFile;
        await store.computeCoChange();
        expect(names()).toEqual(['Timon Krebs']);
      });

      it('goes by the whole log of a local repository, however little is analysed', async () => {
        provider.id = 'local';
        await store.loadRepo({ ...slug, provider: 'local' });
        // Only commits from before the 75 analysed ones tie both names to one address.
        const recent = Array.from({ length: 75 }, (_, i) =>
          i % 2 ? by(`c${i}`, 'Timon', 'new@x.io') : by(`c${i}`, 'tsharp', 'old@x.io'),
        );
        const older = Array.from({ length: 5 }, (_, i) => by(`o${i}`, 'Timon', 'old@x.io'));
        provider.listCommitsResult = pagedCommits([...recent, ...older]);
        provider.commitFilesResult = () =>
          Promise.resolve([{ path: 'README.md', status: 'modified' }]);

        await store.computeCoChange();

        expect(store.coChange()!.history.scope.commits).toBe(75);
        expect(names()).toEqual(['Timon']);

        provider.listCommitsCalls = [];
        store.clearCoChange();
        await store.computeCoChange();
        expect(provider.listCommitsCalls).toHaveLength(1); // the log is read for them once
      });

      it('asks again for the whole log of a local repository when that failed', async () => {
        provider.id = 'local';
        await store.loadRepo({ ...slug, provider: 'local' });
        // The walk itself lists the first 100 only.
        const recent = Array.from({ length: 100 }, (_, i) =>
          i % 2 ? by(`c${i}`, 'Timon', 'new@x.io') : by(`c${i}`, 'tsharp', 'old@x.io'),
        );
        const older = Array.from({ length: 5 }, (_, i) => by(`o${i}`, 'Timon', 'old@x.io'));
        const list = pagedCommits([...recent, ...older]);
        provider.listCommitsResult = () =>
          provider.listCommitsCalls.length === 1
            ? Promise.reject(new RepoProviderError('unreadable', 'unknown'))
            : list();
        provider.commitFilesResult = () =>
          Promise.resolve([{ path: 'README.md', status: 'modified' }]);

        await store.computeCoChange();
        expect(names()).toHaveLength(2);
        await store.computeCoChange();
        expect(names()).toEqual(['Timon']);
      });

      it('spends no requests on telling the people of a hosted repository apart', async () => {
        provider.listCommitsResult = pagedCommits(
          Array.from({ length: 150 }, (_, i) => by(`c${i}`, 'Timon')),
        );

        await store.computeCoChange();

        expect(provider.listCommitsCalls).toHaveLength(1);
      });

      it('brings a finished overview up to date when an older commit joins two names', async () => {
        provider.listCommitsResult = historyOf({
          '@main': [by('c3', 'Timon', 'new@x.io'), by('c2', 'tsharp', 'old@x.io')],
          'README.md@main': [by('c0', 'Timon', 'old@x.io')], // the missing link
        });
        provider.commitFilesResult = changing({ c3: ['README.md'], c2: ['README.md'] });

        await store.computeCoChange();
        expect(names()).toEqual(['Timon', 'tsharp']);

        await store.computeCoChangeFor('README.md');
        await vi.waitFor(() => expect(names()).toHaveLength(1));
        expect(store.coChange()?.status).toBe('ready');
      });
    });
  });

  describe('code survival (computeSurvival)', () => {
    /** A three-commit history that adds, edits and trims one file. */
    function scriptSurvivalHistory(): void {
      const mk = (
        sha: string,
        authorName: string,
        authoredAt: string,
        parents: string[],
      ): CommitInfo => ({
        sha,
        message: sha,
        summary: sha,
        authorName,
        authorEmail: null,
        authoredAt,
        htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
        parentShas: parents,
      });
      // c1 Ada adds 3 lines · c2 Bob edits L2 and appends L4 · c3 Ada drops L4.
      const c1 = mk('c1', 'Ada', '2024-01-01T00:00:00Z', []);
      const c2 = mk('c2', 'Bob', '2024-06-01T00:00:00Z', ['c1']);
      const c3 = mk('c3', 'Ada', '2025-01-01T00:00:00Z', ['c2']);
      provider.listCommitsResult = () => Promise.resolve([c3, c2, c1]); // newest first
      provider.commitFilesResult = (sha) =>
        Promise.resolve([{ path: 'a.txt', status: sha === 'c1' ? 'added' : 'modified' }]);
      const text: Record<string, string> = {
        c1: 'L1\nL2\nL3\n',
        c2: 'L1\nL2x\nL3\nL4\n',
        c3: 'L1\nL2x\nL3\n',
      };
      provider.fileAtRefResult = (path, ref) =>
        Promise.resolve({
          kind: 'text',
          path,
          sha: `blob-${ref}`,
          size: text[ref].length,
          text: text[ref],
        });
    }

    it('tracks line births and deaths into cohorts, authorship and a survival curve', async () => {
      scriptSurvivalHistory();
      await store.loadRepo(slug);

      await store.computeSurvival();

      const state = store.survival();
      expect(state?.status).toBe('ready');
      const report = state!.report;
      // Surviving lines at the tip: L1 (Ada), L2x (Bob), L3 (Ada).
      expect(report.aliveLines).toBe(3);
      // Deaths: L2 (Ada) at c2, L4 (Bob) at c3.
      expect(report.curve.deaths).toBe(2);
      expect(report.curve.censored).toBe(3);
      expect(report.trackedLines).toBe(5);
      // "% of code by author" counts only the lines alive today.
      expect(report.authors).toEqual([
        { id: 'ada', name: 'Ada', lines: 2, share: 2 / 3 },
        { id: 'bob', name: 'Bob', lines: 1, share: 1 / 3 },
      ]);
    });

    it('walks the mainline, and says how many commits the whole history has', async () => {
      const dated = (sha: string, day: number, parents: string[] = []): CommitInfo => ({
        ...commit(sha, parents),
        authoredAt: new Date(Date.UTC(2024, 0, day)).toISOString(),
      });
      provider.listCommitsResult = () =>
        Promise.resolve([
          dated('merge', 4, ['c1', 's2']),
          dated('s2', 3, ['s1']),
          dated('s1', 2, ['c1']),
          dated('c1', 1),
        ]);
      await store.loadRepo(slug);

      await store.computeSurvival();

      expect(store.survival()).toMatchObject({ status: 'ready', read: 4, total: 2, scanned: 2 });
    });

    it('adds up the lines of a person whose names a later commit joins', async () => {
      scriptSurvivalHistory(); // Ada: 2 lines, Bob: 1
      await store.loadRepo(slug);
      await store.computeSurvival();
      expect(store.survival()!.report.authors).toHaveLength(2);

      const link = (sha: string, authorName: string): CommitInfo => ({
        ...commit(sha),
        authorName,
        authorEmail: 'ada@x.io',
      });
      provider.listCommitsResult = () => Promise.resolve([link('x1', 'Ada'), link('x2', 'Bob')]);
      await store.openFile('README.md');
      await store.loadHistory('README.md');

      const { status, report } = store.survival()!;
      expect(status).toBe('ready');
      expect(report.authors).toMatchObject([{ lines: 3, share: 1 }]);
      expect(store.fileMetrics().get('README.md')?.authors).toBe(1);
    });

    it('clears the survival analysis on demand', async () => {
      scriptSurvivalHistory();
      await store.loadRepo(slug);
      await store.computeSurvival();
      expect(store.survival()).not.toBeNull();

      store.clearSurvival();
      expect(store.survival()).toBeNull();
    });

    it('re-buckets the cohort stack to month/week without re-walking', async () => {
      const dated = (sha: string, authoredAt: string, parents: string[] = []): CommitInfo => ({
        ...commit(sha, parents),
        authoredAt,
      });
      provider.listCommitsResult = () =>
        Promise.resolve([
          dated('c2', '2024-03-15T00:00:00Z', ['c1']),
          dated('c1', '2024-01-15T00:00:00Z', []),
        ]);
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c1'
            ? [{ path: 'a.txt', status: 'added' }]
            : [{ path: 'b.txt', status: 'added' }],
        );
      provider.fileAtRefResult = (path, ref) => {
        const text = path === 'a.txt' ? 'L1\nL2\n' : 'M1\nM2\n';
        return Promise.resolve({
          kind: 'text',
          path,
          sha: `${path}-${ref}`,
          size: text.length,
          text,
        });
      };
      await store.loadRepo(slug);
      await store.computeSurvival();

      // Default granularity: both births fall in the same calendar year.
      expect(store.survival()!.report.cohorts.bands).toEqual(['2024']);
      const fetches = provider.fileAtRefCalls.length;

      // Monthly granularity splits them, re-bucketing from the retained lifetimes
      // — no further blob fetches.
      store.setCohortBucket('month');
      expect(store.cohortBucket()).toBe('month');
      expect(store.survival()!.report.cohorts.bands).toEqual(['2024-01', '2024-03']);
      expect(provider.fileAtRefCalls.length).toBe(fetches);

      // Weekly granularity labels cohorts by their week-start (Monday) date.
      store.setCohortBucket('week');
      expect(store.survival()!.report.cohorts.bands).toEqual(['2024-01-15', '2024-03-11']);
      expect(provider.fileAtRefCalls.length).toBe(fetches);
    });

    describe('the steps it shows', () => {
      let clock: number;
      /** What it takes to read a commit and to make a report, in ms. */
      let pace: { commit: number; report: number };
      /** What was on screen when the walk read each of the commits. */
      let shown: SurvivalState[];
      const reports = (): number => new Set(shown.map(({ report }) => report)).size;

      const all = Array.from({ length: 40 }, (_, i) =>
        commit(`c${i}`, i < 39 ? [`c${i + 1}`] : []),
      );
      // Every report looks the author of the oldest lines up.
      Object.defineProperty(all[39], 'authorName', {
        get: () => {
          clock += pace.report;
          return 'Ada';
        },
      });

      beforeEach(async () => {
        clock = 0;
        pace = { commit: 0, report: 0 };
        shown = [];
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
        provider.listCommitsResult = () => Promise.resolve(all);
        provider.commitFilesResult = (sha) =>
          Promise.resolve([{ path: `${sha}.txt`, status: 'added' }]);
        provider.fileAtRefResult = (path, ref) => {
          clock += pace.commit;
          shown.push(store.survival()!);
          return Promise.resolve({ kind: 'text', path, sha: ref, size: 2, text: 'x\n' });
        };
        await store.loadRepo(slug);
      });

      afterEach(() => {
        vi.restoreAllMocks();
      });

      it('goes on walking most of the time, and keeps counting, when a report takes long', async () => {
        pace = { commit: 700, report: 1000 };
        await store.computeSurvival();

        expect(shown.map(({ scanned }) => scanned)).toEqual(all.map((_, i) => i));
        expect(reports()).toBeGreaterThan(2); // the figures still stream in…
        expect(reports()).toBeLessThan(6); // …but not after every commit
        expect(store.survival()!.report.trackedLines).toBe(40);
      });

      it('takes a changed granularity up at once, even then', async () => {
        pace = { commit: 700, report: 1000 };
        const { fileAtRefResult } = provider;
        provider.fileAtRefResult = (path, ref) => {
          if (shown.length === 20) store.setCohortBucket('month');
          return fileAtRefResult(path, ref);
        };
        await store.computeSurvival();

        const bands = shown.map(({ report }) => report.cohorts.bands[0]);
        expect(bands[19]).toBe('2026');
        expect(new Set(bands.slice(20))).toEqual(new Set(['2026-01']));
        expect(reports()).toBeLessThan(6);
      });

      it('leaves some time between them when the commits go fast', async () => {
        pace = { commit: 100, report: 0 };
        await store.computeSurvival();

        const steps = new Set(shown.map(({ scanned }) => scanned)).size;
        expect(steps).toBeGreaterThan(3);
        expect(steps).toBeLessThan(8);
      });
    });

    it('re-buckets a partial report after an errored walk', async () => {
      const dated = (sha: string, authoredAt: string, parents: string[] = []): CommitInfo => ({
        ...commit(sha, parents),
        authoredAt,
      });
      provider.listCommitsResult = () =>
        Promise.resolve([
          dated('c2', '2024-03-15T00:00:00Z', ['c1']),
          dated('c1', '2024-01-15T00:00:00Z', []),
        ]);
      // c1 lands; c2's changed-file fetch fails (rate limit / network) mid-walk.
      provider.commitFilesResult = (sha) =>
        sha === 'c1'
          ? Promise.resolve([{ path: 'a.txt', status: 'added' }])
          : Promise.reject(new RepoProviderError('rate limited', 'network'));
      provider.fileAtRefResult = (path, ref) =>
        Promise.resolve({ kind: 'text', path, sha: `${path}-${ref}`, size: 6, text: 'L1\nL2\n' });
      await store.loadRepo(slug);
      await store.computeSurvival();

      // The walk stopped on c2, but c1's two lines are a partial report on screen.
      const state = store.survival()!;
      expect(state.status).toBe('error');
      expect(state.report.trackedLines).toBe(2);
      expect(state.report.cohorts.bands).toEqual(['2024']);

      // The slider must still re-bucket that partial result — not just move the
      // label while the chart stays in the old grain.
      store.setCohortBucket('month');
      expect(store.survival()!.status).toBe('error');
      expect(store.survival()!.report.cohorts.bands).toEqual(['2024-01']);
    });

    it('reports an empty history without error', async () => {
      provider.listCommitsResult = () => Promise.resolve([]);
      await store.loadRepo(slug);

      await store.computeSurvival();

      expect(store.survival()?.status).toBe('ready');
      expect(store.survival()?.report.trackedLines).toBe(0);
    });

    it('surfaces a provider error mid-walk instead of a corrupted ready report', async () => {
      scriptSurvivalHistory();
      // c1 succeeds, then c2's file list fails (e.g. a rate limit): the walk must
      // fail loudly, not silently drop that commit and publish a "ready" report.
      provider.commitFilesResult = (sha) =>
        sha === 'c2'
          ? Promise.reject(new RepoProviderError('rate limited', 'rate-limited'))
          : Promise.resolve([{ path: 'a.txt', status: sha === 'c1' ? 'added' : 'modified' }]);
      await store.loadRepo(slug);

      await store.computeSurvival();

      expect(store.survival()?.status).toBe('error');
      expect(store.survival()?.message).toContain('rate limited');
    });

    it('fails the walk when a version cannot be found rather than recording false deaths', async () => {
      scriptSurvivalHistory();
      provider.fileAtRefResult = (path, ref) =>
        ref === 'c2'
          ? Promise.reject(new RepoProviderError('not there', 'not-found'))
          : Promise.resolve({ kind: 'text', path, sha: ref, size: 6, text: 'L1\nL2\nL3\n' });
      await store.loadRepo(slug);

      await store.computeSurvival();

      expect(store.survival()?.status).toBe('error');
    });

    it('clamps backdated commits so a death is never recorded before its birth', async () => {
      const mk = (sha: string, authoredAt: string, parents: string[]): CommitInfo => ({
        sha,
        message: sha,
        summary: sha,
        authorName: 'Ada',
        authorEmail: null,
        authoredAt,
        htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
        parentShas: parents,
      });
      // base.txt (2020) spreads the time axis; a.txt is added in c1 (Jun 2024) and
      // removed in c2 — a child of c1 but **backdated** to Jan 2024.
      provider.listCommitsResult = () =>
        Promise.resolve([
          mk('c2', '2024-01-01T00:00:00Z', ['c1']),
          mk('c1', '2024-06-01T00:00:00Z', ['c0']),
          mk('c0', '2020-01-01T00:00:00Z', []),
        ]);
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c0'
            ? [{ path: 'base.txt', status: 'added' }]
            : sha === 'c1'
              ? [{ path: 'a.txt', status: 'added' }]
              : [{ path: 'a.txt', status: 'removed' }],
        );
      const blobs: Record<string, string> = { 'base.txt@c0': 'B\n', 'a.txt@c1': 'L\n' };
      provider.fileAtRefResult = (path, ref) => {
        const text = blobs[`${path}@${ref}`];
        return text === undefined
          ? Promise.reject(new RepoProviderError('absent', 'not-found'))
          : Promise.resolve({ kind: 'text', path, sha: `${path}-${ref}`, size: text.length, text });
      };
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      expect(report.curve.deaths).toBe(1); // a.txt's line died (clamped to its birth time)
      expect(report.aliveLines).toBe(1); // base.txt survives
      // The clamp keeps every cohort count non-negative (diedAt ≥ bornAt throughout).
      const allNonNegative = report.cohorts.bands.every((band) =>
        report.cohorts.counts.get(band)!.every((count) => count >= 0),
      );
      expect(allNonNegative).toBe(true);
    });

    it('keeps a rename and a same-commit re-creation of the source path distinct', async () => {
      const mk = (
        sha: string,
        authorName: string,
        authoredAt: string,
        parents: string[],
      ): CommitInfo => ({
        sha,
        message: sha,
        summary: sha,
        authorName,
        authorEmail: null,
        authoredAt,
        htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
        parentShas: parents,
      });
      provider.listCommitsResult = () =>
        Promise.resolve([
          mk('c2', 'Bob', '2024-06-01T00:00:00Z', ['c1']),
          mk('c1', 'Ada', '2024-01-01T00:00:00Z', []),
        ]);
      // c2 renames a.txt → b.txt AND adds a fresh a.txt (the new file listed first).
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c1'
            ? [{ path: 'a.txt', status: 'added' }]
            : [
                { path: 'a.txt', status: 'added' },
                { path: 'b.txt', status: 'renamed', previousPath: 'a.txt' },
              ],
        );
      const blobs: Record<string, string> = {
        'a.txt@c1': 'A1\nA2\n',
        'b.txt@c2': 'A1\nA2\n', // the renamed content
        'a.txt@c2': 'X\n', // the new file at the old path
      };
      provider.fileAtRefResult = (path, ref) => {
        const text = blobs[`${path}@${ref}`];
        return text === undefined
          ? Promise.reject(new RepoProviderError('absent', 'not-found'))
          : Promise.resolve({ kind: 'text', path, sha: `${path}-${ref}`, size: text.length, text });
      };
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      expect(report.curve.deaths).toBe(0); // the rename carried A1/A2; nothing died
      expect(report.aliveLines).toBe(3); // A1, A2 (now in b.txt) + X (new a.txt)
      expect(report.authors).toEqual([
        { id: 'ada', name: 'Ada', lines: 2, share: 2 / 3 }, // A1, A2 keep Ada's authorship
        { id: 'bob', name: 'Bob', lines: 1, share: 1 / 3 }, // X is Bob's new line
      ]);
    });

    it('does not record deaths when a tracked file grows past the size guard', async () => {
      const mk = (sha: string, authoredAt: string, parents: string[]): CommitInfo => ({
        sha,
        message: sha,
        summary: sha,
        authorName: 'Ada',
        authorEmail: null,
        authoredAt,
        htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
        parentShas: parents,
      });
      provider.listCommitsResult = () =>
        Promise.resolve([
          mk('c2', '2024-06-01T00:00:00Z', ['c1']),
          mk('c1', '2024-01-01T00:00:00Z', []),
        ]);
      provider.commitFilesResult = () => Promise.resolve([{ path: 'a.txt', status: 'modified' }]);
      // a.txt is text at c1, then exceeds the size guard at c2 (unreadable, not deleted).
      provider.fileAtRefResult = (path, ref) =>
        ref === 'c1'
          ? Promise.resolve({ kind: 'text', path, sha: 'a1', size: 6, text: 'L1\nL2\n' })
          : Promise.resolve({ kind: 'too-large', path, sha: 'a2', size: 9_000_000 });
      await store.loadRepo(slug);

      await store.computeSurvival();

      // No deletion was observed — the client just couldn't load the blob — so the
      // lines are right-censored at that commit: counted (not dropped), but not
      // deaths and not part of the live code.
      const report = store.survival()!.report;
      expect(store.survival()?.status).toBe('ready');
      expect(report.curve.deaths).toBe(0);
      expect(report.trackedLines).toBe(2); // observed, censored — not silently dropped
      expect(report.curve.censored).toBe(2);
      expect(report.aliveLines).toBe(0); // can't confirm them in the current tree
    });

    it('keeps the other lines of a file that was edited as it was renamed', async () => {
      const mk = (
        sha: string,
        authorName: string,
        authoredAt: string,
        parents: string[],
      ): CommitInfo => ({
        sha,
        message: sha,
        summary: sha,
        authorName,
        authorEmail: null,
        authoredAt,
        htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
        parentShas: parents,
      });
      provider.listCommitsResult = () =>
        Promise.resolve([
          mk('c2', 'Bob', '2024-06-01T00:00:00Z', ['c1']),
          mk('c1', 'Ada', '2024-01-01T00:00:00Z', []),
        ]);
      // c1 (Ada) adds a 3-line a.txt; c2 (Bob) moves it to b.txt AND edits one line.
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c1'
            ? [{ path: 'a.txt', status: 'added' }]
            : [{ path: 'b.txt', status: 'renamed', previousPath: 'a.txt' }],
        );
      const blobs: Record<string, string> = {
        'a.txt@c1': 'L1\nL2\nL3\n',
        'b.txt@c2': 'L1\nL2x\nL3\n',
      };
      provider.fileAtRefResult = (path, ref) => {
        const text = blobs[`${path}@${ref}`];
        return text === undefined
          ? Promise.reject(new RepoProviderError('absent', 'not-found'))
          : Promise.resolve({ kind: 'text', path, sha: `${path}-${ref}`, size: text.length, text });
      };

      await store.loadRepo(slug);
      await store.computeSurvival();

      const report = store.survival()!.report;
      // The two unchanged lines keep Ada's authorship; only the edited line dies
      // and is reborn under Bob — not the whole file.
      expect(report.curve.deaths).toBe(1);
      expect(report.aliveLines).toBe(3);
      expect(report.authors).toEqual([
        { id: 'ada', name: 'Ada', lines: 2, share: 2 / 3 },
        { id: 'bob', name: 'Bob', lines: 1, share: 1 / 3 },
      ]);
    });

    /** A commit factory for the follow-up edge-case tests. */
    const mkCommit = (
      sha: string,
      authorName: string,
      authoredAt: string,
      parents: string[],
    ): CommitInfo => ({
      sha,
      message: sha,
      summary: sha,
      authorName,
      authorEmail: null,
      authoredAt,
      htmlUrl: `https://github.com/acme/rocket/commit/${sha}`,
      parentShas: parents,
    });
    /** Serves text blobs keyed by `path@ref`; a missing key is a not-found. */
    const serveBlobs = (blobs: Record<string, string>): void => {
      provider.fileAtRefResult = (path, ref) => {
        const text = blobs[`${path}@${ref}`];
        return text === undefined
          ? Promise.reject(new RepoProviderError('absent', 'not-found'))
          : Promise.resolve({ kind: 'text', path, sha: `${path}-${ref}`, size: text.length, text });
      };
    };

    it('holds generated/vendored files out of the lifetimes', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([mkCommit('c1', 'Ada', '2024-01-01T00:00:00Z', [])]);
      // One source file and a lockfile, both added in the same commit.
      provider.commitFilesResult = () =>
        Promise.resolve([
          { path: 'src/app.ts', status: 'added' },
          { path: 'package-lock.json', status: 'added' },
        ]);
      serveBlobs({ 'src/app.ts@c1': 'A1\nA2\n', 'package-lock.json@c1': 'L1\nL2\nL3\nL4\nL5\n' });
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      // Only the two source lines count; the five lockfile lines are excluded.
      expect(report.trackedLines).toBe(2);
      expect(report.aliveLines).toBe(2);
      expect(provider.fileAtRefCalls.map((c) => c.path)).not.toContain('package-lock.json');
    });

    it('carries a rename that overwrites an existing file (git mv -f)', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([
          mkCommit('c3', 'Bob', '2024-06-01T00:00:00Z', ['c2']),
          mkCommit('c2', 'Carol', '2024-03-01T00:00:00Z', ['c1']),
          mkCommit('c1', 'Ada', '2024-01-01T00:00:00Z', []),
        ]);
      // c3 (Bob) `git mv -f old.txt existing.txt` → old.txt removed, existing.txt modified
      // to old's content. He has removed two other files as well, one of them empty, and
      // given another one the same content.
      const changes: Record<string, CommitFileChange[]> = {
        c1: [{ path: 'old.txt', status: 'added' }],
        c2: ['empty.txt', 'existing.txt', 'gone.txt', 'twin.txt'].map((path) => ({
          path,
          status: 'added',
        })),
        c3: [
          { path: 'empty.txt', status: 'removed' },
          { path: 'gone.txt', status: 'removed' },
          { path: 'old.txt', status: 'removed' },
          { path: 'existing.txt', status: 'modified' },
          { path: 'twin.txt', status: 'modified' },
        ],
      };
      provider.commitFilesResult = (sha) => Promise.resolve(changes[sha]);
      serveBlobs({
        'old.txt@c1': 'L1\nL2\n',
        'existing.txt@c2': 'X1\nX2\n',
        'empty.txt@c2': '',
        'gone.txt@c2': 'G1\nG2\n',
        'twin.txt@c2': 'T1\nT2\n',
        'existing.txt@c3': 'L1\nL2\n',
        'twin.txt@c3': 'L1\nL2\n',
      });
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      // old.txt's lines carry into existing.txt (still Ada), but only once. All that Carol
      // has written is retired.
      expect(report.curve.deaths).toBe(6);
      expect(report.aliveLines).toBe(4);
      expect(report.authors.map(({ name, lines }) => [name, lines])).toEqual([
        ['Ada', 2],
        ['Bob', 2],
      ]);
    });

    it('does not take the lines of a file that is still there for moved ones', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([
          mkCommit('c2', 'Bob', '2024-06-01T00:00:00Z', ['c1']),
          mkCommit('c1', 'Ada', '2024-01-01T00:00:00Z', []),
        ]);
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          ['a.txt', 'b.txt'].map((path) => ({ path, status: sha === 'c1' ? 'added' : 'modified' })),
        );
      serveBlobs({
        'a.txt@c1': 'A1\nA2\n',
        'b.txt@c1': 'B1\nB2\n',
        'a.txt@c2': 'B1\nB2\n', // as b.txt was before
        'b.txt@c2': 'C1\nC2\n',
      });
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      expect(report.curve.deaths).toBe(4);
      expect(report.authors).toEqual([{ id: 'bob', name: 'Bob', lines: 4, share: 1 }]);
    });

    it('does not treat a content-less modification as an overwrite rename', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([
          mkCommit('c3', 'Carol', '2024-09-01T00:00:00Z', ['c2']),
          mkCommit('c2', 'Bob', '2024-06-01T00:00:00Z', ['c1']),
          mkCommit('c1', 'Ada', '2024-01-01T00:00:00Z', []),
        ]);
      // c1 (Ada) adds b.txt; c2 (Bob) adds an identical a.txt; c3 (Carol) deletes
      // a.txt and touches b.txt with no content change (e.g. a mode-only change).
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c1'
            ? [{ path: 'b.txt', status: 'added' }]
            : sha === 'c2'
              ? [{ path: 'a.txt', status: 'added' }]
              : [
                  { path: 'a.txt', status: 'removed' },
                  { path: 'b.txt', status: 'modified' },
                ],
        );
      serveBlobs({ 'b.txt@c1': 'L1\nL2\n', 'a.txt@c2': 'L1\nL2\n', 'b.txt@c3': 'L1\nL2\n' });
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      // a.txt (Bob) is genuinely deleted → its two lines die. b.txt is untouched,
      // so Ada keeps it — the deletion must not steal b.txt's age/author.
      expect(report.curve.deaths).toBe(2);
      expect(report.aliveLines).toBe(2);
      expect(report.authors).toEqual([{ id: 'ada', name: 'Ada', lines: 2, share: 1 }]);
    });

    it('censors a provider rename of a tracked file into an ignored path', async () => {
      provider.listCommitsResult = () =>
        Promise.resolve([
          mkCommit('c2', 'Bob', '2024-06-01T00:00:00Z', ['c1']),
          mkCommit('c1', 'Ada', '2024-01-01T00:00:00Z', []),
        ]);
      // The provider reports one rename whose new path is ignored, previousPath
      // pointing at the tracked source.
      provider.commitFilesResult = (sha) =>
        Promise.resolve(
          sha === 'c1'
            ? [{ path: 'app.ts', status: 'added' }]
            : [{ path: 'dist/app.js', status: 'renamed', previousPath: 'app.ts' }],
        );
      serveBlobs({ 'app.ts@c1': 'L1\nL2\n' });
      await store.loadRepo(slug);

      await store.computeSurvival();

      const report = store.survival()!.report;
      // Source lines censored, old path vacated — not left alive at the tip, and
      // not recorded as deaths.
      expect(report.trackedLines).toBe(2);
      expect(report.curve.deaths).toBe(0);
      expect(report.aliveLines).toBe(0);
    });
  });

  describe('what others push while the page is open', () => {
    /** When x is on screen, c3 rewrites the line that c2 has added, and c4 follows. */
    const past = new FakePast([
      [commit('c4', ['c3']), 'A\nC\nD\n'],
      [commit('c3', ['x']), 'A\nC\n'],
      [commit('x', ['c2']), 'A\nB\n'],
      [commit('c2', ['c1']), 'A\nB\n'],
      [commit('c1'), 'A\n'],
    ]);

    describe.each<Served>(['host', 'azure', 'gitlab', 'local'])('(%s)', (as) => {
      beforeEach(async () => {
        past.serve(provider, 'x', as);
        await store.loadRepo({ ...slug, provider: provider.id });
      });

      it('is no part of the past of a file', async () => {
        await store.openFile('README.md');
        past.serve(provider, 'c4', as);

        await store.loadHistory('README.md');
        await store.loadBlame('README.md');

        expect(store.history().map(({ sha }) => sha)).toEqual(['c2', 'c1']);
        const lines = store.selectedBlame()!.lines;
        expect(lines).toMatchObject([{ commit: { sha: 'c1' } }, { commit: { sha: 'c2' } }]);
        expect(await store.olderCommit('README.md', null)).toMatchObject({ sha: 'c2' });
        // Nothing was asked for twice. A folder also knows who is who.
        const people = as === 'local' ? [expect.objectContaining({ ref: 'x' })] : [];
        const listed = expect.objectContaining({ ref: 'x', path: 'README.md' });
        expect(provider.listCommitsCalls).toEqual([listed, ...people]);
        expect(provider.fileAtRefCalls).toEqual([{ path: 'README.md', ref: 'c1' }]);
      });

      it('is not in a file that is opened later', async () => {
        past.serve(provider, 'c4', as);
        await store.openFile('README.md');

        expect(store.selectedFile()).toMatchObject({ file: { text: 'A\nB\n' } });
      });
    });

    it.each<[string, () => Promise<unknown>]>([
      ['the owners of a folder', () => store.computeFolderOwnership('')],
      ['Insights, which looks for a file that is gone', () => store.computeCoChange()],
      ['the Age analysis', () => store.computeSurvival()],
      ['the Branch Explorer', () => store.loadBranchGraph()],
    ])('is no part of %s', async (_, open) => {
      provider.treeResult = () => Promise.resolve({ entries, truncated: false, commit: 'x' });
      provider.listCommitsResult = () => Promise.resolve([commit('x')]);
      provider.commitFilesResult = () => Promise.resolve([{ path: 'gone.ts', status: 'modified' }]);
      await store.loadRepo(slug);

      await open();

      const asked = [...provider.listCommitsCalls, ...provider.fileAtRefCalls];
      const refs = [...asked.map(({ ref }) => ref), ...provider.primeHistoriesCalls];
      expect(new Set(refs)).toEqual(new Set(['x']));
    });

    it('is no reason to ask for the commit of another branch', async () => {
      const late = deferred<RepoTree>();
      const tree = (sha: string): RepoTree => ({ entries, truncated: false, commit: sha });
      provider.treeResult = (ref) => (ref === 'dev' ? late.promise : Promise.resolve(tree('x')));
      const first = store.loadRepo(slug, 'dev');
      await vi.waitFor(() => expect(provider.treeRefs).toEqual(['dev']));
      await store.loadRepo(slug);
      late.resolve(tree('d1'));
      await first;

      await store.loadHistory('README.md');

      expect(provider.listCommitsCalls).toMatchObject([{ ref: 'x' }]);
    });

    it('is there once the branch is loaded again', async () => {
      past.serve(provider, 'x');
      await store.loadRepo(slug);
      past.serve(provider, 'c4');

      await store.loadRepo(slug, undefined, { force: true });
      await store.openFile('README.md');
      await store.loadHistory('README.md');

      expect(store.selectedFile()).toMatchObject({ file: { text: 'A\nC\nD\n' } });
      expect(store.history().map(({ sha }) => sha)).toEqual(['c4', 'c3', 'c2', 'c1']);
    });

    it('stays away when it could not be loaded', async () => {
      past.serve(provider, 'x');
      await store.loadRepo(slug);
      past.serve(provider, 'c4');
      provider.treeResult = () => Promise.reject(new RepoProviderError('Down', 'network'));

      await store.loadRepo(slug, undefined, { force: true });
      store.exploreAnyway();
      await store.openFile('README.md');
      await store.loadHistory('README.md');

      expect(store.selectedFile()).toMatchObject({ file: { text: 'A\nB\n' } });
      expect(store.history().map(({ sha }) => sha)).toEqual(['c2', 'c1']);
    });
  });
});
