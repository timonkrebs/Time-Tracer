import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter, withComponentInputBinding } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import git from 'isomorphic-git';

import { GIT_PROVIDERS } from '../../core/git/git-provider';
import { GithubProvider } from '../../core/git/github/github-provider';
import { FsLike } from '../../core/git/local/fsa-fs';
import { LocalGitProvider } from '../../core/git/local/local-provider';
import { LocalRepos } from '../../core/git/local/local-repos';
import { createMemFs } from '../../core/git/local/mem-fs';
import { HunkOriginCandidate, RepoStore } from '../../core/store/repo-store';
import { routes as appRoutes } from '../../app.routes';
import { BranchExplorer } from './branch-explorer';
import { BranchPicker } from './branch-picker';
import { DiffView } from './diff-view';
import { FileHistory } from './file-history';
import { FileTree } from './file-tree';
import { FileView } from './file-view';
import { OwnershipPanel } from './ownership-panel';
import { ViewerPage } from './viewer-page';

const NEW_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const OLD_SHA = 'ffeeddccbbaa99887766554433221100ffeeddcc';
const RENAME_SHA = 'beadfeedbeadfeedbeadfeedbeadfeedbeadfeed';
const RUN_SHA = '1111111111111111111111111111111111111111';
const MIDDLE_SHA = '2222222222222222222222222222222222222222';
const ROOT_SHA = '3333333333333333333333333333333333333333';
const MOVE_EDIT_SHA = '4444444444444444444444444444444444444444';
const MOVE_SHA = '5555555555555555555555555555555555555555';
const MOVE_ROOT_SHA = '6666666666666666666666666666666666666666';
// src/gap.ts: rewritten by GAP_NEW, whose parent (GAP_GHOST) never touched the
// file and so is absent from its history — the case where the before side must
// still be annotated from the previous commit that did touch it (GAP_OLD).
const GAP_NEW_SHA = '7777777777777777777777777777777777777777';
const GAP_OLD_SHA = '8888888888888888888888888888888888888888';
const GAP_GHOST_SHA = '9999999999999999999999999999999999999999';

const NEW_COMMIT = {
  sha: NEW_SHA,
  html_url: `https://github.com/acme/rocket/commit/${NEW_SHA}`,
  commit: {
    message: 'docs: update readme\n\nExplain why the launch text changed.',
    author: { name: 'Ada', email: 'ada@example.com', date: '2026-06-01T00:00:00Z' },
  },
  parents: [{ sha: OLD_SHA }],
};

const OLD_COMMIT = {
  sha: OLD_SHA,
  html_url: `https://github.com/acme/rocket/commit/${OLD_SHA}`,
  commit: {
    message: 'docs: initial readme',
    author: { name: 'Grace', email: 'grace@example.com', date: '2026-01-01T00:00:00Z' },
  },
  parents: [],
};

const RENAME_COMMIT = {
  sha: RENAME_SHA,
  html_url: `https://github.com/acme/rocket/commit/${RENAME_SHA}`,
  commit: {
    message: 'refactor: rename thruster to engine',
    author: { name: 'Ada', email: 'ada@example.com', date: '2026-03-01T00:00:00Z' },
  },
  parents: [{ sha: OLD_SHA }],
};

const RUN_COMMIT = {
  sha: RUN_SHA,
  html_url: `https://github.com/acme/rocket/commit/${RUN_SHA}`,
  commit: {
    message: 'feat: update edge lines',
    author: { name: 'Ada', email: 'ada@example.com', date: '2026-07-01T00:00:00Z' },
  },
  parents: [{ sha: MIDDLE_SHA }],
};

const MIDDLE_COMMIT = {
  sha: MIDDLE_SHA,
  html_url: `https://github.com/acme/rocket/commit/${MIDDLE_SHA}`,
  commit: {
    message: 'chore: touch middle line',
    author: { name: 'Grace', email: 'grace@example.com', date: '2026-06-20T00:00:00Z' },
  },
  parents: [{ sha: ROOT_SHA }],
};

const ROOT_COMMIT = {
  sha: ROOT_SHA,
  html_url: `https://github.com/acme/rocket/commit/${ROOT_SHA}`,
  commit: {
    message: 'feat: add multi file',
    author: { name: 'Grace', email: 'grace@example.com', date: '2026-06-10T00:00:00Z' },
  },
  parents: [],
};

const MOVE_EDIT_COMMIT = {
  sha: MOVE_EDIT_SHA,
  html_url: `https://github.com/acme/rocket/commit/${MOVE_EDIT_SHA}`,
  commit: {
    message: 'fix: edit moved line',
    author: { name: 'Ada', email: 'ada@example.com', date: '2026-08-03T00:00:00Z' },
  },
  parents: [{ sha: MOVE_SHA }],
};

const MOVE_COMMIT = {
  sha: MOVE_SHA,
  html_url: `https://github.com/acme/rocket/commit/${MOVE_SHA}`,
  commit: {
    message: 'refactor: move line block',
    author: { name: 'Grace', email: 'grace@example.com', date: '2026-08-02T00:00:00Z' },
  },
  parents: [{ sha: MOVE_ROOT_SHA }],
};

const MOVE_ROOT_COMMIT = {
  sha: MOVE_ROOT_SHA,
  html_url: `https://github.com/acme/rocket/commit/${MOVE_ROOT_SHA}`,
  commit: {
    message: 'feat: add move fixture',
    author: { name: 'Grace', email: 'grace@example.com', date: '2026-08-01T00:00:00Z' },
  },
  parents: [],
};

const GAP_NEW_COMMIT = {
  sha: GAP_NEW_SHA,
  html_url: `https://github.com/acme/rocket/commit/${GAP_NEW_SHA}`,
  commit: {
    message: 'refactor: rewrite gap',
    author: { name: 'Ada', email: 'ada@example.com', date: '2026-09-09T00:00:00Z' },
  },
  // The parent is a commit that did not touch gap.ts, so it is absent below.
  parents: [{ sha: GAP_GHOST_SHA }],
};

const GAP_OLD_COMMIT = {
  sha: GAP_OLD_SHA,
  html_url: `https://github.com/acme/rocket/commit/${GAP_OLD_SHA}`,
  commit: {
    message: 'feat: add gap',
    author: { name: 'Grace', email: 'grace@example.com', date: '2026-02-02T00:00:00Z' },
  },
  parents: [],
};

// PAGED.md: a full page of history (30 commits) plus one older root commit, to
// exercise pagination ("Load all") and blame re-attribution as older commits
// arrive. Version at commit i has lines L0…L(30-i); each newer commit appends
// one line, so line 1 (L0) is born in the oldest commit — beyond page one.
// Hex-only (like real shas): the viewer drops `?at=` values that can't be one.
const pagedSha = (i: number): string => `9a9ed${String(i).padStart(35, '0')}`;
const PAGED_COMMITS = Array.from({ length: 31 }, (_, i) => ({
  sha: pagedSha(i),
  html_url: `https://github.com/acme/rocket/commit/${pagedSha(i)}`,
  commit: {
    message: `paged commit ${i}`,
    author:
      i === 30
        ? { name: 'Zoe', email: 'zoe@example.com', date: '2020-01-01T00:00:00Z' }
        : { name: 'Ada', email: 'ada@example.com', date: '2026-01-01T00:00:00Z' },
  },
  parents: i < 30 ? [{ sha: pagedSha(i + 1) }] : [],
}));
const pagedTextFor = (i: number): string =>
  Array.from({ length: 31 - i }, (_, k) => `L${k}`).join('\n') + '\n';
/** The contents of a file that the same commits have changed. */
const pagedFile = (path: string, textFor: (i: number) => string) => (url: URL) => {
  const i = PAGED_COMMITS.findIndex((c) => c.sha === url.searchParams.get('ref'));
  if (i === -1) return undefined;
  const text = textFor(i);
  return {
    type: 'file',
    path,
    sha: `blob-paged-${i}`,
    size: text.length,
    content: btoa(text),
    encoding: 'base64',
  };
};

@Component({ template: '' })
class StartPage {}

/**
 * Integration tests of the full viewer pipeline: route → input binding →
 * store → provider (stubbed fetch) → rendered tree/file/history DOM.
 */
