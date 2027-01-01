import { TestBed } from '@angular/core/testing';
import git from 'isomorphic-git';

import { RepoSlug } from '../../models';
import { FsLike, createFsaFs, fsError } from './fsa-fs';
import { createMemFs } from './mem-fs';
import { LocalGitProvider, authorTime } from './local-provider';
import { LocalRepos } from './local-repos';

const slug: RepoSlug = { provider: 'local', owner: 'local', repo: 'demo' };

const author = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: 0,
};

describe('LocalGitProvider', () => {
  let provider: LocalGitProvider;
  let fs: FsLike;
  let c1 = '';
  let c2 = '';
  let c3 = '';

  beforeEach(async () => {
    fs = createMemFs();
    await git.init({ fs, dir: '/', defaultBranch: 'main' });

    await fs.promises.writeFile('/hello.txt', 'one\n');
    await git.add({ fs, dir: '/', filepath: 'hello.txt' });
    c1 = await git.commit({ fs, dir: '/', message: 'c1: add hello', author });

    await fs.promises.writeFile('/hello.txt', 'one\ntwo\n');
    await git.add({ fs, dir: '/', filepath: 'hello.txt' });
    c2 = await git.commit({ fs, dir: '/', message: 'c2: extend hello', author });

    await fs.promises.writeFile('/greeting.txt', 'one\ntwo\n');
    await fs.promises.unlink('/hello.txt');
    await git.remove({ fs, dir: '/', filepath: 'hello.txt' });
    await git.add({ fs, dir: '/', filepath: 'greeting.txt' });
    c3 = await git.commit({ fs, dir: '/', message: 'c3: rename hello to greeting', author });

    TestBed.inject(LocalRepos).register('demo', fs);
    provider = TestBed.inject(LocalGitProvider);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Writes a folder in which each file is like greeting.txt, whatever its name. */
  async function writeFolder(names: readonly string[], to = fs): Promise<string> {
    const { oid } = await git.hashBlob({ object: 'one\ntwo\n' });
    const id = oid.match(/../g)!.map((hex) => parseInt(hex, 16));
    const text = new TextEncoder();
    const entries = names.flatMap((name) => [...text.encode(`100644 ${name}\0`), ...id]);
    const object = Uint8Array.from(entries);
    return git.writeObject({ fs: to, dir: '/', type: 'tree', format: 'content', object });
  }

  it('reads metadata from HEAD', async () => {
    const metadata = await provider.getMetadata(slug);
    expect(metadata).toMatchObject({ name: 'demo', defaultBranch: 'main' });
    expect(provider.webLinks()).toBeNull();
  });

  it('lists the local branches', async () => {
    await git.branch({ fs, dir: '/', ref: 'feature/foo', checkout: false });

    const list = await provider.listBranches(slug);

    expect(list.truncated).toBe(false);
    expect([...list.names].sort()).toEqual(['feature/foo', 'main']);
  });

  it('lists tags, dereferencing annotated ones to their commit', async () => {
    await git.tag({ fs, dir: '/', ref: 'v-light', object: c1 });
    await git.annotatedTag({
      fs,
      dir: '/',
      ref: 'v-annotated',
      object: c2,
      message: 'release',
      tagger: author,
    });

    const list = await provider.listTags(slug);

    expect(list.truncated).toBe(false);
    const bySha = new Map(list.tags.map((tag) => [tag.name, tag.sha]));
    expect(bySha.get('v-light')).toBe(c1);
    expect(bySha.get('v-annotated')).toBe(c2);
  });

  it('orders tags by their target commit date, not alphabetically', async () => {
    // 'aa-old' would win an alphabetical cut; the newest-tagged commit must.
    await fs.promises.writeFile('/late.txt', 'late\n');
    await git.add({ fs, dir: '/', filepath: 'late.txt' });
    const c4 = await git.commit({
      fs,
      dir: '/',
      message: 'c4: later work',
      author: { ...author, timestamp: author.timestamp + 100 },
    });
    await git.tag({ fs, dir: '/', ref: 'aa-old', object: c1 });
    await git.tag({ fs, dir: '/', ref: 'zz-new', object: c4 });

    const list = await provider.listTags(slug);

    expect(list.tags[0]).toEqual({ name: 'zz-new', sha: c4 });
  });

  it('skips tags that point at non-commit objects instead of failing the load', async () => {
    // Git allows tagging any object; a tree-pointing tag must not take the
    // commit tags down with it.
    const { commit } = await git.readCommit({ fs, dir: '/', oid: c2 });
    await git.tag({ fs, dir: '/', ref: 'v-tree', object: commit.tree });
    await git.tag({ fs, dir: '/', ref: 'v-commit', object: c2 });

    const list = await provider.listTags(slug);

    expect(list.tags).toEqual([{ name: 'v-commit', sha: c2 }]);
    expect(list.truncated).toBe(false);
  });

  it('walks the tree of a ref', async () => {
    const tree = await provider.getTree(slug, 'main');
    expect(tree.truncated).toBe(false);
    expect(tree.entries).toHaveLength(1);
    expect(tree.entries[0]).toMatchObject({ path: 'greeting.txt', kind: 'file' });
    // Size is read from the working tree ('one\ntwo\n' is 8 bytes).
    expect(tree.entries[0].size).toBe(8);
    expect(tree.commit).toBe(await git.resolveRef({ fs, dir: '/', ref: 'main' }));
  });

  it('populates a size for every working-tree file, across nested folders', async () => {
    await fs.promises.writeFile('/src/a.ts', 'aaaa'); // 4 bytes
    await git.add({ fs, dir: '/', filepath: 'src/a.ts' });
    await fs.promises.writeFile('/src/deep/b.ts', 'bbbbbbbb'); // 8 bytes
    await git.add({ fs, dir: '/', filepath: 'src/deep/b.ts' });
    await git.commit({ fs, dir: '/', message: 'c4: add sources', author });

    const tree = await provider.getTree(slug, 'main');
    const byPath = new Map(tree.entries.map((entry) => [entry.path, entry]));

    expect(byPath.get('src/a.ts')?.size).toBe(4);
    expect(byPath.get('src/deep/b.ts')?.size).toBe(8);

    // The regression guard: every file entry carries a numeric size, so the
    // treemap can scale by it and the size filter has a spread to work with.
    const files = tree.entries.filter((entry) => entry.kind === 'file');
    expect(files.length).toBeGreaterThan(1);
    expect(files.every((entry) => typeof entry.size === 'number')).toBe(true);
    expect(new Set(files.map((entry) => entry.size)).size).toBeGreaterThan(1);

    // Directories never carry a size.
    expect(byPath.get('src')).toMatchObject({ kind: 'dir' });
    expect(byPath.get('src')?.size).toBeUndefined();
  });

  it('leaves size undefined for a tree file missing from the working tree', async () => {
    await fs.promises.writeFile('/tracked.txt', 'hello'); // 5 bytes
    await git.add({ fs, dir: '/', filepath: 'tracked.txt' });
    await git.commit({ fs, dir: '/', message: 'c4: add tracked', author });
    // Remove it from the working tree only — it stays in the committed tree.
    await fs.promises.unlink('/tracked.txt');

    const tree = await provider.getTree(slug, 'main');
    const byPath = new Map(tree.entries.map((entry) => [entry.path, entry]));

    expect(byPath.has('tracked.txt')).toBe(true); // still in the tree…
    expect(byPath.get('tracked.txt')?.size).toBeUndefined(); // …but no working file
    expect(byPath.get('greeting.txt')?.size).toBe(8); // other files stay sized
  });

  it('reads blobs by tree entry and historical versions by ref', async () => {
    const tree = await provider.getTree(slug, 'main');
    const file = await provider.getFile(slug, tree.entries[0]);
    expect(file).toMatchObject({ kind: 'text', text: 'one\ntwo\n' });

    const v1 = await provider.getFileAtRef(slug, 'hello.txt', c1);
    expect(v1).toMatchObject({ kind: 'text', text: 'one\n' });
    const v2 = await provider.getFileAtRef(slug, 'hello.txt', c2);
    expect(v2).toMatchObject({ kind: 'text', text: 'one\ntwo\n' });
  });

  it('maps a missing path at a ref to not-found (blame relies on this)', async () => {
    await expect(provider.getFileAtRef(slug, 'hello.txt', c3)).rejects.toMatchObject({
      kind: 'not-found',
    });
  });

  it('lists commits filtered by path, newest first', async () => {
    const commits = await provider.listCommits(slug, { ref: 'main', path: 'hello.txt' });
    expect(commits.map((c) => c.summary)).toEqual([
      'c3: rename hello to greeting',
      'c2: extend hello',
      'c1: add hello',
    ]);
    expect(commits.map((c) => c.sha)).toEqual([c3, c2, c1]);
  });

  it('walks a path history once and serves later pages from cache', async () => {
    const reads = vi.spyOn(git, 'readCommit');
    const page1 = await provider.listCommits(slug, {
      ref: 'main',
      path: 'hello.txt',
      perPage: 2,
      page: 1,
    });
    const page2 = await provider.listCommits(slug, {
      ref: 'main',
      path: 'hello.txt',
      perPage: 2,
      page: 2,
    });

    expect(page1.map((c) => c.sha)).toEqual([c3, c2]);
    expect(page2.map((c) => c.sha)).toEqual([c1]);
    // The history is walked once; the second page is a cache slice rather than
    // another whole-history walk (the old quadratic "Load all").
    expect(reads).toHaveBeenCalledTimes(3);
    reads.mockRestore();
  });

  it('paginates unfiltered history and reuses the grown cache', async () => {
    const reads = vi.spyOn(git, 'readCommit');
    const page1 = await provider.listCommits(slug, { ref: 'main', perPage: 2, page: 1 });
    const page2 = await provider.listCommits(slug, { ref: 'main', perPage: 2, page: 2 });
    expect(page1.map((c) => c.sha)).toEqual([c3, c2]);
    expect(page2.map((c) => c.sha)).toEqual([c1]);

    // A page already covered by the cache is served without another walk.
    const calls = reads.mock.calls.length;
    const again = await provider.listCommits(slug, { ref: 'main', perPage: 2, page: 1 });
    expect(again.map((c) => c.sha)).toEqual([c3, c2]);
    expect(reads.mock.calls.length).toBe(calls);
    reads.mockRestore();
  });

  it('serves a path history through the one-pass prime walk', async () => {
    const reads = vi.spyOn(git, 'readCommit');
    await provider.listCommits(slug, { ref: 'main', path: 'hello.txt' });
    // One full-history walk, that also primes every other path and the unfiltered log.
    expect(reads).toHaveBeenCalledTimes(3);
    const greeting = await provider.listCommits(slug, { ref: 'main', path: 'greeting.txt' });
    const all = await provider.listCommits(slug, { ref: 'main', perPage: 2, page: 2 });
    expect(greeting.map((c) => c.sha)).toEqual([c3]);
    expect(all.map((c) => c.sha)).toEqual([c1]);
    expect(reads).toHaveBeenCalledTimes(3);
    reads.mockRestore();
  });

  it('shares one prime walk across concurrent path-history requests', async () => {
    const reads = vi.spyOn(git, 'readCommit');
    const [hello, greeting] = await Promise.all([
      provider.listCommits(slug, { ref: 'main', path: 'hello.txt' }),
      provider.listCommits(slug, { ref: 'main', path: 'greeting.txt' }),
    ]);
    expect(hello.map((c) => c.sha)).toEqual([c3, c2, c1]);
    expect(greeting.map((c) => c.sha)).toEqual([c3]);
    expect(reads).toHaveBeenCalledTimes(3);
    reads.mockRestore();
  });

  it('reads on in a folder that was left, but not while the open one is being read', async () => {
    for (let i = 0; i < 150; i++) await fs.promises.writeFile(`/file-${i}.txt`, 'text');
    await git.add({ fs, dir: '/', filepath: '.' });
    await git.commit({ fs, dir: '/', message: 'c4: more files', author });

    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const asked: string[] = [];
    const folder = (repo: string): RepoSlug => {
      const { readFile, stat } = fs.promises;
      const promises: FsLike['promises'] = {
        ...fs.promises,
        readFile: (...args) => (asked.push(repo), readFile(...args)),
        stat: (path) => {
          clock++; // the size of every file takes a moment
          vi.advanceTimersByTime(100); // and whoever waits looks again
          return stat(path);
        },
      };
      TestBed.inject(LocalRepos).register(repo, { promises });
      return { ...slug, repo };
    };
    const left = folder('left');
    const open = folder('open');

    await provider.getMetadata(left);
    const walk = provider.primeHistories(left, 'main');
    await provider.getMetadata(open);
    folder('open'); // connected anew, and still the open one
    asked.length = 0;
    await provider.getTree(open, 'main');
    await provider.primeHistories(open, 'main');
    expect(new Set(asked)).toEqual(new Set(['open']));

    clock += 100;
    vi.advanceTimersByTime(100);
    await walk; // so it is there when the reader comes back
    expect(asked).toContain('left');
  });

  it('cuts a path history from an earlier commit out of the primed one', async () => {
    await provider.listCommits(slug, { ref: 'main', path: 'greeting.txt' }); // primes main
    const reads = vi.spyOn(git, 'readCommit');
    // Before c3 renamed it, greeting.txt was hello.txt.
    const before = await provider.listCommits(slug, { ref: c2, path: 'hello.txt' });
    const first = await provider.listCommits(slug, { ref: c1, path: 'hello.txt' });
    const later = await provider.listCommits(slug, { ref: c2, path: 'greeting.txt' });
    expect(before.map((c) => c.sha)).toEqual([c2, c1]);
    expect(first.map((c) => c.sha)).toEqual([c1]);
    expect(later).toEqual([]); // did not exist yet
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  it('walks a ref on its own when no primed history contains it', async () => {
    await provider.listCommits(slug, { ref: c2, path: 'hello.txt' });
    const all = await provider.listCommits(slug, { ref: 'main', path: 'hello.txt' });
    expect(all.map((c) => c.sha)).toEqual([c3, c2, c1]);
  });

  it('reads no directory twice, not even when the folder is opened again', async () => {
    const readObject = vi.spyOn(git, 'readObject');
    await provider.listCommits(slug, { path: 'hello.txt' });
    expect(readObject).toHaveBeenCalledTimes(3); // the root of each commit

    TestBed.inject(LocalRepos).register('demo', { promises: fs.promises });
    const commits = await provider.listCommits(slug, { path: 'hello.txt' });

    expect(commits.map((c) => c.sha)).toEqual([c3, c2, c1]);
    expect(readObject).toHaveBeenCalledTimes(3);
  });

  it('extends an unfiltered walk by at least doubling (paging stays linear)', async () => {
    for (let n = 4; n <= 16; n++) await git.commit({ fs, dir: '/', message: `c${n}`, author });
    const reads = vi.spyOn(git, 'readCommit');
    for (let page = 1; page <= 16; page++) {
      await provider.listCommits(slug, { ref: 'main', perPage: 1, page });
    }
    expect(reads).toHaveBeenCalledTimes(1 + 2 + 4 + 8 + 16);
    reads.mockRestore();
  });

  it('primeHistories precomputes every path history in one pass (nested dirs)', async () => {
    // Add a nested file across two commits to exercise subtree-diff recursion.
    await fs.promises.writeFile('/src/lib/util.ts', 'export const a = 1;\n');
    await git.add({ fs, dir: '/', filepath: 'src/lib/util.ts' });
    const c4 = await git.commit({ fs, dir: '/', message: 'c4: add nested util', author });
    await fs.promises.writeFile('/src/lib/util.ts', 'export const a = 2;\n');
    await git.add({ fs, dir: '/', filepath: 'src/lib/util.ts' });
    const c5 = await git.commit({ fs, dir: '/', message: 'c5: edit nested util', author });

    await provider.primeHistories(slug, 'main');

    // After priming, every path is served from cache — no per-file walks.
    const reads = vi.spyOn(git, 'readCommit');
    const nested = await provider.listCommits(slug, { ref: 'main', path: 'src/lib/util.ts' });
    const hello = await provider.listCommits(slug, { ref: 'main', path: 'hello.txt' });
    const greeting = await provider.listCommits(slug, { ref: 'main', path: 'greeting.txt' });
    const missing = await provider.listCommits(slug, { ref: 'main', path: 'does/not/exist.ts' });

    expect(nested.map((c) => c.sha)).toEqual([c5, c4]);
    expect(hello.map((c) => c.sha)).toEqual([c3, c2, c1]);
    expect(greeting.map((c) => c.sha)).toEqual([c3]);
    expect(missing).toEqual([]);
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
  });

  it('omits merges from a path history unless the path differs from every parent', async () => {
    // Build a real merge by writing objects directly:
    //   A (file v1) ── B (adds other.txt) ──┐
    //   └────────────  C (file v2)  ────────┴─ M (parents [B, C])
    // M takes file.txt from C and other.txt from B, and adds merged.txt itself.
    const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
    const v1 = await git.writeBlob({ fs, dir: '/', blob: enc('one\n') });
    const v2 = await git.writeBlob({ fs, dir: '/', blob: enc('two\n') });
    const other = await git.writeBlob({ fs, dir: '/', blob: enc('other\n') });
    const merged = await git.writeBlob({ fs, dir: '/', blob: enc('merged\n') });
    const at = (offset: number): typeof author => ({
      ...author,
      timestamp: author.timestamp + offset,
    });
    const treeA = await git.writeTree({
      fs,
      dir: '/',
      tree: [{ mode: '100644', path: 'file.txt', oid: v1, type: 'blob' }],
    });
    const commitA = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'A', tree: treeA, parent: [], author: at(0), committer: at(0) },
    });
    const treeB = await git.writeTree({
      fs,
      dir: '/',
      tree: [
        { mode: '100644', path: 'file.txt', oid: v1, type: 'blob' },
        { mode: '100644', path: 'other.txt', oid: other, type: 'blob' },
      ],
    });
    const commitB = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'B', tree: treeB, parent: [commitA], author: at(60), committer: at(60) },
    });
    const treeC = await git.writeTree({
      fs,
      dir: '/',
      tree: [{ mode: '100644', path: 'file.txt', oid: v2, type: 'blob' }],
    });
    const commitC = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'C', tree: treeC, parent: [commitA], author: at(120), committer: at(120) },
    });
    const treeM = await git.writeTree({
      fs,
      dir: '/',
      tree: [
        { mode: '100644', path: 'file.txt', oid: v2, type: 'blob' },
        { mode: '100644', path: 'other.txt', oid: other, type: 'blob' },
        { mode: '100644', path: 'merged.txt', oid: merged, type: 'blob' },
      ],
    });
    const commitM = await git.writeCommit({
      fs,
      dir: '/',
      commit: {
        message: 'M',
        tree: treeM,
        parent: [commitB, commitC],
        author: at(180),
        committer: at(180),
      },
    });
    await git.writeRef({ fs, dir: '/', ref: 'refs/heads/merged', value: commitM });

    // file.txt changed on the side branch; the merge is identical to C — like
    // `git log -- file.txt`, the merge commit is not part of the history.
    const file = await provider.listCommits(slug, { ref: 'merged', path: 'file.txt' });
    expect(file.map((c) => c.sha)).toEqual([commitC, commitA]);
    // other.txt came through the merge unchanged from B.
    const otherHistory = await provider.listCommits(slug, { ref: 'merged', path: 'other.txt' });
    expect(otherHistory.map((c) => c.sha)).toEqual([commitB]);
    // merged.txt differs from BOTH parents — the merge itself introduced it.
    const mergedHistory = await provider.listCommits(slug, { ref: 'merged', path: 'merged.txt' });
    expect(mergedHistory.map((c) => c.sha)).toEqual([commitM]);
  });

  describe('lastChange', () => {
    let root = '';

    /** Commits `text` as f.txt, with other.txt changed too when `other` is given. */
    async function commitOn(
      parents: string[],
      minute: number,
      text: string,
      other = '',
    ): Promise<string> {
      const files = { 'f.txt': text, 'other.txt': `other ${other}` };
      const tree = await git.writeTree({
        fs,
        dir: '/',
        tree: await Promise.all(
          Object.entries(files).map(async ([path, content]) => ({
            mode: '100644',
            path,
            oid: await git.writeBlob({ fs, dir: '/', blob: new TextEncoder().encode(content) }),
            type: 'blob' as const,
          })),
        ),
      });
      const by = { ...author, timestamp: author.timestamp + minute * 60 };
      return git.writeCommit({
        fs,
        dir: '/',
        commit: { message: text, tree, parent: parents, author: by, committer: by },
      });
    }

    const lastChange = async (ref: string, path = 'f.txt'): Promise<string | null> =>
      (await provider.lastChange(slug, path, ref))?.sha ?? null;

    beforeEach(async () => {
      root = await commitOn([], 0, 'one');
    });

    it('asks the first parent that has the version when both sides made it', async () => {
      const main = await commitOn([root], 1, 'two');
      const side = await commitOn([root], 2, 'two');
      const merge = await commitOn([main, side], 3, 'two');
      const converse = await commitOn([side, main], 4, 'two');

      // Both are part of the path's history, the newer one first.
      const listed = await provider.listCommits(slug, { ref: merge, path: 'f.txt' });
      expect(listed.map((commit) => commit.sha)).toEqual([side, main, root]);
      expect(await lastChange(merge)).toBe(main);
      expect(await lastChange(converse)).toBe(side);
    });

    it('passes over an edit that a merge discarded', async () => {
      const main = await commitOn([root], 1, 'two');
      const side = await commitOn([root], 2, 'three');

      expect(await lastChange(await commitOn([main, side], 3, 'two'))).toBe(main);
      expect(await lastChange(await commitOn([main, side], 4, 'three'))).toBe(side);
      const mixed = await commitOn([main, side], 5, 'four');
      expect(await lastChange(mixed)).toBe(mixed);
    });

    it('goes past commits and merges that left the path alone', async () => {
      const change = await commitOn([root], 1, 'two');
      const elsewhere = await commitOn([change], 2, 'two', 'a');
      const side = await commitOn([change], 3, 'two', 'b');
      const merge = await commitOn([elsewhere, side], 4, 'two', 'ab');

      expect(await lastChange(merge)).toBe(change);
      expect(await lastChange(merge, 'other.txt')).toBe(merge);
      expect(await lastChange(merge, 'nowhere.txt')).toBeNull();
    });

    it('answers for refs and older commits from the walk at hand', async () => {
      const change = await commitOn([root], 1, 'two');
      const tip = await commitOn([change], 2, 'two', 'a');
      await git.writeRef({ fs, dir: '/', ref: 'refs/heads/work', value: tip });
      await git.annotatedTag({
        fs,
        dir: '/',
        ref: 'v1',
        object: tip,
        message: 'v1',
        tagger: author,
      });

      expect(await lastChange('work')).toBe(change);
      const reads = vi.spyOn(git, 'readCommit');
      expect(await lastChange(tip)).toBe(change);
      expect(await lastChange(root)).toBe(root);
      expect(reads).not.toHaveBeenCalled();
      reads.mockRestore();
      expect(await lastChange('v1')).toBe(change);
    });

    it('waits for a walk that is running rather than starting another', async () => {
      const change = await commitOn([root], 1, 'two');
      const tip = await commitOn([change], 2, 'two', 'a');
      const reads = vi.spyOn(git, 'readCommit');
      const walk = provider.primeHistories(slug, tip);
      expect(await lastChange(change)).toBe(change);
      await walk;
      expect(reads).toHaveBeenCalledTimes(3);
      reads.mockRestore();
    });

    it('does not wait for the walk of another branch when the answer is at hand', async () => {
      const change = await commitOn([root], 1, 'two');
      const tip = await commitOn([change], 2, 'two', 'a');
      const other = await commitOn([change], 3, 'three');
      await git.writeRef({ fs, dir: '/', ref: 'refs/heads/work', value: tip });
      await provider.primeHistories(slug, 'work');
      const reads = vi.spyOn(git, 'readCommit').mockReturnValue(new Promise(() => undefined));
      void provider.primeHistories(slug, other); // never ends
      expect(await lastChange('work')).toBe(change);
      expect(await lastChange(change)).toBe(change);
      reads.mockRestore();
    });
  });

  it('primeHistories matches the history of a file and is idempotent', async () => {
    const direct = await provider.listCommits(slug, { ref: 'main', path: 'hello.txt' });

    await provider.primeHistories(slug, 'main');
    const reads = vi.spyOn(git, 'readCommit');
    await provider.primeHistories(slug, 'main'); // cached — must not walk again
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();

    const primed = await provider.listCommits(slug, { ref: 'main', path: 'hello.txt' });
    expect(primed.map((c) => c.sha)).toEqual(direct.map((c) => c.sha));
  });

  it('resolves single commits with parents and ISO dates', async () => {
    const commit = await provider.getCommit(slug, c2);
    expect(commit.parentShas).toEqual([c1]);
    expect(commit.authorName).toBe('Ada');
    expect(commit.authoredAt).toBe('2023-11-14T22:13:20+00:00');
    expect(Date.parse(commit.authoredAt)).toBe(author.timestamp * 1000);
  });

  it('takes a shortened commit id for the one it stands for', async () => {
    expect((await provider.getCommit(slug, c2.slice(0, 7))).sha).toBe(c2);
    await expect(provider.getCommit(slug, 'abcdef1')).rejects.toMatchObject({
      kind: 'invalid-ref',
      message: 'Commit abcdef1 was not found in this repository.',
    });
  });

  it('takes a shortened id for the commit, though a folder can have such an id, too', async () => {
    const short = c2.slice(0, 2);
    const elsewhere = createMemFs();
    /** Writes the first of these objects whose id begins like that of `c2`. */
    const writeAlike = async (write: (n: number, to: FsLike) => Promise<string>) => {
      let n = 0;
      while (!(await write(n, elsewhere)).startsWith(short)) n++;
      return write(n, fs);
    };
    const folder = await writeAlike((n, to) => writeFolder([`...:${n}`], to));
    expect((await provider.getCommit(slug, short)).sha).toBe(c2);
    for (const id of [folder, folder.slice(0, 7)]) {
      await expect(provider.getCommit(slug, id)).rejects.toMatchObject({
        kind: 'invalid-ref',
        message: `Commit ${folder.slice(0, 7)} was not found in this repository.`,
      });
    }

    const first = await git.readObject({ fs, dir: '/', oid: c1, format: 'content' });
    await writeAlike((n, to) => {
      const message = new TextEncoder().encode(`${n}`);
      const object = Uint8Array.from([...(first.object as Uint8Array), ...message]);
      return git.writeObject({ fs: to, dir: '/', type: 'commit', format: 'content', object });
    });
    await expect(provider.getCommit(slug, short)).rejects.toMatchObject({
      kind: 'invalid-ref',
      message: `More than one object in this repository has an id that begins with ${short}.`,
    });
  });

  it("writes author times in the author's own offset, keeping the instant", () => {
    // isomorphic-git reports +0200 as -120 (like Date#getTimezoneOffset).
    expect(authorTime(1_700_000_000, -120)).toBe('2023-11-15T00:13:20+02:00');
    expect(authorTime(1_700_000_000, 330)).toBe('2023-11-14T16:43:20-05:30');
    expect(Date.parse(authorTime(1_700_000_000, -120))).toBe(1_700_000_000_000);
    expect(Date.parse(authorTime(1_700_000_000, 330))).toBe(1_700_000_000_000);
  });

  it('diffs commit trees for touched files and reports a rename as one change', async () => {
    expect(await provider.getCommitFiles(slug, c3)).toEqual([
      { path: 'greeting.txt', status: 'renamed', previousPath: 'hello.txt' },
    ]);
    expect(await provider.getCommitFiles(slug, c1)).toEqual([
      { path: 'hello.txt', status: 'added' },
    ]);
  });

  it('compares a commit with another parent than its first', async () => {
    const parent = [c2, c3];
    const merge = await git.commit({ fs, dir: '/', message: 'merge', author, parent });
    expect(await provider.getCommitFiles(slug, merge)).toEqual([
      { path: 'greeting.txt', status: 'renamed', previousPath: 'hello.txt' },
    ]);
    expect(await provider.getCommitFiles(slug, merge, c3)).toEqual([]);
  });

  it('recognizes a file that was edited in the commit that moved it', async () => {
    const body = 'first line\nsecond line\nthird line\nfourth line\n';
    await fs.promises.writeFile('/notes.md', body);
    await git.add({ fs, dir: '/', filepath: 'notes.md' });
    await git.commit({ fs, dir: '/', message: 'c4: add notes', author });
    await fs.promises.unlink('/notes.md');
    await git.remove({ fs, dir: '/', filepath: 'notes.md' });
    await fs.promises.writeFile('/docs/guide.md', `${body}fifth line\n`);
    await git.add({ fs, dir: '/', filepath: 'docs/guide.md' });
    await fs.promises.writeFile('/unrelated.md', 'something else entirely\n');
    await git.add({ fs, dir: '/', filepath: 'unrelated.md' });
    const c5 = await git.commit({ fs, dir: '/', message: 'c5: move and extend notes', author });

    const changes = await provider.getCommitFiles(slug, c5);

    expect(changes).toHaveLength(2);
    expect(changes).toEqual(
      expect.arrayContaining([
        { path: 'docs/guide.md', status: 'renamed', previousPath: 'notes.md' },
        { path: 'unrelated.md', status: 'added' },
      ]),
    );
  });

  describe('previousPath', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);

    /** Commits exactly these files, by path; `parent` defaults to the tip. */
    async function commit(files: Record<string, string>, parent?: string[]): Promise<string> {
      for (const path of await git.listFiles({ fs, dir: '/' })) {
        await git.remove({ fs, dir: '/', filepath: path });
      }
      for (const [filepath, text] of Object.entries(files)) {
        const oid = await git.writeBlob({ fs, dir: '/', blob: new TextEncoder().encode(text) });
        await git.updateIndex({ fs, dir: '/', filepath, oid, add: true, mode: 0o100644 });
      }
      return git.commit({ fs, dir: '/', message: 'files', author, parent });
    }

    it('names the path that a file had before the commit', async () => {
      expect(await provider.previousPath(slug, 'greeting.txt', c3, c2)).toBe('hello.txt');
    });

    it('names none for a file that was there already, or that is new', async () => {
      expect(await provider.previousPath(slug, 'hello.txt', c2, c1)).toBeNull();
      const next = await commit({ 'greeting.txt': 'one\ntwo\n', 'new.txt': 'one\ntwo\n' });
      expect(await provider.previousPath(slug, 'new.txt', next, c3)).toBeNull(); // a copy
    });

    // The changed files of a merge are those since its first parent.
    it('looks at the parent that is asked for', async () => {
      const text = lines.join('');
      const base = await commit({ 'old.ts': text, 'other.ts': 'x\n' });
      const main = await commit({ 'new.ts': text, 'other.ts': 'x\n' }, [base]);
      const side = await commit({ 'old.ts': `${text}more\n`, 'other.ts': 'x\n' }, [base]);
      const merge = await commit({ 'new.ts': `${text}more\n`, 'other.ts': 'x\n' }, [main, side]);

      expect(await provider.previousPath(slug, 'new.ts', merge, main)).toBeNull();
      expect(await provider.previousPath(slug, 'new.ts', merge, side)).toBe('old.ts');
    });

    it('takes the first of two that are equally alike, as git does', async () => {
      const copies = { LICENSE: lines.join(''), 'app/COPYING': lines.join('') };
      const before = await commit({ ...copies, 'app/main.ts': 'x\n' });
      const after = await commit({ 'legal.txt': lines.slice(1).join(''), 'app/main.ts': 'x\n' });

      expect(await provider.previousPath(slug, 'legal.txt', after, before)).toBe('LICENSE');
    });

    it('names the same one for both files that it was split into', async () => {
      const before = await commit({ 'old.ts': lines.join('') });
      const halves = { 'a.ts': lines.slice(0, 12).join(''), 'b.ts': lines.slice(8).join('') };
      const after = await commit(halves);

      expect(await provider.previousPath(slug, 'a.ts', after, before)).toBe('old.ts');
      expect(await provider.previousPath(slug, 'b.ts', after, before)).toBe('old.ts');
    });

    it('compares an edited file with all that are gone, however many', async () => {
      const gone = Object.fromEntries(
        Array.from({ length: 120 }, (_, i) => [`gone/${i}.js`, `${i}\n`.repeat(20)]),
      );
      const before = await commit({ ...gone, 'src/shop.js': lines.join('') });
      const after = await commit({ 'src/shop.ts': lines.join('').replace('line 3', 'typed 3') });

      expect(await provider.previousPath(slug, 'src/shop.ts', after, before)).toBe('src/shop.js');
    });

    it('reads each file that is gone only once for all that have moved', async () => {
      const files = (name: string, last: string): Record<string, string> =>
        Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [`${name}${i}.ts`, `${i}\n`.repeat(20) + last]),
        );
      const before = await commit(files('old', ''));
      const after = await commit(files('new', 'more\n'));

      const reads = vi.spyOn(git, 'readBlob');
      for (let i = 0; i < 10; i++) {
        const previous = await provider.previousPath(slug, `new${i}.ts`, after, before);
        expect(previous).toBe(`old${i}.ts`);
      }
      expect(reads).toHaveBeenCalledTimes(20);
      reads.mockRestore();
    });
  });

  it('reports modified files and recurses into nested subtrees', async () => {
    // Root-level edit (c2 changed hello.txt's content).
    expect(await provider.getCommitFiles(slug, c2)).toEqual([
      { path: 'hello.txt', status: 'modified' },
    ]);

    // A change deep in a subtree is found by the oid-pruned recursion, with the
    // unrelated root files skipped.
    await fs.promises.writeFile('/src/lib/util.ts', 'export const a = 1;\n');
    await git.add({ fs, dir: '/', filepath: 'src/lib/util.ts' });
    const c4 = await git.commit({ fs, dir: '/', message: 'c4: add nested', author });
    expect(await provider.getCommitFiles(slug, c4)).toEqual([
      { path: 'src/lib/util.ts', status: 'added' },
    ]);

    await fs.promises.writeFile('/src/lib/util.ts', 'export const a = 2;\n');
    await git.add({ fs, dir: '/', filepath: 'src/lib/util.ts' });
    const c5 = await git.commit({ fs, dir: '/', message: 'c5: edit nested', author });
    expect(await provider.getCommitFiles(slug, c5)).toEqual([
      { path: 'src/lib/util.ts', status: 'modified' },
    ]);
  });

  it('skips gitlink (submodule) entries, reporting only tracked files', async () => {
    // A gitlink can't be staged through the high-level API, so write the tree
    // objects directly: one tracked file changes, and a submodule is added.
    const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
    const v1 = await git.writeBlob({ fs, dir: '/', blob: enc('one\n') });
    const v2 = await git.writeBlob({ fs, dir: '/', blob: enc('two\n') });
    const parentTree = await git.writeTree({
      fs,
      dir: '/',
      tree: [{ mode: '100644', path: 'keep.txt', oid: v1, type: 'blob' }],
    });
    const parent = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'p', tree: parentTree, parent: [], author, committer: author },
    });
    const childTree = await git.writeTree({
      fs,
      dir: '/',
      tree: [
        { mode: '100644', path: 'keep.txt', oid: v2, type: 'blob' },
        { mode: '160000', path: 'submodule', oid: parent, type: 'commit' }, // a gitlink
      ],
    });
    const child = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'c', tree: childTree, parent: [parent], author, committer: author },
    });

    // keep.txt is reported; the added gitlink is skipped (no blob to read), so
    // downstream walks never try to fetch it.
    expect(await provider.getCommitFiles(slug, child)).toEqual([
      { path: 'keep.txt', status: 'modified' },
    ]);
  });

  it('records the removal when a tracked path becomes a submodule', async () => {
    const enc = (text: string): Uint8Array => new TextEncoder().encode(text);
    const blob = await git.writeBlob({ fs, dir: '/', blob: enc('hi\n') });
    const parentTree = await git.writeTree({
      fs,
      dir: '/',
      tree: [{ mode: '100644', path: 'mod.ts', oid: blob, type: 'blob' }],
    });
    const parent = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'p', tree: parentTree, parent: [], author, committer: author },
    });
    // The same path is now a gitlink — the file was replaced by a submodule.
    const childTree = await git.writeTree({
      fs,
      dir: '/',
      tree: [{ mode: '160000', path: 'mod.ts', oid: parent, type: 'commit' }],
    });
    const child = await git.writeCommit({
      fs,
      dir: '/',
      commit: { message: 'c', tree: childTree, parent: [parent], author, committer: author },
    });

    // The blob is gone; the gitlink that replaced it is skipped, but the removal
    // must still be reported so downstream walks don't keep the file alive.
    expect(await provider.getCommitFiles(slug, child)).toEqual([
      { path: 'mod.ts', status: 'removed' },
    ]);
    // Its commit is in another repository, which does not make this clone a partial one.
    await expect(provider.getFileAtRef(slug, 'mod.ts', child)).rejects.toMatchObject({
      kind: 'not-found',
    });
  });

  it('names another source once the folder is opened again', () => {
    const source = provider.sourceOf(slug);
    expect(source).toBeTruthy();
    expect(provider.sourceOf(slug)).toBe(source);

    TestBed.inject(LocalRepos).register('demo', { promises: fs.promises });
    expect(provider.sourceOf(slug)).not.toBe(source);
    expect(provider.sourceOf({ ...slug, repo: 'ghost' })).toBeNull();
  });

  it('fails with guidance when the folder is not connected', async () => {
    await expect(
      provider.getMetadata({ provider: 'local', owner: 'local', repo: 'ghost' }),
    ).rejects.toMatchObject({ kind: 'disconnected' });
  });

  /** Where the object database keeps an object that is not in a pack. */
  const looseFile = (oid: string): string => `/.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`;

  // The history walks take a missing file for the beginning of its history, so
  // whatever else goes wrong must not look like one.
  describe('what could not be read is not reported as missing', () => {
    /**
     * Opens the folder, to be lost (moved, unplugged, permission withdrawn) after `reads`
     * reads. Afresh each time: a provider never reads a directory twice.
     */
    function openUntil(reads: number): { lost(): boolean } {
      TestBed.resetTestingModule();
      provider = TestBed.inject(LocalGitProvider);
      const guarded = Object.entries(fs.promises).map(([name, run]) => [
        name,
        (...args: unknown[]) =>
          --reads < 0
            ? Promise.reject(fsError('ENOENT', String(args[0])))
            : (run as (...args: unknown[]) => unknown).apply(fs.promises, args),
      ]);
      TestBed.inject(LocalRepos).register('demo', { promises: Object.fromEntries(guarded) });
      return { lost: () => reads < 0 };
    }

    it.each<[string, () => Promise<unknown>]>([
      ['the branch', () => provider.getMetadata(slug)],
      ['the branches', () => provider.listBranches(slug)],
      ['the tags', () => provider.listTags(slug)],
      ['the files', () => provider.getTree(slug, 'main')],
      ['an earlier version', () => provider.getFileAtRef(slug, 'hello.txt', c1)],
      ['the commits', () => provider.listCommits(slug, { ref: 'main' })],
      [
        'the history of a file',
        () => provider.listCommits(slug, { ref: 'main', path: 'hello.txt' }),
      ],
      ['its last change', () => provider.lastChange(slug, 'hello.txt', c2)],
      ['a commit', () => provider.getCommit(slug, c2)],
      ['the files of a commit', () => provider.getCommitFiles(slug, c3)],
    ])('says so when the folder is lost while reading %s', async (_, ask) => {
      await git.tag({ fs, dir: '/', ref: 'v1', object: c1 });
      openUntil(Infinity);
      const answer = await ask();
      for (let reads = 0; ; reads++) {
        const folder = openUntil(reads);
        const result = await ask().catch((error) => error.kind);
        if (!folder.lost()) return expect(result).toEqual(answer);
        // Once everything is read, losing the folder does no harm.
        if (result !== 'disconnected') expect(result).toEqual(answer);
      }
    });

    it('says so when a version is left out of a partial clone', async () => {
      const { oid } = await git.hashBlob({ object: 'one\n' });
      await fs.promises.unlink(looseFile(oid));
      await expect(provider.getFileAtRef(slug, 'hello.txt', c1)).rejects.toMatchObject({
        kind: 'unknown',
        message: expect.stringContaining('partial clone'),
      });
      await expect(provider.getFileAtRef(slug, 'hello.txt', c2)).resolves.toBeDefined();
    });

    it('knows an unknown commit and an unknown branch', async () => {
      const unknown = 'deadbeef'.repeat(5);
      const message = 'Commit deadbee was not found in this repository.';
      await expect(provider.getCommit(slug, unknown)).rejects.toThrow(message);
      await expect(provider.getFileAtRef(slug, 'hello.txt', unknown)).rejects.toThrow(message);
      await expect(provider.lastChange(slug, 'hello.txt', unknown)).rejects.toThrow(message);
      await expect(provider.getTree(slug, 'gone')).rejects.toMatchObject({
        kind: 'invalid-ref',
        message: 'Ref "gone" was not found in this repository.',
      });
      await git.branch({ fs, dir: '/', ref: 'gone' }); // it may be created later
      await expect(provider.getTree(slug, 'gone')).resolves.toBeDefined();
    });
  });

  it('knows that a path was a directory, or lay below a file, at another commit', async () => {
    await fs.promises.writeFile('/docs/guide.md', 'a guide\n');
    await git.add({ fs, dir: '/', filepath: 'docs/guide.md' });
    const c4 = await git.commit({ fs, dir: '/', message: 'c4: add docs', author });

    await expect(provider.getFileAtRef(slug, 'docs/guide.md', c4)).resolves.toBeDefined();
    for (const path of ['docs', 'greeting.txt/guide.md', 'docs/guide.md/deeper']) {
      await expect(provider.getFileAtRef(slug, path, c4)).rejects.toMatchObject({
        kind: 'not-found',
      });
    }
  });

  it('reads a history with a file name that the library refuses', async () => {
    const { commit } = await git.readCommit({ fs, dir: '/', oid: c3 });
    const odd = await writeFolder(['...', 'greeting.txt']);
    const c4 = await git.commit({ fs, dir: '/', message: 'c4: by accident', author, tree: odd });
    const c5 = await git.commit({ fs, dir: '/', message: 'c5: undo', author, tree: commit.tree });

    const { entries } = await provider.getTree(slug, c4);
    expect(entries.map(({ path }) => path)).toEqual(['...', 'greeting.txt']);
    expect(await provider.getCommitFiles(slug, c5)).toEqual([{ path: '...', status: 'removed' }]);
    const commits = await provider.listCommits(slug, { path: 'greeting.txt' });
    expect(commits.map(({ sha }) => sha)).toEqual([c3]);
  });

  it('keeps to the commit that was opened when its branch moves on', async () => {
    await provider.getTree(slug, 'main');

    await fs.promises.writeFile('/greeting.txt', 'committed in the terminal\n');
    await git.add({ fs, dir: '/', filepath: 'greeting.txt' });
    const c4 = await git.commit({ fs, dir: '/', message: 'c4', author });

    const newest = async (path?: string): Promise<string> =>
      (await provider.listCommits(slug, { ref: 'main', path }))[0].sha;
    expect([await newest(), await newest('greeting.txt')]).toEqual([c3, c3]);
    expect((await provider.lastChange(slug, 'greeting.txt', 'main'))?.sha).toBe(c3);

    TestBed.inject(LocalRepos).register('demo', { promises: fs.promises }); // reloaded
    expect([await newest(), await newest('greeting.txt')]).toEqual([c4, c4]);
  });

  it('lists the commits in the order of `git log`, whatever their dates are', async () => {
    const commit = (message: string, timestamp: number, parent: string[]): Promise<string> =>
      git.commit({ fs, dir: '/', message, author: { ...author, timestamp }, parent });
    const noon = 2_000_000_000;
    const base = await commit('base', noon, [c3]);
    const slow = await commit('made on a machine whose clock is slow', noon - 60, [base]);
    const one = await commit('one', noon + 60, [base]);
    const two = await commit('two, at the same time', noon + 60, [base]);
    const tip = await commit('merge', noon + 120, [one, two, slow]);

    const listed = async (perPage: number, page: number): Promise<string[]> =>
      (await provider.listCommits(slug, { ref: tip, perPage, page })).map(({ sha }) => sha);
    const expected = [tip, one, two, base, slow, c3, c2, c1]; // `base` only once
    expect(await listed(6, 1)).toEqual(expected.slice(0, 6));
    expect(await listed(6, 2)).toEqual(expected.slice(6));
  });

  describe('with the objects in a pack', () => {
    /**
     * Moves the objects into a pack, as `git gc` does, and tells where that is. `lost` is in
     * none, as in a partial clone.
     */
    async function pack(lost?: string): Promise<string> {
      const oids: string[] = [];
      for (const dir of await fs.promises.readdir('/.git/objects')) {
        if (dir.length !== 2) continue;
        for (const rest of await fs.promises.readdir(`/.git/objects/${dir}`)) oids.push(dir + rest);
      }
      const packed = oids.filter((oid) => oid !== lost);
      const { filename } = await git.packObjects({ fs, dir: '/', oids: packed, write: true });
      await git.indexPack({ fs, dir: '/', filepath: `.git/objects/pack/${filename}` });
      for (const oid of oids) await fs.promises.unlink(looseFile(oid));
      for (const dir of new Set(oids.map((oid) => oid.slice(0, 2)))) {
        await fs.promises.rmdir(`/.git/objects/${dir}`);
      }
      return `/.git/objects/pack/${filename}`;
    }

    /** Leaves the first half of a file, as if it was still being copied. Then it can be completed. */
    async function halve(path: string): Promise<() => Promise<void>> {
      const whole = (await fs.promises.readFile(path)) as Uint8Array;
      await fs.promises.writeFile(path, whole.slice(0, whole.length >> 1));
      return () => fs.promises.writeFile(path, whole);
    }

    /** Where the only file of this type in `objects/pack` is. */
    async function packFile(type: string): Promise<string> {
      const names = await fs.promises.readdir('/.git/objects/pack');
      return `/.git/objects/pack/${names.find((name) => name.endsWith(type))}`;
    }

    /**
     * Opens the folder. The first `failures` reads of a pack index fail, and it takes `ms` to
     * find a file.
     */
    function openPacked({ failures = 0, ms = 0 } = {}): { indexReads(): number } {
      let reads = 0;
      const readFile: FsLike['promises']['readFile'] = async (path, options) => {
        if (path.endsWith('.idx') && ++reads <= failures) throw fsError('ENOENT', path);
        return fs.promises.readFile(path, options);
      };
      const stat: FsLike['promises']['stat'] = async (path) => {
        if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
        return fs.promises.stat(path);
      };
      const disk = { promises: { ...fs.promises, readFile, stat } };
      TestBed.inject(LocalRepos).register('demo', createFsaFs(handleOf(disk)));
      return { indexReads: () => reads };
    }

    it('finds those that `git gc` moves there while the folder is open', async () => {
      TestBed.inject(LocalRepos).register('demo', createFsaFs(handleOf(fs)));
      // Looks through the packs, of which there are none yet.
      await expect(provider.getCommit(slug, 'deadbeef'.repeat(5))).rejects.toThrow();
      await provider.getCommit(slug, c2.slice(0, 7)); // in a directory that is deleted now
      await pack();

      const version = await provider.getFileAtRef(slug, 'hello.txt', c1);
      expect(version).toMatchObject({ kind: 'text', text: 'one\n' });
      expect((await provider.getCommit(slug, c2.slice(0, 7))).sha).toBe(c2);
    });

    // A long history has a hundred thousand objects, and each trip to the disk takes time.
    // What the library asks for ahead of every object has changed before.
    it('does not go to the disk again for what it has read', async () => {
      await pack();
      TestBed.inject(LocalRepos).register('demo', createFsaFs(handleOf(fs)));
      const read = async (): Promise<void> => {
        await provider.getFileAtRef(slug, 'hello.txt', c1);
        await provider.getCommitFiles(slug, c3);
      };
      for (let round = 0; round < 3; round++) await read();

      const disk = [
        vi.spyOn(fs.promises, 'readFile'),
        vi.spyOn(fs.promises, 'readdir'),
        vi.spyOn(fs.promises, 'stat'),
      ];
      await read();
      expect(disk.flatMap(({ mock }) => mock.calls.map(([path]) => path))).toEqual([]);
    });

    // Three commits and their trees are read, then the trees compared.
    it.each([
      ['after each step of 20 ms', 20, 10, 12],
      ['after some steps of 4 ms', 4, 3, 6],
    ])('lets the page draw and answer clicks during a long walk, %s', async (_, ms, min, max) => {
      let clock = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => (clock += ms));
      await pack();
      openPacked();

      let running = true;
      const walk = provider.primeHistories(slug, 'main').finally(() => (running = false));
      let turns = 0;
      for (; running; turns++) {
        await new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = resolve;
          port2.postMessage(null);
        });
      }
      await walk;
      expect(turns).toBeGreaterThanOrEqual(min);
      expect(turns).toBeLessThanOrEqual(max);
    });

    it('goes on after an index that could not be read once', async () => {
      await pack();
      openPacked({ failures: 1 });
      await expect(provider.getFileAtRef(slug, 'hello.txt', c1)).resolves.toMatchObject({
        text: 'one\n',
      });
    });

    it('does not load the packs again for every object that is missing', async () => {
      const { oid } = await git.hashBlob({ object: 'one\n' });
      await pack(oid);
      const folder = openPacked();
      for (let i = 0; i < 3; i++) {
        await expect(provider.getFileAtRef(slug, 'hello.txt', c1)).rejects.toThrow('partial clone');
      }
      expect(folder.indexReads()).toBe(1);
    });

    // Unlike git, a program that copies or syncs a folder may write a file in place.
    it.each([
      ['.pack', 0.5],
      ['.idx', 0],
    ])('reads a %s that was still being written once it is complete', async (type, share) => {
      await pack();
      const path = await packFile(type);
      const whole = (await fs.promises.readFile(path)) as Uint8Array;
      await fs.promises.writeFile(path, whole.slice(0, whole.length * share));
      const folder = openPacked({ ms: 1 });
      const read = (ref: string) => provider.getFileAtRef(slug, 'hello.txt', ref);
      await expect(read(c1)).rejects.toThrow('This repository could not be read');

      await fs.promises.writeFile(path, whole);
      const reads = folder.indexReads();
      const versions = await Promise.all([read(c1), read(c2)]); // that fail at the same time
      expect(versions).toMatchObject([{ text: 'one\n' }, { text: 'one\ntwo\n' }]);
      expect(folder.indexReads()).toBe(reads + 1);
    });

    // The page asks for many things at once, so a read can outlast the cache it began with.
    it('reads a pack once it is complete, whichever read notices that', async () => {
      const complete = await halve(await pack());
      const c4 = await git.commit({ fs, dir: '/', message: 'c4', author });
      const completeSecond = await halve(await pack());
      openPacked();
      const stat = fs.promises.stat;
      let goOn: (() => void) | undefined;
      vi.spyOn(fs.promises, 'stat').mockImplementation(async (path) => {
        if (path === '/.git/HEAD') await new Promise<void>((resolve) => (goOn = resolve));
        return stat.call(fs.promises, path);
      });

      // Has met the second pack, and looks whether the folder is still there.
      const slow = provider.getCommit(slug, c4).catch((error) => error);
      await vi.waitFor(() => expect(goOn).toBeDefined());
      vi.mocked(fs.promises.stat).mockImplementation(stat);
      await expect(provider.getCommit(slug, c1)).rejects.toThrow('could not be read');
      await complete();
      await provider.getCommit(slug, c1); // with a new cache
      await expect(provider.getCommit(slug, c4)).rejects.toThrow('could not be read');
      await completeSecond();
      goOn!();
      await slow;
      await expect(provider.getCommit(slug, c4)).resolves.toMatchObject({ sha: c4 });
    });

    it('does not load a damaged pack again for every object in it', async () => {
      await pack();
      const bytes = (await fs.promises.readFile(await packFile('.pack'))) as Uint8Array;
      bytes[bytes.length >> 1] ^= 1;
      const folder = openPacked();
      for (const version of [c1, c2]) {
        await expect(provider.getFileAtRef(slug, 'hello.txt', version)).rejects.toThrow(
          'This repository could not be read: Packfile payload corrupted',
        );
      }
      expect(folder.indexReads()).toBe(1);
    });
  });

  // Its oldest commits still name their parents, which `git clone --depth` left out.
  describe('a shallow clone', () => {
    it('begins with its oldest commit, and says that there is more', async () => {
      await fs.promises.writeFile('/.git/shallow', `${c2}\n`);
      await fs.promises.unlink(looseFile(c1));

      const commits = await provider.listCommits(slug, { ref: 'main' });
      expect(commits.map(({ sha, parentShas }) => [sha, parentShas])).toEqual([
        [c3, [c2]],
        [c2, [c1]],
      ]);
      expect(await provider.getCommitFiles(slug, c2)).toEqual([
        { path: 'hello.txt', status: 'added' },
      ]);
      const message = expect.stringContaining('not part of this shallow clone');
      await expect(provider.getFileAtRef(slug, 'hello.txt', c1)).rejects.toMatchObject({
        kind: 'not-found',
        message,
      });
      const error = { kind: 'invalid-ref', message };
      await expect(provider.getTree(slug, c1)).rejects.toMatchObject(error);
      // Nobody can tell what else was left out.
      for (const id of [c1, c1.slice(0, 7), 'deadbeef'.repeat(5), 'abcdef1']) {
        await expect(provider.getCommit(slug, id)).rejects.toMatchObject(error);
      }
      await expect(provider.getTree(slug, 'gone')).rejects.toThrow('not found in this repository');
    });

    // The history of every file ends there. Whatever is missing takes a look at every pack.
    it('looks for a parent that was left out only once', async () => {
      await fs.promises.writeFile('/.git/shallow', `${c2}\n`);
      await fs.promises.unlink(looseFile(c1));
      TestBed.inject(LocalRepos).register('demo', createFsaFs(handleOf(fs)));
      const read = () => provider.getFileAtRef(slug, 'hello.txt', c1);
      await expect(read()).rejects.toMatchObject({ kind: 'not-found' });

      const stat = vi.spyOn(fs.promises, 'stat');
      await expect(read()).rejects.toMatchObject({ kind: 'not-found' });
      expect(stat.mock.calls).toEqual([['/.git/shallow'], ['/.git/shallow']]);
    });

    it('goes on where the parent is there all the same, by way of another branch', async () => {
      const ref = 'refs/heads/side';
      const side = await git.commit({ fs, dir: '/', message: 'side', author, ref, parent: [c1] });
      await fs.promises.writeFile('/.git/shallow', `${side}\n`);

      expect(await provider.getCommitFiles(slug, side)).toEqual([
        { path: 'greeting.txt', status: 'renamed', previousPath: 'hello.txt' },
      ]);
      await expect(provider.getFileAtRef(slug, 'hello.txt', c1)).resolves.toBeDefined();
    });

    it('takes no other missing commit for one that was left out', async () => {
      await fs.promises.writeFile('/.git/shallow', `${c1}\n`);
      await fs.promises.unlink(looseFile(c2));

      const error = { kind: 'invalid-ref', message: expect.stringContaining(c2.slice(0, 7)) };
      await expect(provider.getCommitFiles(slug, c3)).rejects.toMatchObject(error);
      await expect(provider.getFileAtRef(slug, 'hello.txt', c2)).rejects.toMatchObject(error);
    });
  });
});

/** A directory handle as the browser gives it, over an in-memory fs. */
function handleOf(fs: FsLike, path = ''): FileSystemDirectoryHandle {
  const child = async (name: string, type: 'file' | 'dir'): Promise<string> => {
    const found = await fs.promises.stat(`${path}/${name}`).catch(() => null);
    if (found?.type === type) return `${path}/${name}`;
    throw Object.assign(new Error(name), { name: found ? 'TypeMismatchError' : 'NotFoundError' });
  };
  const handle = {
    getDirectoryHandle: async (name: string) => handleOf(fs, await child(name, 'dir')),
    getFileHandle: async (name: string) => {
      const file = await child(name, 'file');
      const getFile = async () => {
        const { size, mtimeMs: lastModified } = await fs.promises.stat(file);
        const arrayBuffer = async () =>
          new Uint8Array((await fs.promises.readFile(file)) as Uint8Array).buffer;
        return { size, lastModified, arrayBuffer };
      };
      return { getFile };
    },
    async *keys() {
      const names = await fs.promises.readdir(path || '/').catch(() => null);
      // The errors of the browser have a number for a code.
      if (!names) throw Object.assign(new Error(path), { name: 'NotFoundError', code: 8 });
      yield* names;
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}