describe('ViewerPage (integration)', () => {
  let harness: RouterTestingHarness;
  let router: Router;

  /**
   * Fixtures keyed by API pathname. Function values receive the full URL so
   * a fixture can vary by query params (e.g. contents at different refs).
   */
  const fixtures: Record<string, unknown | ((url: URL) => unknown)> = {
    '/repos/acme/rocket': {
      name: 'rocket',
      full_name: 'acme/rocket',
      description: 'a rocket',
      default_branch: 'main',
      html_url: 'https://github.com/acme/rocket',
      stargazers_count: 3,
      fork: false,
      owner: { login: 'acme' },
    },
    '/repos/acme/rocket/git/trees/main': {
      truncated: false,
      tree: [
        { path: 'src', type: 'tree', sha: 'tree1' },
        { path: 'src/engine.ts', type: 'blob', sha: 'blob1', size: 24 },
        { path: 'src/multi.ts', type: 'blob', sha: 'blob-multi', size: 14 },
        { path: 'src/move.ts', type: 'blob', sha: 'blob-move', size: 18 },
        { path: 'README.md', type: 'blob', sha: 'blob2', size: 14 },
      ],
    },
    '/repos/acme/rocket/branches': [{ name: 'dev' }, { name: 'main' }],
    '/repos/acme/rocket/git/trees/dev': {
      truncated: false,
      tree: [{ path: 'DEV_NOTES.md', type: 'blob', sha: 'blob-dev', size: 9 }],
    },
    '/repos/acme/rocket/git/blobs/blob2': {
      sha: 'blob2',
      size: 17,
      content: btoa('# Rocket v0\n\nGo!\n'),
      encoding: 'base64',
    },
    '/repos/acme/rocket/git/blobs/blob0': {
      sha: 'blob0',
      size: 24,
      content: btoa('export const thrust = 0;\nexport const unit = 1;\n'),
      encoding: 'base64',
    },
    '/repos/acme/rocket/git/blobs/blob1': {
      sha: 'blob1',
      size: 24,
      content: btoa('export const thrust = 1;\nexport const unit = 1;\n'),
      encoding: 'base64',
    },
    '/repos/acme/rocket/git/blobs/blob-multi': {
      sha: 'blob-multi',
      size: 14,
      content: btoa('A\nb\nc\nd\ne\nf\nG\n'),
      encoding: 'base64',
    },
    '/repos/acme/rocket/git/blobs/blob-move': {
      sha: 'blob-move',
      size: 18,
      content: btoa('A\nC\nB changed\n'),
      encoding: 'base64',
    },
    // Per-path histories: engine.ts was created by a rename; thruster.ts is
    // its predecessor, last touched at the root commit.
    '/repos/acme/rocket/commits': (url: URL) => {
      const path = url.searchParams.get('path');
      const ref = url.searchParams.get('sha');
      const from = <T extends { sha: string }>(...commits: T[]): T[] =>
        commits.slice(
          Math.max(
            0,
            commits.findIndex((c) => c.sha === ref),
          ),
        );
      if (path === 'src/engine.ts') return [RENAME_COMMIT];
      if (path === 'src/thruster.ts') return from(RENAME_COMMIT, OLD_COMMIT);
      if (path === 'src/multi.ts') return from(RUN_COMMIT, MIDDLE_COMMIT, ROOT_COMMIT);
      if (path === 'src/move.ts') return from(MOVE_EDIT_COMMIT, MOVE_COMMIT, MOVE_ROOT_COMMIT);
      if (path === 'src/gap.ts')
        return ref === GAP_GHOST_SHA ? [GAP_OLD_COMMIT] : from(GAP_NEW_COMMIT, GAP_OLD_COMMIT);
      if (path === 'NOTES.md') return [OLD_COMMIT];
      if (path === 'PAGED.md' || path === 'STAMP.md') {
        const page = Number(url.searchParams.get('page') ?? '1');
        return from(...PAGED_COMMITS).slice((page - 1) * 30, page * 30);
      }
      return from(NEW_COMMIT, OLD_COMMIT);
    },
    '/repos/acme/rocket/contents/PAGED.md': pagedFile('PAGED.md', pagedTextFor),
    // Its second line is new in each version, right below the oldest one.
    '/repos/acme/rocket/contents/STAMP.md': pagedFile('STAMP.md', (i) => `L0\nversion ${i}\n`),
    '/repos/acme/rocket/contents/README.md': (url: URL) => {
      const ref = url.searchParams.get('ref');
      const text =
        ref === NEW_SHA ? '# Rocket v0\n\nGo!\n' : ref === OLD_SHA ? '# Rocket v0\n' : null;
      if (text === null) return undefined;
      return {
        type: 'file',
        path: 'README.md',
        sha: `blob-at-${ref}`,
        size: text.length,
        content: btoa(text),
        encoding: 'base64',
      };
    },
    '/repos/acme/rocket/contents/src/engine.ts': (url: URL) => {
      if (![RENAME_SHA, 'split'].includes(url.searchParams.get('ref')!)) return undefined;
      return {
        type: 'file',
        path: 'src/engine.ts',
        sha: 'blob1',
        size: 24,
        content: btoa('export const thrust = 1;\nexport const unit = 1;\n'),
        encoding: 'base64',
      };
    },
    '/repos/acme/rocket/contents/src/thruster.ts': (url: URL) => {
      if (![OLD_SHA, 'split', 'v1'].includes(url.searchParams.get('ref')!)) return undefined;
      return {
        type: 'file',
        path: 'src/thruster.ts',
        sha: 'blob0',
        size: 24,
        content: btoa('export const thrust = 0;\nexport const unit = 1;\n'),
        encoding: 'base64',
      };
    },
    '/repos/acme/rocket/contents/src/multi.ts': (url: URL) => {
      const ref = url.searchParams.get('ref');
      const text =
        ref === RUN_SHA
          ? 'A\nb\nc\nd\ne\nf\nG\n'
          : ref === MIDDLE_SHA
            ? 'a\nb\nc\nd\ne\nf\ng\n'
            : ref === ROOT_SHA
              ? 'a\nb\nc\nD\ne\nf\ng\n'
              : null;
      if (text === null) return undefined;
      return {
        type: 'file',
        path: 'src/multi.ts',
        sha: `blob-multi-${ref}`,
        size: text.length,
        content: btoa(text),
        encoding: 'base64',
      };
    },
    '/repos/acme/rocket/contents/src/move.ts': (url: URL) => {
      const ref = url.searchParams.get('ref');
      const text =
        ref === MOVE_EDIT_SHA
          ? 'A\nC\nB changed\n'
          : ref === MOVE_SHA
            ? 'A\nC\nB\n'
            : ref === MOVE_ROOT_SHA
              ? 'A\nB\nC\n'
              : null;
      if (text === null) return undefined;
      return {
        type: 'file',
        path: 'src/move.ts',
        sha: `blob-move-${ref}`,
        size: text.length,
        content: btoa(text),
        encoding: 'base64',
      };
    },
    '/repos/acme/rocket/contents/src/gap.ts': (url: URL) => {
      const ref = url.searchParams.get('ref');
      // GAP_NEW rewrote the file; GAP_GHOST (its parent) kept GAP_OLD's content
      // since nothing touched gap.ts in between.
      const text =
        ref === GAP_NEW_SHA
          ? 'fresh1\nfresh2\n'
          : ref === GAP_GHOST_SHA || ref === GAP_OLD_SHA
            ? 'stale1\nstale2\n'
            : null;
      if (text === null) return undefined;
      return {
        type: 'file',
        path: 'src/gap.ts',
        sha: `blob-gap-${ref}`,
        size: text.length,
        content: btoa(text),
        encoding: 'base64',
      };
    },
    ...Object.fromEntries(
      PAGED_COMMITS.map((entry) => [`/repos/acme/rocket/commits/${entry.sha}`, entry]),
    ),
    // The README change also deleted NOTES.md — the traced lines' source.
    [`/repos/acme/rocket/commits/${NEW_SHA}`]: {
      ...NEW_COMMIT,
      files: [
        { filename: 'README.md', status: 'modified' },
        { filename: 'NOTES.md', status: 'removed' },
      ],
    },
    [`/repos/acme/rocket/commits/${OLD_SHA}`]: OLD_COMMIT,
    [`/repos/acme/rocket/commits/${RUN_SHA}`]: RUN_COMMIT,
    [`/repos/acme/rocket/commits/${MIDDLE_SHA}`]: MIDDLE_COMMIT,
    [`/repos/acme/rocket/commits/${ROOT_SHA}`]: ROOT_COMMIT,
    [`/repos/acme/rocket/commits/${MOVE_EDIT_SHA}`]: MOVE_EDIT_COMMIT,
    [`/repos/acme/rocket/commits/${MOVE_SHA}`]: MOVE_COMMIT,
    [`/repos/acme/rocket/commits/${MOVE_ROOT_SHA}`]: MOVE_ROOT_COMMIT,
    [`/repos/acme/rocket/commits/${GAP_NEW_SHA}`]: {
      ...GAP_NEW_COMMIT,
      files: [{ filename: 'src/gap.ts', status: 'modified' }],
    },
    [`/repos/acme/rocket/commits/${GAP_OLD_SHA}`]: GAP_OLD_COMMIT,
    '/repos/acme/rocket/contents/NOTES.md': (url: URL) => {
      if (url.searchParams.get('ref') !== OLD_SHA) return undefined;
      return {
        type: 'file',
        path: 'NOTES.md',
        sha: 'blob-notes',
        size: 12,
        content: btoa('hello\n\nGo!\n'),
        encoding: 'base64',
      };
    },
    [`/repos/acme/rocket/commits/${RENAME_SHA}`]: {
      ...RENAME_COMMIT,
      files: [
        {
          filename: 'src/engine.ts',
          status: 'renamed',
          previous_filename: 'src/thruster.ts',
        },
      ],
    },
    // The world just before engine.ts appeared.
    [`/repos/acme/rocket/git/trees/${OLD_SHA}`]: {
      truncated: false,
      tree: [
        { path: 'src', type: 'tree', sha: 'tree0' },
        { path: 'src/thruster.ts', type: 'blob', sha: 'blob0', size: 24 },
        { path: 'README.md', type: 'blob', sha: 'blob2', size: 17 },
      ],
    },
  };

  beforeEach(async () => {
    localStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const parsed = new URL(url);
        const fixture = fixtures[parsed.pathname];
        const body = typeof fixture === 'function' ? fixture(parsed) : fixture;
        if (!body) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter(
          [
            { path: '', component: StartPage },
            { path: 'r/:owner/:repo', component: ViewerPage, data: { provider: 'github' } },
          ],
          withComponentInputBinding(),
        ),
        { provide: GIT_PROVIDERS, useExisting: GithubProvider, multi: true },
      ],
    });
    harness = await RouterTestingHarness.create();
    router = TestBed.inject(Router);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function textOnScreen(): Promise<string> {
    await harness.fixture.whenStable();
    harness.detectChanges();
    return harness.routeNativeElement?.textContent ?? '';
  }

  function clickButton(includes: string): void {
    const buttons = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button'),
    );
    const button = buttons.find((b) => (b.textContent ?? '').includes(includes));
    if (!button) throw new Error(`No button containing "${includes}" found`);
    button.click();
  }

  function press(key: string, opts: { meta?: boolean } = {}): void {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key, metaKey: opts.meta, bubbles: true, cancelable: true }),
    );
  }

  /** The part of the page that is such a component. */
  function child<T>(type: new () => T): T {
    return harness.fixture.debugElement.query(By.directive(type)).componentInstance as T;
  }

  /** Holds back the requests that match, until the returned function is called. */
  function hold(matches: (url: URL) => boolean): () => void {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const answer = fetch as (url: string) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: string) => {
      if (matches(new URL(url))) await released;
      return answer(url);
    });
    return release;
  }

  /** Refuses the requests that match, until the returned function is called. */
  function refuse(matches: (url: URL) => boolean): () => void {
    let refused = true;
    const answer = fetch as (url: string) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: string) =>
      refused && matches(new URL(url)) ? new Response('{}', { status: 500 }) : answer(url),
    );
    return () => (refused = false);
  }

  it('loads a repo from the URL and renders the tree', async () => {
    await harness.navigateByUrl('/r/acme/rocket');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('acme/rocket');
      expect(text).toContain('README.md');
      expect(text).toContain('src');
      expect(text).toContain('4 files · 1 folder');
    });
  });

  it('calls a refused login what it is on the error page', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"message":"Bad credentials"}', { status: 401 })),
    );
    await harness.navigateByUrl('/r/acme/rocket');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Access denied');
      expect(text).toContain('GitHub requires authentication');
    });
  });

  it('names the browser tab after the open file and repository', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(() => {
      expect(document.title).toBe('README.md · acme/rocket · Time Tracer');
    });

    // A query-param navigation keeps the tab named (no static route title).
    await harness.navigateByUrl('/r/acme/rocket?path=src/engine.ts');
    await vi.waitFor(() => {
      expect(document.title).toBe('engine.ts · acme/rocket · Time Tracer');
    });

    await harness.navigateByUrl('/r/acme/rocket?insights=hotspots');
    await vi.waitFor(() => {
      expect(document.title).toBe('Insights · acme/rocket · Time Tracer');
    });
  });

  it('leaves the viewer routes without a static title the router would re-apply', () => {
    const viewerRoutes = appRoutes.filter((route) => route.path && route.path !== '**');
    expect(viewerRoutes.length).toBeGreaterThan(0);
    for (const route of viewerRoutes) expect(route.title).toBeUndefined();
  });

  it('switches branches through the header selector', async () => {
    await harness.navigateByUrl('/r/acme/rocket');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('README.md');
    });

    // Open the branch selector; the list loads lazily on first open.
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[title="Switch branch"]')!
      .click();
    await vi.waitFor(async () => {
      const options = harness.routeNativeElement!.querySelectorAll('[role="option"]');
      expect(options.length).toBe(2);
      await textOnScreen();
    });

    // Pick "dev": the URL carries the ref and the tree reloads at that branch.
    const dev = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((b) => b.textContent?.includes('dev'))!;
    dev.click();
    await vi.waitFor(async () => {
      expect(router.url).toContain('ref=dev');
      const text = await textOnScreen();
      expect(text).toContain('DEV_NOTES.md');
      expect(text).not.toContain('README.md');
    });

    // Back to the default branch: the ref param is dropped (canonical URL) and
    // the cached branch list is reused — no second /branches request.
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const branchCalls = (): number =>
      fetchMock.mock.calls.filter((call) => String(call[0]).includes('/branches')).length;
    expect(branchCalls()).toBe(1);
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[title="Switch branch"]')!
      .click();
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelectorAll('[role="option"]').length).toBe(2);
    });
    const main = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((b) => b.textContent?.includes('main'))!;
    main.click();
    await vi.waitFor(async () => {
      expect(router.url).not.toContain('ref=');
      expect(await textOnScreen()).toContain('README.md');
    });
    expect(branchCalls()).toBe(1);
  });

  it('deep-links Insights with a named tab and keeps unknown values closed', async () => {
    // A named tab (and the legacy `1`) opens the panel.
    await harness.navigateByUrl('/r/acme/rocket?insights=coupling');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-insights-view')).not.toBeNull();
    });
    await harness.navigateByUrl('/r/acme/rocket?insights=1');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-insights-view')).not.toBeNull();
    });

    // A value that names no tab stays on the file browser.
    await harness.navigateByUrl('/r/acme/rocket?insights=bogus');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-insights-view')).toBeNull();
      expect(harness.routeNativeElement!.querySelector('app-file-tree')).not.toBeNull();
    });
  });

  it('drops an at value that cannot name a commit and says so', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${'0'.repeat(40)}`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain("isn't a valid commit id. Showing the newest version.");
      expect(text).toContain('Go!'); // the newest version renders, not a dead state
      expect(text).not.toContain('Viewing at');
    });
  });

  it('lets the Branch Explorer win when a deep link carries both panels', async () => {
    await harness.navigateByUrl('/r/acme/rocket?insights=coupling&graph=1');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-branch-explorer')).not.toBeNull();
      expect(harness.routeNativeElement!.querySelector('app-insights-view')).toBeNull();
      const pressed = (label: string): string | null =>
        harness
          .routeNativeElement!.querySelector(`[aria-label="${label}"]`)!
          .getAttribute('aria-pressed');
      expect(pressed('Branch Explorer')).toBe('true');
      expect(pressed('Repository insights')).toBe('false');
    });
  });

  it('collapses and restores the file tree', async () => {
    await harness.navigateByUrl('/r/acme/rocket');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-file-tree')).not.toBeNull();
    });

    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Hide file tree"]')!
      .click();
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-file-tree')).toBeNull();
    });

    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Show file tree"]')!
      .click();
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-file-tree')).not.toBeNull();
    });
  });

  it('reveals the file tree on load even when it was previously collapsed', async () => {
    // A remembered collapse must not hide the tree when opening a repository —
    // the tree is how you start navigating a new codebase.
    localStorage.setItem('time-tracer.tree-collapsed', '1');
    await harness.navigateByUrl('/r/acme/rocket');

    await vi.waitFor(async () => {
      await textOnScreen();
      expect(harness.routeNativeElement!.querySelector('app-file-tree')).not.toBeNull();
    });
  });

  it('opens a file when its tree row is clicked and renders the content', async () => {
    await harness.navigateByUrl('/r/acme/rocket');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('README.md');
    });

    clickButton('README.md');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('# Rocket');
      expect(text).toContain('3 lines');
    });
  });

  it('badges an opened file with its change-heat metric', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket');
    });

    // README.md has two commits by two authors; opening it loads that history,
    // which the store turns into a hotspot badge on the tree row.
    await vi.waitFor(async () => {
      await textOnScreen();
      const badge = harness.routeNativeElement!.querySelector<HTMLElement>(
        'app-file-tree .heat-badge',
      );
      expect(badge).not.toBeNull();
      const label = badge!.getAttribute('aria-label') ?? '';
      expect(label).toContain('2 changes');
      expect(label).toContain('2 authors');
      expect(badge!.textContent!.trim()).not.toBe('');
    });
  });

  it('deep-links straight to a nested file via the path query param', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fengine.ts');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('export const thrust = 1;');
      expect(text).toContain('engine.ts');
    });
  });

  it('shows a specific error screen when the repository does not exist', async () => {
    await harness.navigateByUrl('/r/acme/missing');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Repository not found');
      expect(text).toContain('Try again');
    });
  });

  it('lets you explore the loaded tree when a same-repo reload is blocked', async () => {
    // First load succeeds — the tree is on screen.
    await harness.navigateByUrl('/r/acme/rocket');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('README.md');
    });

    // Switching to a ref the provider can't serve fails the reload (its tree
    // 404s), but the tree already loaded for the default ref survives, so the
    // error screen offers to explore it instead of dead-ending.
    await harness.navigateByUrl('/r/acme/rocket?ref=blocked');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Explore anyway');
    });

    clickButton('Explore anyway');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('not fully loaded'); // the warning pill
      expect(text).toContain('README.md'); // the tree is back and explorable
      // The address names what is shown, so the other branch can be picked again.
      expect(router.url).toBe('/r/acme/rocket');
    });
  });

  it('shows the commit history and travels to an old version and back', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket');
    });

    clickButton('History');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('docs: update readme');
      expect(text).toContain('docs: initial readme');
      expect(text).toContain('Current version');
    });

    clickButton('docs: initial readme');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('# Rocket v0');
      expect(text).toContain('Viewing at');
      expect(text).toContain(OLD_SHA.slice(0, 7));
    });
    expect(router.url).toContain(`at=${OLD_SHA}`);

    clickButton('Back to main');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).not.toContain('Viewing at');
      expect(text).toContain('# Rocket');
    });
    expect(router.url).not.toContain('at=');
  });

  it('deep-links to a historical version and auto-opens the history panel', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${OLD_SHA}`);

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('# Rocket v0');
      expect(text).toContain('Viewing at');
      // Panel auto-opened and resolved the commit metadata.
      expect(text).toContain('docs: initial readme');
      expect(text).toContain('Grace');
    });
  });

  it.each(['1', '0'])('finds a version beyond the first page, with blame=%s', async (blame) => {
    const query = `path=PAGED.md&at=${pagedSha(30)}&view=file&blame=${blame}`;
    await harness.navigateByUrl(`/r/acme/rocket?${query}`);

    const viewed = () => harness.routeNativeElement!.querySelector('[aria-current]');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      if (blame === '1') expect(text).toContain('01.01.2020 Zoe');
      expect(viewed()?.textContent).toContain('paged commit 30'); // in the History panel
    });
    clickButton('Newer');
    await vi.waitFor(() => expect(router.url).toContain(`at=${pagedSha(29)}`));
  });

  it('finds a version beyond the first page when the file is open already', async () => {
    const link = (i: number) => `/r/acme/rocket?path=PAGED.md&at=${pagedSha(i)}&view=file&blame=0`;
    await harness.navigateByUrl(link(1));
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Load all'));

    await harness.navigateByUrl(link(30));
    await vi.waitFor(async () => {
      await textOnScreen();
      const viewed = harness.routeNativeElement!.querySelector('[aria-current]');
      expect(viewed?.textContent).toContain('paged commit 30');
    });
  });

  describe('a shortened commit id in the link', () => {
    const link = (at: string) => `/r/acme/rocket?path=README.md&at=${at}&view=diff`;
    const looking = () => harness.routeNativeElement!.querySelector('[role="progressbar"]');
    const notice = () => harness.routeNativeElement!.querySelector('app-notice-bar');
    const noticed = (reason: string) =>
      vi.waitFor(async () => {
        await textOnScreen();
        expect(notice()?.textContent).toContain(reason);
      });
    const answer = (status: number, body: unknown) => {
      const others = fetch as (url: string) => Promise<Response>;
      vi.stubGlobal('fetch', async (url: string) =>
        /\/commits\/[0-9a-f]{7}$/.test(new URL(url).pathname)
          ? new Response(JSON.stringify(body), { status })
          : others(url),
      );
    };

    it.each(['at first', 'after another version'])('gives way to the full one %s', async (when) => {
      localStorage.setItem('time-tracer.owners-open', '1');
      if (when !== 'at first') {
        await harness.navigateByUrl(link(OLD_SHA));
        await vi.waitFor(async () => expect(await textOnScreen()).toContain('01.01.2026 Grace'));
      }
      answer(200, NEW_COMMIT);
      const asked: string[] = [];
      hold((url) => /[/=]a1b2c3d\b/.test(url.href) && asked.push(url.pathname) < 0);
      await harness.navigateByUrl(link(NEW_SHA.slice(0, 7).toUpperCase()));

      await vi.waitFor(async () => {
        const text = await textOnScreen();
        expect(text).toContain('01.01.2026 Grace'); // blame on both sides of the changes
        expect(text).toContain('01.06.2026 Ada');
      });
      expect(router.url).toBe(link(NEW_SHA));
      expect(router.lastSuccessfulNavigation()?.extras.replaceUrl).toBe(true); // for "Back"
      expect(asked).toEqual(['/repos/acme/rocket/commits/a1b2c3d']); // used for nothing else
    });

    it('gives way to the newest version when it stands for no commit', async () => {
      answer(422, { message: 'No commit found for SHA: abcdef1' });
      const asked: string[] = [];
      const release = hold((url) => url.pathname.endsWith('/abcdef1') && !!asked.push(url.href));
      await harness.navigateByUrl(link('abcdef1'));
      await vi.waitFor(async () => {
        const text = await textOnScreen();
        expect(looking()).not.toBeNull();
        expect(text).not.toContain('Select a file'); // the link names one
      });
      release();

      const reason = 'Commit abcdef1 was not found in this repository. Showing the newest version.';
      await noticed(reason);
      expect(notice()!.querySelector('button')).toBeNull(); // trying again would not help
      await vi.waitFor(async () => expect(await textOnScreen()).toContain('Go!'));

      await harness.navigateByUrl(`${link('abcdef1')}&blame=0`);
      await noticed(reason);
      expect(asked).toHaveLength(1);

      await harness.navigateByUrl(link('0'.repeat(40)));
      await noticed("isn't a valid commit id");
    });

    it('is looked up although the reader switches something meanwhile', async () => {
      answer(200, NEW_COMMIT);
      const release = hold((url) => url.pathname.endsWith('/a1b2c3d'));
      await harness.navigateByUrl(link('a1b2c3d'));
      await vi.waitFor(() => expect(looking()).not.toBeNull());
      await harness.navigateByUrl(`${link('a1b2c3d')}&blame=0`);
      release();
      await vi.waitFor(async () => {
        expect(await textOnScreen()).toContain('Viewing at');
        expect(router.url).toBe(`${link(NEW_SHA)}&blame=0`);
      });
    });

    it('stays, with the reason, while it cannot be looked up', async () => {
      await harness.navigateByUrl('/r/acme/rocket?path=PAGED.md');
      await vi.waitFor(async () => expect(await textOnScreen()).toContain('Current version'));
      answer(500, {});
      await harness.navigateByUrl(link('a1b2c3d'));
      await noticed('failed with status 500');
      expect(await textOnScreen()).not.toContain('Current version'); // of the other file
      const loading = harness.routeNativeElement!.querySelector('[aria-label="Loading file"]');
      expect(loading).toBeNull(); // rather than bars for good

      await harness.navigateByUrl(`${link('a1b2c3d')}&blame=0`);
      await noticed('failed with status 500');
      answer(200, NEW_COMMIT);
      notice()!.querySelector('button')!.click(); // Try again
      await vi.waitFor(() => expect(router.url).toBe(`${link(NEW_SHA)}&blame=0`));
    });
  });

  it.each(['file', 'diff'])('says that no commit has the id in the link: %s', async (view) => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${'ab'.repeat(20)}&view=${view}`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Commit abababa was not found in this repository. Showing the newest');
      expect(text).toContain('Go!');
      expect(text).toContain('docs: update readme'); // the history
    });
  });

  it.each(['ArrowLeft', 'ArrowRight'])('says so after a step taken too early: %s', async (key) => {
    const unknown = 'ab'.repeat(20);
    const answer = fetch as (url: string) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes(`sha=${unknown}`) ? new Response('{}', { status: 404 }) : answer(url),
    );
    const release = hold((url) => url.pathname.endsWith('/README.md')); // its content
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${unknown}&view=file`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Viewing at'));
    press(key);
    release();
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('was not found in this repository. Showing the newest');
      expect(text).toContain('Go!');
      expect(harness.routeNativeElement!.querySelector('[role="alert"]')).toBeNull();
    });
  });

  it('leaves the reason for a step in place at a commit without the file', async () => {
    const answer = fetch as (url: string) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: string) =>
      url.includes(`sha=${OLD_SHA}&path=src%2Fengine.ts`) ? new Response('[]') : answer(url),
    );
    const asked: string[] = [];
    hold((url) => url.pathname.includes('/commits/') && asked.push(url.pathname) < 0);
    await harness.navigateByUrl(`/r/acme/rocket?path=src%2Fengine.ts&at=${OLD_SHA}&view=file`);
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('does not exist at');
      expect(asked).toHaveLength(1); // for the commit, which is there
    });
    const lookUp = vi.spyOn(TestBed.inject(RepoStore), 'fullSha');
    press('ArrowLeft');
    const alert = () => harness.routeNativeElement!.querySelector('[role="alert"]');
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(async () => {
        await textOnScreen();
        expect(alert()?.textContent).toContain('not listed in the history');
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(alert()!.querySelector('button')).toBeNull(); // trying again would not help
    expect(lookUp).not.toHaveBeenCalled();
  });

  it.each(['ArrowLeft', 'ArrowRight'])(
    'also when the step was taken before that was known: %s',
    async (key) => {
      const answer = fetch as (url: string) => Promise<Response>;
      vi.stubGlobal('fetch', async (url: string) =>
        url.includes(`sha=${OLD_SHA}&path=src%2Fengine.ts`) ? new Response('[]') : answer(url),
      );
      const release = hold((url) => url.pathname.endsWith('/engine.ts')); // its content
      await harness.navigateByUrl(`/r/acme/rocket?path=src%2Fengine.ts&at=${OLD_SHA}&view=file`);
      await vi.waitFor(async () => expect(await textOnScreen()).toContain('Viewing at'));
      const lookUp = vi.spyOn(TestBed.inject(RepoStore), 'fullSha');
      press(key);
      release();
      await vi.waitFor(() => expect(lookUp).toHaveBeenCalled());
      const alert = () => harness.routeNativeElement!.querySelector('[role="alert"]');
      await vi.waitFor(async () => {
        expect(await textOnScreen()).toMatch(/docs: initial readme\s+· Grace/); // the commit
        expect(alert()?.textContent).toContain('not listed in the history');
      });
      expect(lookUp).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps to the commit in the link when it is only the file that is missing', async () => {
    const link = `/r/acme/rocket?path=src%2Fengine.ts&at=${OLD_SHA}&view=file`;
    const asked: string[] = [];
    hold((url) => url.pathname.includes('/commits/') && asked.push(url.pathname) < 0);
    await harness.navigateByUrl(link);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('does not exist at'));
    await vi.waitFor(() => expect(asked).toEqual([`/repos/acme/rocket/commits/${OLD_SHA}`]));
    expect(await textOnScreen()).toContain('does not exist at');
    expect(harness.routeNativeElement!.querySelector('app-notice-bar')).toBeNull();
    expect(router.url).toBe(link);
  });

  it('steps between commits with the older/newer controls', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}`);
    // The steppers need the loaded history to know their neighbours.
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Viewing at');
      expect(text).toContain('docs: initial readme');
    });

    clickButton('Older');
    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${OLD_SHA}`);
    });

    clickButton('Newer');
    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${NEW_SHA}`);
    });
  });

  it('clears time travel when selecting a different file', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${OLD_SHA}`);
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket v0');
    });

    clickButton('src'); // expand the directory first
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('engine.ts');
    });
    clickButton('engine.ts');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('export const thrust = 1;');
      expect(text).not.toContain('Viewing at');
    });
    expect(router.url).not.toContain('at=');
  });

  it('shows what a commit changed and switches back to the file view', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}`);
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Viewing at');
    });

    clickButton('Changes');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('@@ -1,1 +1,3 @@');
      // Removed old line and added new line are both visible.
      expect(text).toContain('# Rocket v0');
      expect(text).toContain('Go!');
      expect(text).toContain(`vs ${OLD_SHA.slice(0, 7)}`);
    });
    expect(router.url).toContain('view=diff');

    clickButton('File');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).not.toContain('@@');
      expect(text).toContain('Go!');
    });
    expect(router.url).not.toContain('view=diff');
  });

  it('deep-links to a root-commit diff and reports everything as new', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${OLD_SHA}&view=diff`);

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('initial commit — everything is new');
      expect(text).toContain('# Rocket v0');
      expect(text).toContain('@@ -0,0 +1,1 @@');
    });
  });

  it('opens the changes view by default when picking a commit', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Go!');
    });

    clickButton('History');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('docs: update readme');
    });
    clickButton('docs: update readme');

    await vi.waitFor(async () => {
      expect(router.url).toContain('view=diff');
      expect(await textOnScreen()).toContain('@@ -1,1 +1,3 @@');
    });
  });

  it('remembers switching back to the file view for later commit picks', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Viewing at');
      expect(text).toContain('docs: initial readme'); // history loaded
    });

    clickButton('File');
    await vi.waitFor(async () => {
      expect(router.url).toContain('view=file');
    });
    expect(localStorage.getItem('time-tracer.view-mode')).toBe('file');

    clickButton('docs: initial readme');

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${OLD_SHA}`);
      expect(router.url).toContain('view=file');
      const text = await textOnScreen();
      expect(text).toContain('# Rocket v0');
      expect(text).not.toContain('@@');
    });
  });

  it('shows the steppers at the tip and steps into the newest commit', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Current version');
      expect(text).toContain('Go!');
    });

    const buttons = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button'),
    );
    const newer = buttons.find((b) => (b.textContent ?? '').includes('Newer'))!;
    const older = buttons.find((b) => (b.textContent ?? '').includes('Older'))!;
    expect(newer.disabled).toBe(true);
    expect(older.disabled).toBe(false);

    older.click();

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${NEW_SHA}`);
      expect(await textOnScreen()).toContain('Viewing at');
    });
  });

  it('locks the steppers where they lead nowhere', async () => {
    const locked = async (): Promise<string[]> => {
      await textOnScreen();
      return ['Older', 'Newer'].filter((name) =>
        Array.from(harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button')).some(
          (button) => button.disabled && (button.textContent ?? '').includes(name),
        ),
      );
    };
    const release = hold((url) => url.searchParams.has('path'));
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${OLD_SHA}`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Viewing at'));
    expect(await locked()).toEqual([]); // the neighbours are not known yet

    release();
    await vi.waitFor(async () => expect(await locked()).toEqual(['Older']));
  });

  it('steps from a commit that left the file alone', async () => {
    const at = `/r/acme/rocket?path=README.md&view=file&at=${RUN_SHA}`;
    await harness.navigateByUrl(at);
    await vi.waitFor(() => clickButton('Older')); // the commit that made this version
    await vi.waitFor(() => expect(router.url).toContain(`at=${NEW_SHA}`));

    await harness.navigateByUrl(at);
    clickButton('Newer');
    await vi.waitFor(() => expect(router.url).not.toContain('at='));
  });

  it('locks the steppers of a file without a history', async () => {
    const answer = fetch as (url: string) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: string) =>
      new URL(url).searchParams.has('path') && url.includes('/commits?')
        ? new Response('[]', { headers: { 'content-type': 'application/json' } })
        : answer(url),
    );
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(() => expect(TestBed.inject(RepoStore).historyStatus()).toBe('ready'));
    await textOnScreen();
    const steppers = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button'),
    ).filter((button) => /Older|Newer/.test(button.textContent ?? ''));
    expect(steppers.map((button) => button.disabled)).toEqual([true, true]);
  });

  it.each([
    ['a later page of them', 'page=2', `&at=${pagedSha(29)}`, 30],
    ['the first page of them', '/commits?', `&at=${pagedSha(3)}`, 4],
    ['the first page, at the current version,', '/commits?', '', 0],
  ])('steps on to older commits after %s could not be loaded', async (_, page, at, next) => {
    const answer = fetch as (url: string) => Promise<Response>;
    let down = true;
    vi.stubGlobal('fetch', (url: string) =>
      down && url.includes(page) ? Promise.reject(new TypeError('offline')) : answer(url),
    );
    const older = (): HTMLButtonElement =>
      Array.from(harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => (button.textContent ?? '').includes('Older'),
      )!;
    const failed = async (): Promise<void> => {
      await vi.waitFor(() => expect(TestBed.inject(RepoStore).historyStatus()).toBe('error'));
      await textOnScreen();
      expect(older().disabled).toBe(false);
    };

    await harness.navigateByUrl(`/r/acme/rocket?path=PAGED.md&view=file${at}`);
    if (page === '/commits?') await failed();
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(older().disabled).toBe(false);
    });
    older().click();
    await failed();
    expect(router.url.endsWith(`&view=file${at}`)).toBe(true);

    down = false;
    older().click();
    await vi.waitFor(() => expect(router.url).toContain(`at=${pagedSha(next)}`));
  });

  it('locks "Older" once it has found nothing, at the first commit of another branch', async () => {
    const side = '51de'.repeat(10);
    const answer = fetch as (url: string) => Promise<Response>;
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const { searchParams } = new URL(url);
      if (searchParams.get('sha') !== side) return answer(url.replace(side, OLD_SHA));
      asked.push(searchParams.get('per_page')!);
      const commit = { ...OLD_COMMIT.commit, message: 'a start on the side' };
      return new Response(JSON.stringify([{ ...OLD_COMMIT, sha: side, commit }]));
    });
    const link = `/r/acme/rocket?path=README.md&view=file&at=`;
    const older = (): HTMLButtonElement =>
      harness.routeNativeElement!.querySelector('button[title="One commit older (←)"]')!;
    const settled = (locked: boolean) =>
      vi.waitFor(async () => {
        await textOnScreen();
        expect(TestBed.inject(RepoStore).historyStatus()).toBe('ready');
        expect(older().disabled).toBe(locked);
      });

    await harness.navigateByUrl(link + side);
    // The panel does not list this commit, so the line above the file has to say what it is.
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('a start on the side'));
    await settled(false);
    older().click();
    await settled(true);
    press('ArrowLeft');
    await harness.fixture.whenStable();
    expect(asked).toEqual(['30']);
    expect(router.url).toBe(link + side);

    TestBed.inject(RepoStore).retry(); // it may hold more than before
    await settled(false);
    older().click();
    await settled(true);
    await harness.navigateByUrl(link + NEW_SHA);
    await settled(false);
  });

  it('annotates lines with blame and jumps to the introducing commit', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');

    await vi.waitFor(async () => {
      expect(router.url).not.toContain('blame=0');
      const text = await textOnScreen();
      expect(text).toContain('01.01.2026 Grace'); // line 1: introduced by the root commit
      expect(text).toContain('01.06.2026 Ada'); // lines 2-3: introduced by the newest commit
    });
    const adaBlame = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => (button.textContent ?? '').includes('01.06.2026 Ada'));
    expect(adaBlame?.title).toContain('Explain why the launch text changed.');

    clickButton('01.01.2026 Grace');

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${OLD_SHA}`);
      expect(router.url).toContain('view=diff');
      // The jump targets the line's position at the introducing commit.
      expect(router.url).toContain('line=1');
      expect(await textOnScreen()).toContain('initial commit — everything is new');
    });
  });

  it('loads all older history and re-attributes blame beyond the loaded pages', async () => {
    // PAGED.md starts with one page of history, so its oldest line (born in the
    // still-unloaded root commit) cannot be attributed yet.
    await harness.navigateByUrl(`/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&view=file`);

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Some lines come from commits further back.');
      expect(text).toContain('Load all'); // pagination control (history auto-opened)
    });
    expect(await textOnScreen()).not.toContain('01.01.2020 Zoe'); // root not attributed yet

    clickButton('Load all');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      // The whole history is now loaded: the notice clears and the oldest line
      // is attributed to the root commit — i.e. the annotations updated.
      expect(text).not.toContain('Some lines come from commits further back.');
      expect(text).toContain('01.01.2020 Zoe');
    });
  });

  it.each([
    ['the notice', 'Look further back'],
    ['the mark of a line', '· · ·'],
  ])('goes further back from %s, or says why it cannot', async (_, label) => {
    localStorage.setItem('time-tracer.history-open', '0');
    const link = `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&view=file`;
    await harness.navigateByUrl(link);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('· · ·'));
    const answerAgain = refuse((url) => url.searchParams.get('page') === '2');
    clickButton(label);
    const alert = () => harness.routeNativeElement!.querySelector('[role="alert"]');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(alert()?.textContent).toContain('failed with status 500');
    });

    answerAgain();
    alert()!.querySelector('button')!.click(); // Try again
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('01.01.2020 Zoe'));
    expect(alert()).toBeNull();
    expect(router.url).toBe(link);
  });

  it('goes further back also when a link has loaded the whole history already', async () => {
    const link = (i: number) => `/r/acme/rocket?path=PAGED.md&at=${pagedSha(i)}&view=file`;
    await harness.navigateByUrl(link(30));
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(TestBed.inject(RepoStore).history()).toHaveLength(31);
    });
    await harness.navigateByUrl(link(0));
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Look further back'));
    expect(await textOnScreen()).not.toContain('01.01.2020 Zoe');

    clickButton('Look further back');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('01.01.2020 Zoe');
      expect(text).not.toContain('Look further back');
    });
  });

  it('goes further back also when the view is changed before the answer', async () => {
    const link = (view: string) =>
      `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&view=file${view}`;
    await harness.navigateByUrl(link(''));
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Look further back'));
    const release = hold((url) => url.searchParams.get('page') === '2');
    clickButton('Look further back');
    await harness.navigateByUrl(link('&graph=1'));
    await harness.navigateByUrl(link(''));
    release();
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('01.01.2020 Zoe'));
  });

  it('goes further back on both sides of the changes, for one may have come to its end', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=STAMP.md&at=${pagedSha(0)}&view=diff`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('· · ·'));
    const further = vi.spyOn(TestBed.inject(RepoStore), 'blameFurther');
    clickButton('· · ·');
    expect(further.mock.calls).toEqual([0, 1].map((i) => ['STAMP.md', pagedSha(i)]));
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text.split('01.01.2020 Zoe')).toHaveLength(3); // on both sides
      expect(text).not.toContain('· · ·');
    });
  });

  describe('"Load older commits" in the History panel', () => {
    const tip = `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&view=file`;
    const shown = (text: string) =>
      vi.waitFor(async () => expect(await textOnScreen()).toContain(text));
    const listed = (commits: number) =>
      vi.waitFor(async () => {
        await textOnScreen();
        expect(TestBed.inject(RepoStore).history()).toHaveLength(commits);
      });

    it('has the blame on screen go on, and closes the alert of an earlier try', async () => {
      const answerAgain = refuse((url) => url.searchParams.get('page') === '2');
      await harness.navigateByUrl(tip);
      await shown('Look further back');
      clickButton('Look further back');
      const alert = () => harness.routeNativeElement!.querySelector('app-notice-bar[role="alert"]');
      await vi.waitFor(async () => {
        await textOnScreen();
        expect(alert()?.textContent).toContain('failed with status 500');
      });

      answerAgain();
      clickButton('Load older commits');
      await shown('01.01.2020 Zoe');
      expect(alert()).toBeNull();
    });

    it('has blame go further that is still on its way', async () => {
      const release = hold((url) => url.searchParams.get('ref') === pagedSha(5));
      await harness.navigateByUrl(tip);
      await shown('Load older commits');
      clickButton('Load older commits');
      await listed(31);
      release();
      await shown('01.01.2020 Zoe');
    });

    it('leaves it at the message in the panel when that is refused', async () => {
      await harness.navigateByUrl(tip);
      await shown('Look further back');
      let requests = 0;
      refuse((url) => url.searchParams.get('page') === '2' && ++requests > 0);
      clickButton('Load older commits');
      await shown('failed with status 500');
      await listed(30);
      expect(requests).toBe(1);
    });

    it('leaves the file alone that has been opened meanwhile', async () => {
      await harness.navigateByUrl(tip);
      await shown('Look further back');
      let requests = 0;
      const isOlder = (url: URL) => url.searchParams.get('page') === '2';
      refuse((url) => isOlder(url) && ++requests > 0);
      const release = hold(isOlder);
      clickButton('Load older commits');
      await harness.navigateByUrl(tip.replace('PAGED', 'README'));
      await shown('docs: initial readme');
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await textOnScreen()).not.toContain('failed with status 500');
      expect(requests).toBe(1);
    });

    it('is no matter of a trace, which has its own "Search older commits"', async () => {
      await harness.navigateByUrl(`${tip}&blame=0`);
      await shown('Load older commits');
      child(FileView).trace.emit({ start: 1, end: 1 });
      await shown('Search older commits');
      expect(await textOnScreen()).not.toContain('paged commit 30');
      clickButton('Search older commits');
      await shown('paged commit 30');
    });

    it.each([
      ['has blame go all the way, too', '', true],
      ['leaves it alone while it is hidden', '&blame=0', false],
    ])('next to it, "Load all" %s', async (_, query, blamed) => {
      const loadAll = vi.spyOn(TestBed.inject(RepoStore), 'loadAllHistory');
      await harness.navigateByUrl(`${tip}${query}`);
      await shown('Load all');
      clickButton('Load all');
      expect(loadAll).toHaveBeenLastCalledWith(blamed);
    });

    it('leaves blame alone while that is hidden', async () => {
      await harness.navigateByUrl(`${tip}&blame=0`);
      await shown('Load older commits');
      clickButton('Load older commits');
      await listed(31);

      press('b');
      await shown('Look further back');
      expect(await textOnScreen()).not.toContain('01.01.2020 Zoe');
    });

    it('does not stop the reader who has taken a step meanwhile', async () => {
      const release = hold((url) => url.searchParams.get('page') === '2');
      await harness.navigateByUrl(`${tip.replace(pagedSha(0), pagedSha(29))}&blame=0`);
      await shown('Load older commits');
      clickButton('Load older commits');
      press('ArrowLeft');
      release();
      await vi.waitFor(() => expect(router.url).toContain(`at=${pagedSha(30)}`));
    });

    it('does not stop a step that is on its way already', async () => {
      await harness.navigateByUrl(tip);
      await shown('Load older commits');
      press('ArrowLeft');
      clickButton('Load older commits');
      await vi.waitFor(() => expect(router.url).toContain(`at=${pagedSha(1)}`));
    });
  });

  it.each([
    ['another file is open', `/r/acme/rocket?path=README.md&at=${pagedSha(0)}&view=file`],
    ['the start page is', '/'],
    ['another version is', `/r/acme/rocket?path=PAGED.md&at=${pagedSha(30)}&view=file`],
    ['the annotations are hidden', `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&blame=0`],
    ['Insights are', `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&insights=1`],
    ['the Branch Explorer is', `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&graph=1`],
  ])('reads no more versions of a file once %s, and goes on later', async (_, elsewhere) => {
    const versions: string[] = [];
    const answer = fetch as (url: string) => Promise<Response>;
    vi.stubGlobal('fetch', (url: string) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/PAGED.md')) versions.push(searchParams.get('ref')!);
      return answer(url);
    });
    const release = hold((url) => url.searchParams.get('ref') === pagedSha(5));
    const link = `/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&view=file`;
    await harness.navigateByUrl(link);
    await vi.waitFor(() => expect(versions).toHaveLength(5));
    await router.navigateByUrl(elsewhere);
    await harness.fixture.whenStable();
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(versions).toContain(pagedSha(5));
    expect(versions).not.toContain(pagedSha(6));

    await harness.navigateByUrl(link);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Look further back'));
    expect(versions).toEqual(expect.arrayContaining([pagedSha(6), pagedSha(29)]));
    expect(new Set(versions).size).toBe(versions.length); // none of them twice
  });

  it('goes further back from the Owners panel, where the lines show no annotations', async () => {
    localStorage.setItem('time-tracer.owners-open', '1');
    await harness.navigateByUrl(`/r/acme/rocket?path=PAGED.md&at=${pagedSha(0)}&view=diff&blame=0`);
    const panel = () => harness.routeNativeElement!.querySelector('app-ownership-panel');
    const wait = (text: string) =>
      vi.waitFor(async () => {
        await textOnScreen();
        expect(panel()?.textContent).toContain(text);
      });
    await wait('Look further back');
    expect(panel()?.textContent).not.toContain('Zoe');
    clickButton('Look further back');
    await wait('Zoe');
    // Only that version was looked into, not the one before, which nobody sees annotated.
    const store = TestBed.inject(RepoStore);
    expect(store.blameFor('PAGED.md', pagedSha(1))).toBeNull();
  });

  it('toggles the Owners panel, persists it, and folds blame even with blame display off', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md&blame=0');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket'); // file renders, blame gutter off
    });

    clickButton('Owners');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Ownership'); // panel is open
      // Authorship folded from blame, which the panel forces on despite blame=0.
      expect(text).toContain('Bus factor');
      expect(text).toContain('Ada');
    });
    expect(localStorage.getItem('time-tracer.owners-open')).toBe('1');

    clickButton('Owners');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).not.toContain('Ownership');
    });
    expect(localStorage.getItem('time-tracer.owners-open')).toBe('0');
  });

  it.each([
    ['above the file', 'path=src%2Fmulti.ts', 'app-file-view', 5],
    ['above both sides', `path=src%2Fmulti.ts&at=${RUN_SHA}&view=diff`, 'app-diff-view', 12],
    ['in the Owners panel', 'path=src%2Fmulti.ts&blame=0', 'app-ownership-panel', 1],
  ])(
    'keeps the lines blame has found when it fails, and can go on: %s',
    async (_, query, tag, n) => {
      localStorage.setItem('time-tracer.owners-open', '1');
      const answerAgain = refuse((url) => url.searchParams.get('ref') === ROOT_SHA);
      await harness.navigateByUrl(`/r/acme/rocket?${query}`);
      const place = () => harness.routeNativeElement!.querySelector(tag);
      const mentions = (word: string): number =>
        place()?.textContent?.split(word).slice(1).length ?? 0;
      await vi.waitFor(async () => {
        await textOnScreen();
        expect(mentions('failed with status 500')).toBe(1);
      });
      expect(mentions('Ada')).toBeGreaterThan(0); // the newest commit
      expect(mentions('Grace')).toBe(0); // the older ones

      answerAgain();
      [...place()!.querySelectorAll('button')]
        .find((button) => button.textContent?.includes('Try again'))!
        .click();
      await vi.waitFor(async () => {
        await textOnScreen();
        expect(mentions('Grace')).toBeGreaterThanOrEqual(n);
        expect(mentions('failed with status 500')).toBe(0);
      });
    },
  );

  it('names the reason in the Owners panel when blame fails, with blame display off', async () => {
    localStorage.setItem('time-tracer.owners-open', '1');
    refuse((url) => url.searchParams.has('path'));
    await harness.navigateByUrl('/r/acme/rocket?path=README.md&blame=0');

    await vi.waitFor(async () => {
      await textOnScreen();
      const panel = harness.routeNativeElement!.querySelector('app-ownership-panel');
      expect(panel?.textContent).toContain('failed with status 500');
    });
  });

  it('keeps the folder scan opt-in for a networked provider', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket');
    });

    clickButton('Owners');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Ownership');
      // GitHub reads over a paged API, so the request-heavy folder chart stays
      // behind the button rather than scanning automatically.
      expect(text).toContain('Scan this folder');
    });
  });

  it('drives the panels and blame from the keyboard', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket');
    });

    press('h'); // open history
    await vi.waitFor(() =>
      expect(harness.routeNativeElement!.querySelector('app-file-history')).not.toBeNull(),
    );
    expect(localStorage.getItem('time-tracer.history-open')).toBe('1');

    press('o'); // open owners
    await vi.waitFor(() =>
      expect(harness.routeNativeElement!.querySelector('app-ownership-panel')).not.toBeNull(),
    );

    press('Escape'); // close the side panels
    await vi.waitFor(() => {
      expect(harness.routeNativeElement!.querySelector('app-file-history')).toBeNull();
      expect(harness.routeNativeElement!.querySelector('app-ownership-panel')).toBeNull();
    });

    press('t'); // collapse the tree
    await vi.waitFor(() =>
      expect(harness.routeNativeElement!.querySelector('app-file-tree')).toBeNull(),
    );

    press('b'); // blame off
    await vi.waitFor(() => expect(router.url).toContain('blame=0'));
  });

  it('steps commits with the arrow keys', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket');
    });

    press('ArrowLeft'); // ← Older from the tip → the newest commit
    await vi.waitFor(() => expect(router.url).toContain(`at=${NEW_SHA}`));

    press('ArrowRight'); // → Newer → back to the tip
    await vi.waitFor(() => expect(router.url).not.toContain('at='));
  });

  it.each([
    ['its history and blame', /blobs|commits/, '&blame=1'],
    ['its blame', /blobs/, '&blame=1'],
    ['its owners, without blame', /blobs/, '&blame=0'],
    ['its history, without blame', /blobs|commits/, '&blame=0'],
    ['its history, in the changes view', /commits/, `&blame=0&view=diff&at=${NEW_SHA}`],
    [
      'its history back to the version, without blame',
      /contents|commits/,
      `&blame=0&view=file&at=${pagedSha(30)}`,
    ],
    [
      'its history back to the version, in the changes view',
      /commits/,
      `&blame=0&view=diff&at=${pagedSha(30)}`,
    ],
  ])('loads a file again with what failed along with it: %s', async (what, failing, blame) => {
    if (what.includes('owners')) localStorage.setItem('time-tracer.owners-open', '1');
    if (what.includes('history')) localStorage.setItem('time-tracer.history-open', '1');
    const paged = what.includes('back to the version');
    const answerAgain = refuse((url) => failing.test(url.pathname));
    await harness.navigateByUrl(`/r/acme/rocket?path=${paged ? 'PAGED' : 'README'}.md${blame}`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Try again'));

    answerAgain();
    clickButton('Try again');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain(paged ? 'paged commit 30' : '# Rocket');
      expect(text).toContain('Ada'); // in the blame gutter, the Owners or the history panel
      if (paged) expect(TestBed.inject(RepoStore).history()).toHaveLength(31);
      if (what.includes('history')) {
        expect(TestBed.inject(RepoStore).historyStatus()).toBe('ready');
      }
    });
  });

  it('steps to the newest commit once the history has arrived', async () => {
    const release = hold((url) => url.searchParams.has('path'));
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('# Rocket'));

    press('ArrowLeft');
    release();

    await vi.waitFor(() => expect(router.url).toContain(`at=${NEW_SHA}`));
  });

  describe('a step that has to wait for a history', () => {
    const asksFor = (name: string, value: string) => (url: URL) =>
      url.searchParams.get(name) === value;
    const shown = (text: string) =>
      vi.waitFor(async () => expect(await textOnScreen()).toContain(text));
    const open = async (query: string, text: string): Promise<void> => {
      await harness.navigateByUrl(`/r/acme/rocket?${query}`);
      await shown(text);
    };
    /** The step, the request that it needs, and how to get there and take it. */
    const steps: [string, (url: URL) => boolean, () => Promise<void>][] = [
      [
        '"Older" from the current version',
        asksFor('path', 'src/multi.ts'),
        async () => {
          await open('path=src%2Fmulti.ts&blame=0', 'Current version');
          press('ArrowLeft');
        },
      ],
      [
        '"Older" to a commit on the next page',
        asksFor('page', '2'),
        async () => {
          await open(`path=PAGED.md&at=${pagedSha(29)}&view=file&blame=0`, 'Load all');
          press('ArrowLeft');
        },
      ],
      [
        '"Newer" from a commit on the next page',
        asksFor('page', '2'),
        async () => {
          await open(`path=PAGED.md&at=${pagedSha(30)}&view=file&blame=0`, 'L0');
          press('ArrowRight');
        },
      ],
      [
        '"Before"',
        asksFor('sha', pagedSha(30)),
        async () => {
          await open(`path=PAGED.md&at=${pagedSha(29)}&view=diff&blame=0`, '◂ Before');
          clickButton('◂ Before');
        },
      ],
      [
        'the trace of a deletion',
        asksFor('sha', GAP_GHOST_SHA),
        async () => {
          await open(`path=src%2Fgap.ts&at=${GAP_NEW_SHA}&view=diff&blame=0`, 'stale1');
          child(DiffView).traceDeletion.emit({ start: 1, end: 2 });
        },
      ],
      [
        'a trace in the file view',
        asksFor('path', 'src/multi.ts'),
        async () => {
          await open('path=src%2Fmulti.ts&blame=0', 'Current version');
          child(FileView).trace.emit({ start: 1, end: 1 });
        },
      ],
      [
        'a rename candidate',
        asksFor('path', 'src/thruster.ts'),
        async () => {
          await open('path=src%2Fengine.ts', 'export const thrust = 1;');
          clickButton('History');
          await shown('Continue past the rename?');
          clickButton('Continue past the rename?');
          await shown('src/thruster.ts');
          clickButton('src/thruster.ts');
        },
      ],
      [
        'an origin candidate',
        asksFor('path', 'NOTES.md'),
        async () => {
          await open(`path=README.md&at=${NEW_SHA}&view=diff`, '@@ -1,1 +1,3 @@');
          clickButton('Trace');
          await shown('Where did these lines come from?');
          clickButton('Where did these lines come from?');
          await shown('NOTES.md');
          clickButton('NOTES.md');
        },
      ],
      [
        'a file of a merge in the Branch Explorer',
        asksFor('path', 'src/gap.ts'),
        async () => {
          await open('graph=1', 'docs: update readme');
          child(BranchExplorer).openFile.emit({
            path: 'src/gap.ts',
            sha: GAP_NEW_SHA,
            merge: true,
          });
        },
      ],
      [
        'a file that came with a merge, under a new name perhaps',
        (url) => url.pathname.endsWith(`/commits/${GAP_OLD_SHA}`),
        async () => {
          await open('graph=1', 'docs: update readme');
          child(BranchExplorer).openFile.emit({
            path: 'src/gap.ts',
            sha: GAP_GHOST_SHA,
            merge: true,
            previousPath: 'src/hole.ts',
          });
        },
      ],
    ];

    it.each(steps)('is taken once that is there: %s', async (_, needed, take) => {
      const sign = () => harness.routeNativeElement!.querySelector('[role="progressbar"]');
      const release = hold(needed);
      await take();
      const before = router.url;
      await textOnScreen();
      expect(sign()).not.toBeNull();

      release();
      await vi.waitFor(() => expect(router.url).not.toBe(before));
      await textOnScreen();
      expect(sign()).toBeNull();
    });

    it('ends without a word where there turns out to be nothing older', async () => {
      const sign = () => harness.routeNativeElement!.querySelector('[role="progressbar"]');
      const release = hold(asksFor('sha', pagedSha(30)));
      await open(`path=PAGED.md&at=${pagedSha(30)}&view=file&blame=0`, 'L0');
      const before = router.url;
      press('ArrowLeft');
      await textOnScreen();
      expect(sign()).not.toBeNull();

      release();
      await vi.waitFor(async () => {
        await textOnScreen();
        expect(sign()).toBeNull();
      });
      expect(router.url).toBe(before);
    });

    it('gives way to the next step', async () => {
      const first = hold(asksFor('page', '2'));
      const second = hold(asksFor('sha', pagedSha(30)));
      await open(`path=PAGED.md&at=${pagedSha(29)}&view=diff&blame=0`, '◂ Before');
      const before = router.url;
      press('ArrowLeft');
      clickButton('◂ Before');
      first();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(router.url).toBe(before);

      second();
      await vi.waitFor(() => expect(router.url).toContain('view=file'));
    });

    it('is not wanted any more once the reader moves on', async () => {
      const never = new Promise<never>(() => undefined);
      const lookUp = vi.spyOn(TestBed.inject(RepoStore), 'newerCommit').mockReturnValue(never);
      await open(`path=PAGED.md&at=${pagedSha(1)}&view=file&blame=0`, 'L0');
      press('ArrowRight');
      const wanted = lookUp.mock.calls[0][2];
      expect(wanted()).toBe(true);

      await open('path=PAGED.md&blame=0', 'Current version');
      expect(wanted()).toBe(false);
    });

    it('does not wait for the list of commits when it leads "Before" a hunk', async () => {
      hold(asksFor('sha', 'main'));
      await open(`path=README.md&at=${NEW_SHA}&view=diff&blame=0`, '◂ Before');
      clickButton('◂ Before');
      await vi.waitFor(() => expect(router.url).toContain(`at=${OLD_SHA}`));
    });

    it.each(steps)('leaves the reader where they have gone: %s', async (_, needed, take) => {
      let asked = false;
      const release = hold((url) => needed(url) && (asked = true));
      await take();
      await vi.waitFor(() => expect(asked).toBe(true));
      await open('path=README.md&blame=0', 'Current version');
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await textOnScreen();
      expect(router.url).toBe('/r/acme/rocket?path=README.md&blame=0');
    });

    const notice = () => harness.routeNativeElement!.querySelector('app-notice-bar[role="alert"]');
    const noticed = (reason: string) =>
      vi.waitFor(async () => {
        await textOnScreen();
        expect(notice()?.textContent).toContain(reason);
      });

    it.each(steps)('says why it is not taken, until it can be: %s', async (_, needed, take) => {
      const answerAgain = refuse(needed);
      await take();
      const before = router.url;
      await noticed('failed with status 500');
      expect(router.url).toBe(before);

      answerAgain();
      notice()!.querySelector('button')!.click(); // Try again
      await vi.waitFor(() => expect(router.url).not.toBe(before));
      await textOnScreen();
      expect(notice()).toBeNull();
    });

    it.each([
      ['a commit, without asking where that is', GAP_NEW_SHA, false, GAP_NEW_SHA, 'src/hole.ts', 0],
      ['a merge that changed it itself', GAP_NEW_SHA, true, GAP_NEW_SHA, 'src/hole.ts', 1],
      ['a merge that brought it along', GAP_GHOST_SHA, true, GAP_OLD_SHA, null, 1],
    ])('opens a renamed file of %s', async (_, sha, merge, at, base, listings) => {
      await open('graph=1', 'docs: update readme');
      const asked: string[] = [];
      hold((url) => url.searchParams.has('path') && asked.push(url.href) < 0);
      const target = { path: 'src/gap.ts', previousPath: 'src/hole.ts', sha, merge };
      child(BranchExplorer).openFile.emit(target);
      await vi.waitFor(() => expect(router.url).toContain('path='));

      const { queryParams } = router.parseUrl(router.url);
      expect(queryParams).toMatchObject({ path: 'src/gap.ts', at, view: 'diff' });
      expect(queryParams['base'] ?? null).toBe(base);
      expect(asked.filter((url) => url.includes(`sha=${sha}`))).toHaveLength(listings);
    });

    it('takes the reason back while it tries again', async () => {
      const [, needed, take] = steps[0];
      refuse(needed);
      await take();
      await noticed('failed with status 500');

      const release = hold(needed);
      notice()!.querySelector('button')!.click();
      await textOnScreen();
      expect(notice()).toBeNull();

      release();
      await noticed('failed with status 500');
    });

    it('does not carry the reason along to where the reader goes next', async () => {
      const [, needed, take] = steps[0];
      refuse(needed);
      await take();
      await noticed('failed with status 500');

      await open('path=README.md&blame=0', '# Rocket');
      expect(notice()).toBeNull();
    });

    it('keeps the reason to itself when the reader has gone elsewhere', async () => {
      const [, needed, take] = steps[0];
      refuse(needed);
      const release = hold(needed);
      await take();
      await open('path=README.md&blame=0', '# Rocket');
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));

      await textOnScreen();
      expect(notice()).toBeNull();
    });

    it('drops the reason when the repository is loaded again', async () => {
      const [, needed, take] = steps[0];
      const answerAgain = refuse(needed);
      await take();
      await noticed('failed with status 500');

      answerAgain();
      TestBed.inject(RepoStore).retry();
      await shown('Current version');
      expect(notice()).toBeNull();
    });
  });

  it('does not take a step whose page arrives after the reader has moved on', async () => {
    const release = hold((url) => url.searchParams.get('page') === '2');
    await harness.navigateByUrl(
      `/r/acme/rocket?path=PAGED.md&at=${pagedSha(29)}&view=file&blame=0`,
    );
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Load all'));

    press('ArrowLeft'); // has to wait for page 2
    press('ArrowRight');
    await vi.waitFor(() => expect(router.url).toContain(`at=${pagedSha(28)}`));
    release();

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('paged commit 30'); // page 2 is there
      expect(text).not.toContain('Loading');
    });
    expect(router.url).toContain(`at=${pagedSha(28)}`);
  });

  it('keeps the file-view shortcuts away from the hidden file in Insights and the Branch Explorer', async () => {
    for (const panel of ['insights=hotspots', 'graph=1']) {
      await harness.navigateByUrl(`/r/acme/rocket?path=README.md&${panel}`);
      await textOnScreen();

      const arrow = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        bubbles: true,
        cancelable: true,
      });
      document.dispatchEvent(arrow);
      press('b');
      press('h');
      await textOnScreen();

      // No commit stepped behind the panel, blame and history untouched, and
      // the arrow key left free for the panel's own scrolling.
      expect(arrow.defaultPrevented).toBe(false);
      expect(router.url).not.toContain('at=');
      expect(router.url).not.toContain('blame=0');
      expect(harness.routeNativeElement!.querySelector('app-file-history')).toBeNull();
    }
  });

  it('does not fire shortcuts while the finder overlay is open', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=README.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('# Rocket');
    });

    press('p', { meta: true }); // open the finder
    await vi.waitFor(() =>
      expect(harness.routeNativeElement!.querySelector('app-file-finder')).not.toBeNull(),
    );

    press('t'); // would collapse the tree, but the finder owns the keyboard
    await textOnScreen();
    expect(harness.routeNativeElement!.querySelector('app-file-tree')).not.toBeNull();
    expect(harness.routeNativeElement!.querySelector('app-file-finder')).not.toBeNull();
  });

  it('splits the changes view with blame on both sides', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);

    await vi.waitFor(async () => {
      expect(router.url).not.toContain('blame=0');
      const text = await textOnScreen();
      // Split header: parent on the left, the commit on the right.
      expect(text).toContain('Before');
      expect(text).toContain('After');
      expect(text).toContain(OLD_SHA.slice(0, 7));
      expect(text).toContain(NEW_SHA.slice(0, 7));
      // Both sides carry annotations: the parent version is all Grace's,
      // the commit's version adds Ada's lines.
      expect(text).toContain('01.01.2026 Grace');
      expect(text).toContain('01.06.2026 Ada');
      // Content of both sides, aligned: the surviving line and the addition.
      expect(text).toContain('# Rocket v0');
      expect(text).toContain('Go!');
    });

    // Clicking an annotation still travels, targeting the line at the
    // introducing commit — Ada's first block starts at line 2 of NEW.
    clickButton('01.06.2026 Ada');
    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${NEW_SHA}`);
      expect(router.url).toContain('line=2');
    });

    // Turning blame off returns to the unified diff.
    clickButton('Blame');
    await vi.waitFor(async () => {
      expect(router.url).toContain('blame=0');
      expect(await textOnScreen()).toContain('@@ -1,1 +1,3 @@');
    });
  });

  describe('under a name that a file had before it was renamed', () => {
    const tip = '/r/acme/rocket?path=src%2Fengine.ts';
    const old = `${tip}&as=src%2Fthruster.ts&at=${OLD_SHA}&view=diff`;
    const shown = (text: string) =>
      vi.waitFor(async () => expect(await textOnScreen()).toContain(text));
    const isAt = (link: Record<string, string>) =>
      vi.waitFor(() => expect(router.parseUrl(router.url).queryParams).toEqual(link));
    const there = { path: 'src/engine.ts', as: 'src/thruster.ts', at: OLD_SHA, view: 'diff' };

    it('leads there from an annotation, a trace and an origin, and back', async () => {
      await harness.navigateByUrl(tip);
      await shown('01.01.2026 Grace');
      clickButton('01.01.2026 Grace'); // the annotation of line 2
      await isAt({ ...there, line: '2' });
      await shown('Back to main');
      clickButton('Back to main');
      await isAt({ path: 'src/engine.ts' });

      await shown('export const unit');
      child(FileView).trace.emit({ start: 2, end: 2 });
      await shown('src/thruster.ts');
      clickButton('src/thruster.ts'); // what the trace has found
      await isAt({ ...there, line: '2' });
      await harness.navigateByUrl(router.url.replace('view=diff', 'view=file'));
      child(FileView).retry.emit('src/thruster.ts');
      await shown('Tracing line 2'); // still: it is the same file

      clickButton('Back to main');
      await isAt({ path: 'src/engine.ts' });
      child(FileHistory).originDiff.emit({ path: 'NOTES.md' } as HunkOriginCandidate);
      await isAt({ ...there, line: '2', base: 'NOTES.md' });
    });

    it.each([
      ['back to the tip', () => clickButton('Back to main'), { path: 'src/engine.ts' }],
      [
        'to another branch',
        () => child(BranchPicker).refSelect.emit('next'),
        { path: 'src/engine.ts', ref: 'next' },
      ],
      [
        'to the origin of lines',
        () =>
          child(FileHistory).originSelect.emit({
            ...{ path: 'NOTES.md', line: 2, parentSha: OLD_SHA },
            ...{ score: 1, fileSimilarity: 1, deleted: true },
          }),
        { path: 'NOTES.md', at: OLD_SHA, view: 'file', line: '2' },
      ],
    ])('is left behind by a step %s', async (_, leave, target) => {
      await harness.navigateByUrl(old);
      await shown('export const thrust = 0;');
      expect(child(FileTree).selectedPath()).toBe('src/engine.ts');
      if (!child(FileHistory)) clickButton('History');
      leave();
      await isAt(target);
    });

    it.each([
      ['v1', { path: 'src/thruster.ts', ref: 'v1' }], // which only knows that name
      ['split', { path: 'src/engine.ts', ref: 'split' }], // which has files of both names
    ])('leads to the file on the branch "%s"', async (branch, target) => {
      await harness.navigateByUrl(old);
      await shown('export const thrust = 0;');
      child(BranchPicker).refSelect.emit(branch);
      await isAt(target);
    });

    it('leads to the file at a commit from the Branch Explorer', async () => {
      await harness.navigateByUrl(`${old}&graph=1`);
      await shown('docs: update readme');
      child(BranchExplorer).browse.emit(OLD_SHA);
      await isAt({ path: 'src/thruster.ts', ref: OLD_SHA });
      await shown('export const thrust = 0;');
    });

    it('does not keep the reader from a branch on which it cannot be looked up', async () => {
      await harness.navigateByUrl(old);
      await shown('export const thrust = 0;');
      refuse((url) => url.searchParams.get('ref') === 'v1');
      child(BranchPicker).refSelect.emit('v1');
      await isAt({ path: 'src/engine.ts', ref: 'v1' });
    });

    it('is left behind by a file from the Branch Explorer, also by one that is gone', async () => {
      await harness.navigateByUrl(`${old}&graph=1`);
      await shown('docs: update readme');
      child(BranchExplorer).openFile.emit({ path: 'NOTES.md', sha: NEW_SHA, merge: false });
      await isAt({ path: 'NOTES.md', at: NEW_SHA, view: 'diff' });
      await shown('Back to main');
      clickButton('Back to main');
      await isAt({ path: 'NOTES.md' });
    });

    it('is left behind by "Newer", which goes on under the present name', async () => {
      await harness.navigateByUrl(old);
      await shown('export const thrust = 0;');
      clickButton('Newer');
      const base = 'src/thruster.ts';
      await isAt({ path: 'src/engine.ts', at: RENAME_SHA, view: 'diff', base });
      await shown('export const thrust = 1;'); // what it has changed along with the name
      const next = vi.spyOn(TestBed.inject(RepoStore), 'newerCommit');
      next.mockResolvedValueOnce({ sha: NEW_SHA, path: 'src/engine.ts' });
      clickButton('Newer');
      await isAt({ path: 'src/engine.ts', at: NEW_SHA, view: 'diff' });

      // The commit that has taken the old name away is shown under the new one, too. From there
      // it goes to the tip when nothing has changed the file since.
      await harness.navigateByUrl(old.replace(OLD_SHA, RENAME_SHA));
      await shown('Back to main');
      clickButton('Newer');
      await isAt({ path: 'src/engine.ts', at: RENAME_SHA, view: 'diff', base });
      await shown('export const thrust = 1;');
      clickButton('Newer');
      await isAt({ path: 'src/engine.ts' });

      // A link that does not know the present name ends there as well, even when that name
      // belongs to another file today.
      for (const name of ['src/thruster.ts', 'README.md']) {
        next.mockResolvedValueOnce({ sha: null, path: 'src/engine.ts' });
        await harness.navigateByUrl(`/r/acme/rocket?path=${name}&at=${RENAME_SHA}`);
        await shown('Back to main');
        clickButton('Newer');
        await isAt({ path: 'src/engine.ts' });
      }

      // The old name goes on for a while, or for good beside the present one.
      for (const as of ['src/thruster.ts', 'README.md']) {
        next.mockResolvedValueOnce({ sha: NEW_SHA, path: as });
        await harness.navigateByUrl(`${tip}&as=${as}&at=${OLD_SHA}&view=diff`);
        await shown('Back to main');
        clickButton('Newer');
        await isAt({ path: 'src/engine.ts', as, at: NEW_SHA, view: 'diff' });
      }
    });

    it('stays when "Newer" does not know how the file came to its present name', async () => {
      await harness.navigateByUrl(old);
      await shown('export const thrust = 0;');
      const next = vi.spyOn(TestBed.inject(RepoStore), 'newerCommit');
      next.mockResolvedValueOnce({ sha: null, path: 'src/thruster.ts' });
      clickButton('Newer');
      await shown('No later version is known under the name "src/thruster.ts".');
      await isAt(there);

      // The file is gone: where its name ends is the end.
      next.mockResolvedValueOnce({ sha: null, path: 'src/thruster.ts' });
      await harness.navigateByUrl(old.replace('engine.ts', 'motor.ts'));
      await shown('Back to main');
      clickButton('Newer');
      await isAt({ path: 'src/thruster.ts' });
    });

    it.each([
      ['"Before"', () => child(DiffView).before.emit({ oldStart: 2, newStart: 5 }), { blame: '1' }],
      [
        'the trace of lines that are gone',
        () => child(DiffView).traceDeletion.emit({ start: 2, end: 2 }),
        {},
      ],
    ])('is where %s leads to, at the line that it had there', async (_, click, options) => {
      const base = 'src/thruster.ts';
      await harness.navigateByUrl(`${tip}&at=${RENAME_SHA}&view=diff&base=${base}`);
      await shown(`vs ${base}`);
      click();
      await isAt({ ...there, view: 'file', line: '2', ...options });
    });

    it('leaves the Owners panel with the folder in which the file is today', async () => {
      const link = `path=README.md&as=src%2Fthruster.ts&at=${OLD_SHA}&view=file`;
      await harness.navigateByUrl(`/r/acme/rocket?${link}`);
      await shown('export const thrust = 0;');
      clickButton('Owners');
      await shown('Ownership');
      expect(child(OwnershipPanel).folderPath()).toBe('');
    });

    it('does not count without the commit at which the file had it', async () => {
      await harness.navigateByUrl(`${tip}&as=src%2Fthruster.ts&at=nonsense&view=file`);
      await shown("isn't a valid commit id");
      await shown('export const unit = 1;');

      clickButton('History');
      await shown('Continue past the rename?');
      clickButton('Continue past the rename?');
      await shown('src/thruster.ts');
      clickButton('Diff');
      const base = 'src/thruster.ts';
      await isAt({ path: 'src/engine.ts', at: RENAME_SHA, view: 'diff', base });
    });

    it('stays when that version is compared with the name before', async () => {
      const link = `path=README.md&as=src%2Fengine.ts&at=${RENAME_SHA}&view=file`;
      await harness.navigateByUrl(`/r/acme/rocket?${link}`);
      await shown('Continue past the rename?');
      clickButton('Continue past the rename?');
      await shown('src/thruster.ts');
      clickButton('Diff');
      const names = { path: 'README.md', as: 'src/engine.ts', base: 'src/thruster.ts' };
      await isAt({ ...names, at: RENAME_SHA, view: 'diff' });
    });
  });

  it('compares with the old name where a commit has changed the lines and the name', async () => {
    const comparison = `path=src%2Fengine.ts&at=${RENAME_SHA}&view=diff`;
    const base = 'base=src%2Fthruster.ts';
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fengine.ts');
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('01.03.2026 Ada'));
    clickButton('01.03.2026 Ada'); // the annotation of the lines that it has added
    await vi.waitFor(async () => {
      expect(router.url).toBe(`/r/acme/rocket?${comparison}&line=1&${base}`);
      expect(await textOnScreen()).toContain('vs src/thruster.ts');
    });

    // From there on under the old name…
    clickButton('◂ Before');
    await vi.waitFor(async () => {
      const link = `at=${OLD_SHA}&view=file&line=1&as=src%2Fthruster.ts&blame=1`;
      expect(router.url).toBe(`/r/acme/rocket?path=src%2Fengine.ts&${link}`);
      expect(await textOnScreen()).toContain('01.01.2026 Grace');
    });

    // …whose changes at that commit are the same, and can be traced as well.
    const there = `as=src%2Fthruster.ts&at=${RENAME_SHA}&view=diff&blame=0`;
    const link = `/r/acme/rocket?path=src%2Fengine.ts&${there}`;
    await harness.navigateByUrl(link);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('export const unit = 1;'));
    clickButton('Trace');
    await vi.waitFor(async () => {
      expect(router.url).toBe(`${link}&line=1`);
      const text = await textOnScreen();
      expect(text).toContain('Tracing line 1');
      expect(text).toContain('refactor: rename thruster to engine');
      expect(text).toContain('docs: initial readme');
    });

    // What it has found leads to the same comparison.
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fengine.ts');
    clickButton('refactor: rename thruster to engine');
    await vi.waitFor(() => expect(router.url).toContain(`at=${RENAME_SHA}&view=diff`));
    expect(router.url).toContain(base);
  });

  it('annotates the before side when the parent is absent from the file history', async () => {
    // gap.ts was rewritten by GAP_NEW, whose parent (GAP_GHOST) never touched
    // the file and so is not in its history. The before side must still be
    // annotated — anchored on the previous commit that did touch it (GAP_OLD) —
    // so its (deleted) old lines stay navigable.
    await harness.navigateByUrl(`/r/acme/rocket?path=src/gap.ts&at=${GAP_NEW_SHA}&view=diff`);

    await vi.waitFor(async () => {
      expect(router.url).not.toContain('blame=0');
      await textOnScreen();
      const diff = harness.routeNativeElement!.querySelector('app-diff-view');
      expect(diff).not.toBeNull();
      const diffText = diff!.textContent ?? '';
      expect(diffText).toContain('Before');
      expect(diffText).toContain('After');
      // The whole file was rewritten, so the old lines survive only on the
      // before side. Grace's annotation appears there despite the parent commit
      // being absent from gap.ts's history; the new lines are Ada's.
      expect(diffText).toContain('02.02.2026 Grace');
      expect(diffText).toContain('09.09.2026 Ada');
    });

    // The before-side annotation is a real, navigable blame button.
    const before = Array.from(
      harness
        .routeNativeElement!.querySelector('app-diff-view')!
        .querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => (b.textContent ?? '').includes('02.02.2026 Grace'));
    expect(before).toBeTruthy();
  });

  it('reopens the history panel from the changes view at a historic commit', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('@@ -1,1 +1,3 @@');
      expect(text).toContain('docs: initial readme'); // panel auto-opened
    });

    // Close the panel, then reopen it from the diff header's History toggle.
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Close history panel"]')!
      .click();
    await vi.waitFor(async () => {
      expect(await textOnScreen()).not.toContain('docs: initial readme');
    });

    clickButton('History');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('docs: initial readme');
    });
  });

  it('steps before a hunk into the annotated parent version', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('@@ -1,1 +1,3 @@');
    });

    clickButton('◂ Before');

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${OLD_SHA}`);
      expect(router.url).toContain('view=file');
      expect(router.url).toContain('blame=1');
      expect(router.url).toContain('line=1');
      const text = await textOnScreen();
      expect(text).toContain('# Rocket v0');
      expect(text).toContain('01.01.2026 Grace'); // blame gutter of the parent version
    });
  });

  it('leaves the reader where they have gone while "Before" was looking', async () => {
    const release = hold((url) => url.searchParams.get('sha') === GAP_GHOST_SHA);
    await harness.navigateByUrl(`/r/acme/rocket?path=src/gap.ts&at=${GAP_NEW_SHA}&view=diff`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('stale1'));

    clickButton('◂ Before');
    await harness.navigateByUrl('/');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(router.url).toBe('/');
  });

  it('traces a hunk to only the commits that changed its lines', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('@@ -1,1 +1,3 @@');
      expect(text).toContain('docs: initial readme'); // full history in the panel
    });

    clickButton('Trace');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      // The hunk added lines 2–3; only the commit that introduced them stays.
      expect(text).toContain('Tracing lines 2–3');
      expect(text).toContain('docs: update readme');
      expect(text).not.toContain('docs: initial readme');
      expect(text).toContain('Introduced these lines.');
    });

    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Stop tracing"]')!
      .click();

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).not.toContain('Tracing lines');
      expect(text).toContain('docs: initial readme'); // full history is back
    });
  });

  it('still has the trace after a visit to the start page', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('@@ -1,1 +1,3 @@'));
    clickButton('Trace');
    const traced = 'Introduced these lines.';
    await vi.waitFor(async () => expect(await textOnScreen()).toContain(traced));

    const url = router.url;
    await router.navigateByUrl('/');
    await harness.navigateByUrl(url);
    expect(await textOnScreen()).toContain(traced);
  });

  it('traces a single change run inside a merged display hunk', async () => {
    await harness.navigateByUrl(
      `/r/acme/rocket?path=src%2Fmulti.ts&at=${RUN_SHA}&view=diff&blame=0`,
    );
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('@@ -1,7 +1,7 @@');
      expect(text).toContain('chore: touch middle line'); // full history in the panel
    });

    clickButton('Trace');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Tracing line 1');
      expect(text).toContain('feat: update edge lines');
      expect(text).not.toContain('chore: touch middle line');
    });
  });

  it('traces a manually selected line range', async () => {
    await harness.navigateByUrl(
      `/r/acme/rocket?path=src%2Fmulti.ts&at=${RUN_SHA}&view=diff&blame=0`,
    );
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('@@ -1,7 +1,7 @@');
    });

    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Select line 1"]')!
      .click();
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Select line 7"]')!
      .click();
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('lines 1–7');
    });

    clickButton('Trace selection');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Tracing lines 1–7');
      expect(text).toContain('feat: update edge lines');
      expect(text).toContain('chore: touch middle line');
    });
  });

  it('traces a range selected in the current version blame gutter', async () => {
    // The most valuable case: start a trace straight from the file you are
    // reading. With no commit selected, the range anchors at the most recent
    // commit that touched the file (its line numbers match the tip).
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fmulti.ts');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Current version');
      expect(
        harness.routeNativeElement!.querySelector('[aria-label="Select line 1"]'),
      ).not.toBeNull();
    });

    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Select line 1"]')!
      .click();
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Select line 7"]')!
      .click();
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('lines 1–7');
    });

    clickButton('Trace selection');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Tracing lines 1–7');
      expect(text).toContain('feat: update edge lines');
      expect(text).toContain('chore: touch middle line');
    });
  });

  it('highlights a deep-linked line range with no active trace', async () => {
    // The range lives in the URL (`line=1-7`), so a shared link or reload
    // highlights the whole span — not just its first line — without a trace.
    await harness.navigateByUrl(
      `/r/acme/rocket?path=src%2Fmulti.ts&at=${RUN_SHA}&view=diff&blame=0&line=1-7`,
    );
    await vi.waitFor(() => {
      const highlighted = harness.routeNativeElement!.querySelectorAll('.trace-highlight-row');
      expect(highlighted.length).toBeGreaterThan(1);
    });
  });

  it('traces moved lines and highlights their range in filtered commits', async () => {
    await harness.navigateByUrl(
      `/r/acme/rocket?path=src%2Fmove.ts&at=${MOVE_EDIT_SHA}&view=diff&blame=0`,
    );
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('@@ -1,3 +1,3 @@');
      expect(text).toContain('fix: edit moved line');
    });

    clickButton('Trace');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Tracing line 3');
      expect(text).toContain('fix: edit moved line');
      expect(text).toContain('refactor: move line block');
      expect(text).toContain('feat: add move fixture');
    });

    clickButton('refactor: move line block');

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${MOVE_SHA}`);
      expect(router.url).toContain('line=3');
      const highlighted = Array.from(
        harness.routeNativeElement!.querySelectorAll<HTMLElement>('.trace-highlight-row'),
      );
      expect(highlighted.some((row) => (row.textContent ?? '').includes('B'))).toBe(true);
    });

    clickButton('feat: add move fixture');

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${MOVE_ROOT_SHA}`);
      expect(router.url).toContain('line=2');
      const highlighted = Array.from(
        harness.routeNativeElement!.querySelectorAll<HTMLElement>('.trace-highlight-row'),
      );
      expect(highlighted.some((row) => (row.textContent ?? '').includes('B'))).toBe(true);
    });
  });

  it('searches where traced lines came from and jumps to the source', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('@@ -1,1 +1,3 @@');
    });

    clickButton('Trace');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Introduced these lines.');
    });

    clickButton('Where did these lines come from?');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      // NOTES.md was deleted by the same commit and contains the block.
      expect(text).toContain('NOTES.md');
      expect(text).toContain('100% match');
      expect(text).toContain('line 2');
      expect(text).toContain('of file'); // whole-file similarity, for "where from"
      expect(text).toContain('deleted');
    });

    clickButton('NOTES.md');

    await vi.waitFor(async () => {
      expect(router.url).toContain('path=NOTES.md');
      expect(router.url).toContain(`at=${OLD_SHA}`);
      expect(router.url).toContain('line=2');
      // The source file renders at its pre-deletion version.
      expect(await textOnScreen()).toContain('hello');
    });
  });

  it('diffs the introduced lines against an origin candidate', async () => {
    await harness.navigateByUrl(`/r/acme/rocket?path=README.md&at=${NEW_SHA}&view=diff`);
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('@@ -1,1 +1,3 @@');
    });

    clickButton('Trace');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Introduced these lines.');
    });

    clickButton('Where did these lines come from?');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('NOTES.md');
    });

    clickButton('Diff'); // the per-candidate "Diff against this source" action

    await vi.waitFor(async () => {
      // The traced file at the introducing commit, compared against the source:
      // the lines they share (the moved block) line up while the rest is +/−.
      expect(router.url).toContain(`at=${NEW_SHA}`);
      expect(router.url).toContain('base=NOTES.md');
      expect(router.url).toContain('view=diff');
      expect(router.url).toContain('line=2-3');
      const text = await textOnScreen();
      expect(text).toContain('vs NOTES.md'); // header names the compared source
      expect(text).toContain('hello'); // the source's differing line, on the before side
    });
  });

  it('shows a file introduced by a rename as added, with the predecessor offered in history', async () => {
    // The oldest commit of a path's recorded history reads as the file's
    // creation: it is shown as added, not diffed against the file it was
    // renamed from, which the history offers via "Continue past the rename?"
    // instead (issue #8).
    await harness.navigateByUrl(`/r/acme/rocket?path=src%2Fengine.ts&at=${RENAME_SHA}&view=diff`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('export const thrust = 1;'); // the introduced file
      expect(text).toContain('nothing at parent'); // no previous version under this path
      expect(text).toContain('refactor: rename thruster to engine'); // history loaded
      expect(text).toContain('Continue past the rename?'); // the explicit way across
    });
    const text = await textOnScreen();
    // The rename is not pre-empted in the diff: no predecessor content, no step before.
    expect(text).not.toContain('export const thrust = 0;');
    expect(text).not.toContain('◂ Before');

    await vi.waitFor(async () => {
      const annotated = await textOnScreen();
      expect(annotated).toContain('01.03.2026 Ada'); // the introduced version, annotated
      expect(annotated).not.toContain('does not exist at');
    });
    expect(router.url).not.toContain('blame=0');
  });

  it('diffs the file against a chosen rename candidate, then clears back', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fengine.ts');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('export const thrust = 1;');
    });

    clickButton('History');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Continue past the rename?');
    });
    clickButton('Continue past the rename?');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('src/thruster.ts'); // the candidate
    });

    clickButton('Diff'); // the per-candidate "Diff against this predecessor" action

    await vi.waitFor(async () => {
      expect(router.url).toContain(`at=${RENAME_SHA}`);
      expect(router.url).toContain('base=src%2Fthruster.ts');
      const text = await textOnScreen();
      expect(text).toContain('export const thrust = 0;'); // predecessor, on the before side
      expect(text).toContain('export const thrust = 1;'); // the current file, after
    });

    // Clearing the comparison returns to the commit's own changes (added).
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Stop comparing"]')!
      .click();

    await vi.waitFor(async () => {
      expect(router.url).not.toContain('base=');
      const text = await textOnScreen();
      expect(text).toContain('nothing at parent'); // shown as introduced again
      expect(text).not.toContain('export const thrust = 0;');
    });
  });

  it('keeps the loaded commits in view when older ones cannot be loaded', async () => {
    const answerAgain = refuse((url) => url.searchParams.get('page') === '2');
    await harness.navigateByUrl('/r/acme/rocket?path=PAGED.md');
    await vi.waitFor(() => clickButton('History'));
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('paged commit 29');
    });

    clickButton('Load older commits');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('failed with status 500');
      expect(text).toContain('paged commit 29'); // what is loaded stays
      expect(text).not.toContain('paged commit 30');
    });

    answerAgain();
    clickButton('Load older commits');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('paged commit 30');
      expect(text).not.toContain('failed with status 500');
    });
  });

  it('retries a failed comparison against the same predecessor', async () => {
    // The predecessor cannot be loaded at first, so the comparison fails…
    const answerAgain = refuse((url) => url.pathname.endsWith('/contents/src/thruster.ts'));
    await harness.navigateByUrl(
      `/r/acme/rocket?path=src%2Fengine.ts&at=${RENAME_SHA}&view=diff&base=src%2Fthruster.ts&blame=0`,
    );
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Try again');
    });

    // …and "Try again" repeats that comparison, not the commit's own changes.
    answerAgain();
    clickButton('Try again');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('export const thrust = 0;'); // the predecessor
      expect(text).toContain('export const thrust = 1;');
      expect(text).not.toContain('Try again');
    });
    expect(router.url).toContain('base=src%2Fthruster.ts');
    expect(TestBed.inject(RepoStore).selectedBlame()).toBeNull(); // nobody asked for it
  });

  it('continues past a rename into the predecessor file with blame back on', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fengine.ts');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('export const thrust = 1;');
    });

    clickButton('Blame');
    await vi.waitFor(() => {
      expect(router.url).toContain('blame=0');
    });

    clickButton('History');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('refactor: rename thruster to engine');
      expect(text).toContain('Continue past the rename?');
    });

    clickButton('Continue past the rename?');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('src/thruster.ts');
      expect(text).toContain('99% match');
      expect(text).toContain('rename');
    });

    clickButton('src/thruster.ts');

    await vi.waitFor(async () => {
      expect(router.url).toContain('path=src%2Fengine.ts&as=src%2Fthruster.ts');
      expect(router.url).toContain(`at=${OLD_SHA}`);
      expect(router.url).not.toContain('blame=0');
      // The predecessor's own timeline: a root commit, everything new.
      const text = await textOnScreen();
      expect(text).toContain('initial commit — everything is new');
      expect(text).toContain('01.01.2026 Grace');
    });
  });

  it('renders the rename-away commit from the predecessor history', async () => {
    await harness.navigateByUrl('/r/acme/rocket?path=src%2Fengine.ts');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('export const thrust = 1;');
    });

    clickButton('History');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Continue past the rename?');
    });

    clickButton('Continue past the rename?');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('src/thruster.ts');
    });
    clickButton('src/thruster.ts');

    await vi.waitFor(() => {
      expect(router.url).toContain('path=src%2Fengine.ts&as=src%2Fthruster.ts');
      expect(router.url).toContain(`at=${OLD_SHA}`);
    });

    const renamed = 'refactor: rename thruster to engine';
    await vi.waitFor(async () => expect(await textOnScreen()).toContain(renamed));
    clickButton(renamed);

    await vi.waitFor(async () => {
      expect(router.url).toContain('path=src%2Fengine.ts&as=src%2Fthruster.ts');
      expect(router.url).toContain(`at=${RENAME_SHA}`);
      const text = await textOnScreen();
      expect(text).toContain('src/engine.ts');
      expect(text).toContain('export const thrust = 0;');
      expect(text).toContain('export const thrust = 1;');
      expect(text).not.toContain('does not exist at');
    });
  });
});

describe('ViewerPage · local repository', () => {
  let harness: RouterTestingHarness;
  let fs: FsLike;

  async function textOnScreen(): Promise<string> {
    await harness.fixture.whenStable();
    harness.detectChanges();
    return harness.routeNativeElement?.textContent ?? '';
  }

  function clickButton(includes: string): void {
    const buttons = Array.from(
      harness.routeNativeElement!.querySelectorAll<HTMLButtonElement>('button'),
    );
    const button = buttons.find((b) => (b.textContent ?? '').includes(includes));
    if (!button) throw new Error(`No button containing "${includes}" found`);
    button.click();
  }

  beforeEach(async () => {
    localStorage.clear();
    // The Owners panel is remembered open, so opening a file lands straight on
    // the folder section the auto-scan fills in.
    localStorage.setItem('time-tracer.owners-open', '1');

    fs = createMemFs();
    await git.init({ fs, dir: '/', defaultBranch: 'main' });
    await fs.promises.writeFile('/readme.md', 'hello world\n');
    await git.add({ fs, dir: '/', filepath: 'readme.md' });
    await git.commit({
      fs,
      dir: '/',
      message: 'init',
      author: {
        name: 'Ada',
        email: 'ada@example.com',
        timestamp: 1_700_000_000,
        timezoneOffset: 0,
      },
    });

    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter(
          [
            {
              path: 'local/:repo',
              component: ViewerPage,
              data: { provider: 'local', owner: 'local' },
            },
          ],
          withComponentInputBinding(),
        ),
        { provide: GIT_PROVIDERS, useExisting: LocalGitProvider, multi: true },
      ],
    });
    TestBed.inject(LocalRepos).register('demo', fs);
    harness = await RouterTestingHarness.create();
  });

  /** Reconnecting opens the folder with nothing cached. */
  const reload = (): void => {
    const repos = TestBed.inject(LocalRepos);
    vi.spyOn(repos, 'reconnect').mockImplementation(async (name) => {
      repos.register(name, { promises: fs.promises });
      return true;
    });
    harness
      .routeNativeElement!.querySelector<HTMLButtonElement>('[aria-label="Reload folder"]')!
      .click();
  };

  it('reads the folder again on demand, keeping the open file', async () => {
    await harness.navigateByUrl('/local/demo?path=readme.md');
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('hello world');
      expect(text).toContain('1 file · 0 folders');
    });

    // Two files are committed in the terminal meanwhile.
    await fs.promises.writeFile('/readme.md', 'hello again\n');
    await fs.promises.writeFile('/new.md', 'new\n');
    await git.add({ fs, dir: '/', filepath: ['readme.md', 'new.md'] });
    const author = { name: 'Bob', email: 'bob@example.com' };
    await git.commit({ fs, dir: '/', message: 'second', author });
    reload();

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('2 files · 0 folders');
      expect(text).toContain('hello again');
    });
    expect(TestBed.inject(Router).url).toBe('/local/demo?path=readme.md');
  });

  it('looks a shortened commit id up in the folder', async () => {
    const [{ oid }] = await git.log({ fs, dir: '/' });
    await harness.navigateByUrl(`/local/demo?path=readme.md&view=file&at=${oid.slice(0, 7)}`);
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('hello world'));
    expect(TestBed.inject(Router).url).toContain(`at=${oid}`);

    // One that is fetched later is found once the folder is read again.
    const author = { name: 'Bob', email: 'bob@example.com' };
    const branch = { ref: 'refs/heads/topic', parent: [oid] };
    const later = await git.commit({ fs, dir: '/', message: 'later', author, ...branch });
    const file = `/.git/objects/${later.slice(0, 2)}/${later.slice(2)}`;
    const content = await fs.promises.readFile(file);
    await fs.promises.unlink(file);

    await harness.navigateByUrl(`/local/demo?path=readme.md&view=file&at=${later.slice(0, 7)}`);
    const notice = () => harness.routeNativeElement!.querySelector('app-notice-bar');
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(notice()?.textContent).toContain(`Commit ${later.slice(0, 7)} was not found`);
    });
    expect(notice()!.querySelector('button')).toBeNull();

    await fs.promises.writeFile(file, content);
    reload();
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(notice()).toBeNull();
      expect(TestBed.inject(Router).url).toContain(`at=${later}`);
    });
  });

  it('shows the newest version when the folder does not have the commit in the link', async () => {
    await harness.navigateByUrl(`/local/demo?path=readme.md&view=file&at=${'ab'.repeat(20)}`);
    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Commit abababa was not found in this repository. Showing the newest');
      expect(text).toContain('hello world');
    });
  });

  it('offers to reconnect a folder after the page was reloaded', async () => {
    await harness.navigateByUrl('/local/gone?path=readme.md');
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Reconnect folder'));
  });

  it.each([
    ['stays, to ask again', true],
    ['goes to the start page, as there is no folder to ask for', false],
  ])('%s when a folder cannot be reconnected', async (_, known) => {
    const repos = TestBed.inject(LocalRepos);
    vi.spyOn(repos, 'reconnect').mockRejectedValue(new Error('not a git repository'));
    vi.spyOn(repos, 'preload').mockResolvedValue(known);
    await harness.navigateByUrl('/local/gone');
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('Reconnect folder'));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);

    [...harness.routeNativeElement!.querySelectorAll('button')]
      .find((button) => button.textContent?.includes('Reconnect folder'))!
      .click();
    await new Promise((resolve) => setTimeout(resolve));

    expect(navigate.mock.calls).toEqual(known ? [] : [[['/']]]);
  });

  it.each([true, false])('drops a late answer to the prompt (granted: %s)', async (granted) => {
    const repos = TestBed.inject(LocalRepos);
    repos.register('other', fs);
    let answer!: (granted: boolean) => void;
    vi.spyOn(repos, 'reconnect').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await harness.navigateByUrl('/local/gone');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('Reconnect folder');
    });
    [...harness.routeNativeElement!.querySelectorAll('button')]
      .find((button) => button.textContent?.includes('Reconnect folder'))!
      .click();

    await harness.navigateByUrl('/local/other');
    await vi.waitFor(async () => expect(await textOnScreen()).toContain('1 file'));
    const retry = vi.spyOn(TestBed.inject(RepoStore), 'retry');
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    answer(granted);
    await new Promise((resolve) => setTimeout(resolve));
    expect(retry).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('auto-displays the folder chart when the repo is read from local data', async () => {
    await harness.navigateByUrl('/local/demo?path=readme.md');

    await vi.waitFor(async () => {
      const text = await textOnScreen();
      expect(text).toContain('Folder · repository root');
      // The chart fills in with no "Scan this folder" click: the one file is
      // scanned and attributed to its author.
      expect(text).toContain('1 file scanned');
      expect(text).toContain('Ada');
    });
    // The opt-in prompt is gone because the chart is already shown.
    expect(await textOnScreen()).not.toContain('Scan this folder');
  });

  it('stays on the branch of the viewed commit for the version before', async () => {
    const commitOn = async (parent: string[], minute: number, name: string, text: string) => {
      const blob = new TextEncoder().encode(text);
      const oid = await git.writeBlob({ fs, dir: '/', blob });
      const tree = await git.writeTree({
        fs,
        dir: '/',
        tree: [{ mode: '100644', path: 'readme.md', oid, type: 'blob' }],
      });
      const timestamp = 1_700_000_000 + minute * 60;
      const by = { name, email: `${name}@example.com`, timestamp, timezoneOffset: 0 };
      const message = `by ${name}`;
      return git.writeCommit({
        fs,
        dir: '/',
        commit: { message, tree, parent, author: by, committer: by },
      });
    };
    // By date, the side branch's edit comes right before the viewed one.
    const root = await commitOn([], 0, 'Ada', 'one\ntwo\n');
    const before = await commitOn([root], 1, 'Grace', 'one\nmain\ntwo\n');
    const side = await commitOn([root], 2, 'Linus', 'side\none\ntwo\n');
    const viewed = await commitOn([before], 3, 'Ada', 'one\nmain\n2\n');
    const merge = await commitOn([viewed, side], 4, 'Ada', 'side\none\nmain\n2\n');
    await git.writeRef({ fs, dir: '/', ref: 'refs/heads/main', value: merge, force: true });

    await harness.navigateByUrl(`/local/demo?path=readme.md&at=${viewed}&view=diff`);
    const diff = (): string =>
      harness.routeNativeElement!.querySelector('app-diff-view')?.textContent ?? '';
    await vi.waitFor(async () => {
      await textOnScreen();
      expect(diff().match(/Grace/g)).toHaveLength(2); // on both sides
    });
    expect(diff()).not.toContain('Linus');

    clickButton('◂ Before');
    await vi.waitFor(() => expect(TestBed.inject(Router).url).toContain(`at=${before}`));
  });

  it('keeps the chart from cache after Clear, without bringing back the prompt', async () => {
    await harness.navigateByUrl('/local/demo?path=readme.md');
    await vi.waitFor(async () => {
      expect(await textOnScreen()).toContain('1 file scanned');
    });

    // Clearing the scan must not reveal the opt-in button again: the blame is
    // cached, so the chart stays — now folded straight from cache.
    clickButton('Clear');
    const text = await textOnScreen();
    expect(text).toContain('1 file scanned');
    expect(text).toContain('Ada');
    expect(text).not.toContain('Scan this folder');
    // The cache-folded chart has nothing to clear, so the action is gone too.
    expect(
      Array.from(harness.routeNativeElement!.querySelectorAll('button')).some((b) =>
        (b.textContent ?? '').includes('Clear'),
      ),
    ).toBe(false);
  });
});
