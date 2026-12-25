import { provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';

import { CoChangeState, SurvivalState } from '../../core/store/repo-store';
import { aggregateInsights } from '../../core/util/analysis';
import { HistoryScope, buildHistory } from '../../core/util/history-dataset';
import { resolveAuthors } from '../../core/util/identity';
import { CohortBucket, LineLifetime, summarizeSurvival } from '../../core/util/survival';
import { InsightsView } from './insights-view';

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-06-14T00:00:00Z');
const iso = (daysAgo: number): string => new Date(NOW - daysAgo * DAY_MS).toISOString();

/** A commit of a made-up history; whatever is left out does not matter to the test. */
interface Change {
  readonly files: readonly string[];
  readonly by?: string;
  readonly email?: string;
  /** Author date (ISO). */
  readonly at?: string;
  readonly deletions?: number;
}

interface Analysis extends Partial<Pick<CoChangeState, 'status' | 'message' | 'incomplete'>> {
  /** What the walk covered: 75 commits at most and all there are, unless stated. */
  readonly scope?: Partial<HistoryScope>;
  /** The files in the tree with their sizes in bytes; all changed files at 100 otherwise. */
  readonly sizes?: Readonly<Record<string, number>>;
  readonly minSupport?: number;
}

/**
 * What the store publishes for `changes` (newest first). They go through the
 * same dataset and the same analyses as a real walk, so a fixture cannot state
 * numbers that no repository would produce.
 */
function analysed(changes: readonly Change[], analysis: Analysis = {}): CoChangeState {
  const { scope, sizes, minSupport, ...rest } = analysis;
  const commits = changes.map(({ files, by = 'Ada', email, at, deletions }, i) => ({
    commit: {
      sha: `c${i}`,
      message: '',
      summary: '',
      authorName: by,
      authorEmail: email ?? null,
      authoredAt: at ?? iso(i),
      htmlUrl: '',
      parentShas: [],
    },
    changes: files.map((path, f) => ({
      path,
      status: 'modified',
      deletions: f === 0 ? deletions : undefined,
    })),
  }));
  const { focus, limit = 75, complete = true, mergesSkipped = 0, ...counts } = scope ?? {};
  const dataset = buildHistory(
    { commits, focus, limit, complete, mergesSkipped },
    {
      authors: resolveAuthors(commits.map(({ commit }) => commit)),
      exists: () => true,
      isGenerated: () => false,
    },
  );
  const history = { ...dataset, scope: { ...dataset.scope, ...counts } };
  const changed = changes.flatMap(({ files }) =>
    files.map((file): [string, number] => [file, 100]),
  );
  return {
    status: 'ready',
    history,
    ...aggregateInsights({
      history,
      sizes: new Map(sizes ? Object.entries(sizes) : changed),
      minSupport,
    }),
    ...rest,
  };
}

const times = <T>(count: number, item: T): T[] => Array.from({ length: count }, () => item);

const COUPLED: readonly Change[] = [
  { files: ['src/auth.ts', 'src/session.ts'] },
  { files: ['src/auth.ts', 'src/session.ts'] },
  { files: ['src/auth.ts', 'README.md'] },
];
const OVERVIEW = analysed([{ files: ['src/hot.ts'] }, { files: ['src/hot.ts'] }, ...COUPLED]);
// A hotspot whose file is absent from the current tree → size 0. squarify
// drops non-positive weights, so without the clamp it would list but not tile.
const ZERO_SIZED = analysed(times(2, { files: ['gone.ts'] }), { sizes: {} });
// Three differently-sized hotspots, to exercise the size-filter slider.
const SIZED = analysed(times(2, { files: ['src/tiny.ts', 'src/mid.ts', 'src/huge.ts'] }), {
  sizes: { 'src/tiny.ts': 100, 'src/mid.ts': 3000, 'src/huge.ts': 80000 },
});
// A single file's full-history coupling — driven through the `focus` input.
const FOCUSED = analysed(COUPLED, {
  scope: { focus: 'src/auth.ts', limit: 400 },
  minSupport: 1,
});
const COLLIDING = analysed(times(2, { files: ['src/a/index.ts', 'src/b/index.ts'] }));
// A 4-file clique → forms a cluster (≥ 3 files) for the graph.
const CLUSTERED = analysed(times(2, { files: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'] }));
// Two folders that always change together → module coupling at the auto depth.
const MODULES = analysed(times(2, { files: ['src/auth/login.ts', 'src/ui/button.ts'] }));
// Three folders forming a clique → a module cluster (≥ 3) for the graph.
const MODULE_CLUSTER = analysed(times(2, { files: ['api/a.ts', 'web/b.ts', 'db/c.ts'] }));
// Two folders that always change together, but via *different* files each time
// → no file pair clears minSupport, yet module coupling exists.
const MODULE_ONLY = analysed([
  { files: ['auth/a.ts', 'ui/x.ts'] },
  { files: ['auth/b.ts', 'ui/y.ts'] },
]);
// Ada & Bo share auth.ts/session.ts (a connected pair), though not within
// living memory; Cy only ever touches db.ts alone — a silo.
const TEAM = analysed([
  { by: 'Cy', files: ['src/db.ts'] },
  { by: 'Cy', files: ['src/db.ts'] },
  { by: 'Ada', files: ['src/auth.ts', 'src/session.ts'], at: '1990-01-01T00:00:00Z' },
  { by: 'Bo', files: ['src/auth.ts', 'src/session.ts'], at: '1980-01-01T00:00:00Z' },
  { by: 'Ada', files: ['src/auth.ts'], at: '1970-01-01T00:00:00Z' },
]);
// Two files: one orphaned (sole author long gone), one freshly co-owned.
const KNOWLEDGE = analysed(
  [
    { by: 'Ada', at: iso(2), files: ['src/fresh.ts'] },
    { by: 'Linus', at: iso(4), files: ['src/fresh.ts'] },
    { by: 'Gone', at: iso(220), files: ['src/legacy.ts'] },
    { by: 'Gone', at: iso(240), files: ['src/legacy.ts'] },
  ],
  { scope: { complete: false }, sizes: { 'src/legacy.ts': 800, 'src/fresh.ts': 400 } },
);
// A walk that stopped at its limit, with three commits that say nothing about files.
const SWEEP = Array.from({ length: 30 }, (_, i) => `sweep/${i}.ts`);
const CAPPED = analysed(
  [
    ...times(72, { files: ['src/hot.ts', 'src/auth.ts'] }),
    ...times(2, { files: SWEEP }),
    { files: [] },
  ],
  { scope: { complete: false, mergesSkipped: 4 } },
);

// A lifetime table with survivors (2020 + 2024 cohorts) and two deaths, so the
// Age tab has cohorts, authorship and a Kaplan–Meier curve to draw.
const SURVIVAL_NOW = Date.UTC(2026, 0, 1);
const LIFETIMES: LineLifetime[] = [
  { bornAt: Date.UTC(2020, 0, 1), diedAt: null, author: { authorName: 'Ada' } },
  { bornAt: Date.UTC(2020, 0, 1), diedAt: null, author: { authorName: 'Ada' } },
  { bornAt: Date.UTC(2024, 0, 1), diedAt: null, author: { authorName: 'Bob' } },
  { bornAt: Date.UTC(2019, 0, 1), diedAt: Date.UTC(2021, 0, 1), author: { authorName: 'Ada' } },
  { bornAt: Date.UTC(2019, 0, 1), diedAt: Date.UTC(2025, 0, 1), author: { authorName: 'Bob' } },
];
const SURVIVAL: SurvivalState = {
  status: 'ready',
  scanned: 12,
  total: 12,
  read: 12,
  report: summarizeSurvival(LIFETIMES, resolveAuthors([]), { now: SURVIVAL_NOW }),
};

describe('InsightsView', () => {
  let fixture: ComponentFixture<InsightsView>;
  let analyzed: number;
  let loadedAll: number;
  let survivalRuns: number;
  let focused: string[];
  let clearedFocus: number;
  let opened: string[];
  let bucketChanges: CohortBucket[];

  beforeEach(async () => {
    // jsdom has no layout, so scrollIntoView logs a "not implemented" error;
    // stub it so selecting a quadrant dot (which scrolls its row into view) is quiet.
    Element.prototype.scrollIntoView = () => {};

    await TestBed.configureTestingModule({
      imports: [InsightsView],
      providers: [provideZonelessChangeDetection()],
    }).compileComponents();

    fixture = TestBed.createComponent(InsightsView);
    analyzed = 0;
    loadedAll = 0;
    survivalRuns = 0;
    focused = [];
    clearedFocus = 0;
    opened = [];
    bucketChanges = [];
    fixture.componentInstance.cohortBucketChange.subscribe((b) => bucketChanges.push(b));
    fixture.componentInstance.analyze.subscribe(() => analyzed++);
    fixture.componentInstance.loadAll.subscribe(() => loadedAll++);
    fixture.componentInstance.computeSurvival.subscribe(() => survivalRuns++);
    fixture.componentInstance.focusFile.subscribe((p) => focused.push(p));
    fixture.componentInstance.clearFocus.subscribe(() => clearedFocus++);
    fixture.componentInstance.openFile.subscribe((p) => opened.push(p));
    await fixture.whenStable();
  });

  function text(): string {
    return (fixture.nativeElement.textContent ?? '').replace(/\s+/g, ' ');
  }

  function button(label: string): HTMLButtonElement | undefined {
    return Array.from(fixture.nativeElement.querySelectorAll('button') as HTMLButtonElement[]).find(
      (b) => b.textContent?.trim() === label,
    );
  }

  function clickContaining(label: string): void {
    const el = Array.from(
      fixture.nativeElement.querySelectorAll('button') as HTMLButtonElement[],
    ).find((b) => (b.textContent ?? '').includes(label));
    el!.click();
  }

  /** What the header says the figures on screen are based on. */
  function covers(): string {
    const label = fixture.nativeElement.querySelector('[aria-label="Commits analysed"]');
    return (label?.textContent ?? '').replace(/\s+/g, ' ').trim();
  }

  /** The tooltip behind one statement in {@link covers}. */
  function why(statement: string): string {
    const parts = fixture.nativeElement.querySelectorAll('[aria-label="Commits analysed"] [title]');
    return Array.from(parts as NodeListOf<HTMLElement>)
      .find((part) => part.textContent?.trim() === statement)!
      .getAttribute('title')!;
  }

  async function openTab(label: string): Promise<void> {
    button(label)!.click();
    await fixture.whenStable();
  }

  /** Moves a range slider (found by aria-label) to a value. */
  function drag(ariaLabel: string, value: number): void {
    const input = fixture.nativeElement.querySelector(
      `input[aria-label="${ariaLabel}"]`,
    ) as HTMLInputElement;
    input.value = String(value);
    input.dispatchEvent(new Event('input'));
  }

  async function setState(state: CoChangeState): Promise<void> {
    fixture.componentRef.setInput('state', state);
    await fixture.whenStable();
  }

  async function setFocus(focus: CoChangeState): Promise<void> {
    fixture.componentRef.setInput('focus', focus);
    await fixture.whenStable();
  }

  it('renders partial insights with a notice when the walk was cut short', async () => {
    await setState(
      analysed(COUPLED, {
        scope: { complete: false },
        incomplete:
          "GitHub's unauthenticated API rate limit (60 requests/hour per IP) is exhausted.",
      }),
    );

    const t = text();
    expect(t).toContain('partial insights'); // the non-blocking notice
    expect(t).toContain('rate limit'); // carries the provider's reason
    // The hotspot treemap still renders from the partial data.
    expect(fixture.nativeElement.querySelector('svg rect')).not.toBeNull();

    // Loading everything would only run into the same wall.
    expect(button('Load all')).toBeUndefined();
    await openTab('Bus factor');
    expect(text()).toContain('Based on the last 3 commits, up to where the analysis stopped.');
  });

  it('repeats the analysis that was stopped', async () => {
    const stopped = (scope: Partial<HistoryScope>): CoChangeState =>
      analysed(COUPLED, { scope: { complete: false, ...scope }, incomplete: 'limit reached' });
    const asked = (): unknown[] => {
      button('Try again')!.click();
      return [analyzed, loadedAll, focused];
    };

    await setState(stopped({}));
    expect(asked()).toEqual([1, 0, []]);
    await setState(stopped({ limit: null })); // "Load all", on its way
    expect(asked()).toEqual([1, 1, []]);
    await setState({ ...CAPPED, incomplete: 'limit reached' }); // "Load all", at its first request
    expect(asked()).toEqual([1, 2, []]);
    await setFocus(stopped({ focus: 'src/auth.ts' }));
    expect(asked()).toEqual([1, 2, ['src/auth.ts']]);
  });

  it('prompts when there is no result yet, and emits from both buttons', () => {
    expect(text()).toContain('Find files that change together');
    button('Analyze recent history')!.click();
    expect(analyzed).toBe(1);
    button('Load all commits')!.click();
    expect(loadedAll).toBe(1);
  });

  it('reports progress against the commit limit, and surfaces a ready message', async () => {
    await setState(analysed([], { status: 'computing', scope: { commits: 10, limit: 50 } }));
    expect(covers()).toBe('10/50 commits…');

    await setState(analysed([], { message: 'No commit history found.' }));
    expect(text()).toContain('No commit history found.');
    expect(text()).not.toContain('No file activity');
  });

  it('disables exports and flags the figures while the walk is computing', async () => {
    await setState({ ...OVERVIEW, status: 'computing' });
    expect(button('CSV')!.disabled).toBe(true);
    expect(text()).toContain('Analysis in progress');

    await setState(OVERVIEW);
    expect(button('CSV')!.disabled).toBe(false);
    expect(text()).not.toContain('Analysis in progress');
  });

  it('keeps a deep-linked tab when a cached focus is bound at creation', async () => {
    // A focus left in the store from a previous open binds at creation; it
    // must not override the tab the ?insights= deep link just asked for.
    const local = TestBed.createComponent(InsightsView);
    local.componentRef.setInput('tab', 'knowledge');
    local.componentRef.setInput('focus', FOCUSED);
    local.componentRef.setInput('state', OVERVIEW);
    await local.whenStable();
    expect(local.componentInstance.tab()).toBe('knowledge');

    // A focus picked after creation is a real coupling action — switch.
    local.componentRef.setInput('focus', analysed(COUPLED, { scope: { focus: 'src/ui.ts' } }));
    await local.whenStable();
    expect(local.componentInstance.tab()).toBe('coupling');
  });

  it('gates coupling exports on the focused walk, not the finished overview', async () => {
    await setState(OVERVIEW); // the overview finished long ago
    button('Coupling')!.click();
    await setFocus({ ...FOCUSED, status: 'computing' });

    // The screen shows the focused walk streaming in — the ready overview
    // behind it must not unlock a stale export.
    expect(button('CSV')!.disabled).toBe(true);
    expect(text()).toContain('Analysis in progress');

    await setFocus(FOCUSED);
    expect(button('CSV')!.disabled).toBe(false);
    expect(text()).not.toContain('Analysis in progress');
  });

  it('shows hotspots (treemap + list) by default and opens a file on click', async () => {
    await setState(OVERVIEW);
    expect(fixture.nativeElement.querySelector('svg rect')).not.toBeNull();
    expect(text()).toContain('hot.ts');

    clickContaining('hot.ts'); // the list row
    expect(opened).toEqual(['src/hot.ts']);
  });

  it('colours the treemap from cold to hot by score, in the colours of the theme', async () => {
    await setState(
      analysed([
        ...times(40, { files: ['src/hot.ts'] }),
        ...times(5, { files: ['src/warm.ts'] }),
        { files: ['src/cool.ts'] },
      ]),
    );
    const fill = (name: string): string | null | undefined =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('svg g'))
        .find((tile) => tile.textContent?.includes(name))
        ?.querySelector('rect')
        ?.getAttribute('fill');

    expect(fill('hot.ts')).toBe('var(--heat-4)');
    // Between two thresholds the fill is a blend, not the lower of the two colours.
    expect(fill('warm.ts')).toMatch(/^color-mix\(in srgb, var\(--heat-2\), var\(--heat-3\) \d/);
    expect(fill('cool.ts')).toMatch(/^color-mix\(in srgb, var\(--heat-0\), var\(--heat-1\) \d/);
  });

  it('still tiles a zero-size hotspot (absent from the tree), not just lists it', async () => {
    await setState(ZERO_SIZED);
    // size 0 would be dropped by squarify; clamped, it stays a tile so the
    // treemap and the ranked list stay consistent.
    expect(fixture.nativeElement.querySelector('svg rect')).not.toBeNull();
    expect(text()).toContain('gone.ts');
  });

  it('filters the hotspot treemap by file size', async () => {
    await setState(SIZED);
    // No limit by default: every file is shown.
    let t = text();
    expect(t).toContain('tiny.ts');
    expect(t).toContain('mid.ts');
    expect(t).toContain('huge.ts');

    // Lowering the max-size handle drops the larger files, keeping the small one.
    drag('Maximum file size', 50);
    await fixture.whenStable();
    t = text();
    expect(t).toContain('tiny.ts');
    expect(t).not.toContain('huge.ts');

    // Dragging it to the bottom filters everything out — a distinct empty state.
    drag('Maximum file size', 0);
    await fixture.whenStable();
    t = text();
    expect(t).not.toContain('tiny.ts');
    expect(t).toContain('No files within the selected size range.');
  });

  it('ignores a stale size filter once the control is hidden', async () => {
    await setState(SIZED);
    drag('Maximum file size', 0); // filter everything out
    await fixture.whenStable();

    // A later result with too few files to filter hides the slider — the stale
    // limit must not keep dropping the lone file with no control to restore it.
    await setState(analysed([{ files: ['src/hot.ts'] }]));
    expect(fixture.nativeElement.querySelector('input[aria-label="Maximum file size"]')).toBeNull();
    expect(text()).toContain('hot.ts');
  });

  it('switches to coupling and focuses a file when a pair is clicked', async () => {
    await setState(OVERVIEW);
    button('Coupling')!.click();
    await fixture.whenStable();

    expect(text()).toContain('auth.ts');
    expect(text()).toContain('session.ts');

    button('auth.ts')!.click();
    expect(focused).toEqual(['src/auth.ts']);
  });

  it('draws a coupling cluster graph and focuses a node on click', async () => {
    await setState(CLUSTERED);
    button('Coupling')!.click();
    await fixture.whenStable();

    // The cluster is drawn as an SVG node-link graph (edges + nodes).
    expect(fixture.nativeElement.querySelector('svg line')).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('svg circle').length).toBeGreaterThan(0);

    const node = Array.from(fixture.nativeElement.querySelectorAll('g') as SVGGElement[]).find(
      (g) => (g.querySelector('title')?.textContent ?? '').includes('src/b.ts'),
    );
    node!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(focused).toContain('src/b.ts');
  });

  it('hides clusters outside the size range slider', async () => {
    await setState(CLUSTERED); // a 4-file cluster, inside the default band (3–20)
    button('Coupling')!.click();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('svg circle')).not.toBeNull();

    // Lowering the max handle below 4 puts the cluster above the band…
    drag('Maximum cluster size', 3);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('svg circle')).toBeNull();

    // …and raising the min handle above 4 puts it below the band.
    drag('Maximum cluster size', 8);
    drag('Minimum cluster size', 5);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('svg circle')).toBeNull();
  });

  it('shows full paths when basenames collide', async () => {
    await setState(COLLIDING);
    button('Coupling')!.click();
    await fixture.whenStable();

    // Two index.ts files → labels fall back to the full path to disambiguate.
    expect(text()).toContain('src/a/index.ts');
    expect(text()).toContain('src/b/index.ts');
  });

  it('labels file cluster edges with their coupling strength', async () => {
    await setState(CLUSTERED); // a clique: every pair changes together → 100%
    button('Coupling')!.click();
    await fixture.whenStable();

    const labels = Array.from(
      fixture.nativeElement.querySelectorAll('svg text') as SVGTextElement[],
    ).map((t) => t.textContent?.trim());
    expect(labels).toContain('100%');
  });

  it('rolls coupling up to folders at an automatic depth, with the driving files', async () => {
    await setState(MODULES);
    button('Coupling')!.click();
    await fixture.whenStable();
    button('Modules')!.click();
    await fixture.whenStable();

    // Everything lives under src/, so the auto depth digs one level deeper and
    // surfaces src/auth ↔ src/ui instead of one meaningless "src" blob.
    expect(text()).toContain('src/auth');
    expect(text()).toContain('src/ui');
    // Each folder pair is grounded by the file pairs that drive it.
    expect(text()).toContain('via');
    expect(text()).toContain('login.ts');
    expect(text()).toContain('button.ts');
  });

  it('draws a module cluster graph with weighted edges', async () => {
    await setState(MODULE_CLUSTER);
    button('Coupling')!.click();
    await fixture.whenStable();
    button('Modules')!.click();
    await fixture.whenStable();

    // Three folders forming a clique → a node-link graph (edges + nodes).
    expect(fixture.nativeElement.querySelector('svg line')).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('svg circle').length).toBeGreaterThanOrEqual(3);

    // Each edge is labelled with the coupling strength (always together → 100%).
    const labels = Array.from(
      fixture.nativeElement.querySelectorAll('svg text') as SVGTextElement[],
    ).map((t) => t.textContent?.trim());
    expect(labels).toContain('100%');
  });

  it('reaches module coupling even when no file pair survives minSupport', async () => {
    await setState(MODULE_ONLY);
    button('Coupling')!.click();
    await fixture.whenStable();

    // No file pairs cleared minSupport, but the granularity toggle is still here…
    expect(text()).toContain('No files changed together');
    // …and with no file pairs there is nothing to export yet.
    expect(button('CSV')).toBeUndefined();

    button('Modules')!.click();
    await fixture.whenStable();

    // …and the module roll-up surfaces the auth ↔ ui coupling,
    expect(text()).toContain('auth');
    expect(text()).toContain('ui');
    // exportable as the module table even though no file pair survived.
    expect(button('CSV')).toBeDefined();
  });

  it('ignores root-level files in module coupling', async () => {
    // Manifests ride along with every commit; they must not become a module.
    await setState(analysed(times(2, { files: ['package.json', 'auth/a.ts', 'ui/x.ts'] })));
    button('Coupling')!.click();
    await fixture.whenStable();
    button('Modules')!.click();
    await fixture.whenStable();

    expect(text()).toContain('auth');
    expect(text()).toContain('ui');
    expect(text()).not.toContain('(root)');
  });

  it('truncates long cluster-graph node labels with a middle ellipsis', () => {
    const view = fixture.componentInstance as unknown as { nodeLabel(s: string): string };
    // Short labels pass through untouched.
    expect(view.nodeLabel('src/a/index.ts')).toBe('src/a/index.ts');
    // Long ones keep the head and the filename tail so both stay readable,
    // capped so the cluster graph can't push the layout past the viewport.
    expect(view.nodeLabel('compiler/rustc_expand/src/mbe/diagnostics.rs')).toBe(
      'compiler/rus…gnostics.rs',
    );
  });

  it('keeps all three tabs available once anything is analysed', async () => {
    // Even with only a file filter (no repo-wide overview), the tabs show.
    await setFocus(FOCUSED);
    expect(button('Hotspots')).toBeTruthy();
    expect(button('Coupling')).toBeTruthy();
    expect(button('Knowledge')).toBeTruthy();
  });

  it('maps knowledge risk (quadrant + list), flags the departed expert, and opens a file', async () => {
    await setState(KNOWLEDGE);
    button('Knowledge')!.click();
    await fixture.whenStable();

    // The risk quadrant plots each file as a bubble.
    expect(fixture.nativeElement.querySelector('svg circle')).not.toBeNull();
    const t = text();
    expect(t).toContain('legacy.ts');
    expect(t).toContain('Gone'); // the departed primary expert, named
    expect(t).toContain('gone'); // the "gone <when>" badge
    // The walk was capped, and the tab says so.
    expect(t).toContain('last 4 commits — load all commits for the complete picture');
    expect(t).toContain('orphaned'); // the ranked-list column header
    expect(t).toContain('of authored knowledge is held by people who have gone quiet');
    expect(t).toContain('known to only one person'); // bus-factor callout (legacy.ts)
    expect(t).toContain('Knowledge holders'); // the contributor breakdown

    // The row now selects/cross-highlights; the ↗ icon is the explicit "open file".
    const open = fixture.nativeElement.querySelector(
      'button[aria-label="Open src/legacy.ts"]',
    ) as HTMLButtonElement;
    open.click();
    expect(opened).toContain('src/legacy.ts');
  });

  it('gives those gone quiet the share the list below adds up to', async () => {
    await setState(
      analysed([
        ...times(9, { by: 'Timon', files: ['src/a.ts'] }),
        { by: 'Steven', at: iso(900), files: ['src/b.ts'] },
      ]),
    );
    await openTab('Knowledge');

    // One old commit weighs next to nothing by now, which is not the same as nothing.
    expect(text()).toContain('<1% of authored knowledge is held by people who have gone quiet');
    expect(text()).toMatch(/Knowledge holders Timon ?>99% ?Steven ?gone [^%]+?<1%/);
  });

  it('cross-highlights the list row and the quadrant dot, both directions', async () => {
    await setState(KNOWLEDGE);
    button('Knowledge')!.click();
    await fixture.whenStable();

    const selectRow = (name: string): HTMLButtonElement =>
      Array.from(
        fixture.nativeElement.querySelectorAll('button[aria-pressed]') as HTMLButtonElement[],
      ).find((b) => (b.textContent ?? '').includes(name))!;
    const selectionRing = (): Element | null =>
      fixture.nativeElement.querySelector('svg circle[stroke="var(--chart-indigo)"]');

    // Nothing selected: no ring on the chart, row not pressed.
    expect(selectionRing()).toBeNull();
    expect(selectRow('legacy.ts').getAttribute('aria-pressed')).toBe('false');

    // List → chart: clicking the row highlights its dot (and opens nothing).
    selectRow('legacy.ts').click();
    await fixture.whenStable();
    expect(selectRow('legacy.ts').getAttribute('aria-pressed')).toBe('true');
    expect(selectionRing()).not.toBeNull();
    expect(opened).toEqual([]);

    // Clicking the same row again clears the selection.
    selectRow('legacy.ts').click();
    await fixture.whenStable();
    expect(selectionRing()).toBeNull();

    // Chart → list: clicking the dot marks the matching row selected.
    const dot = fixture.nativeElement.querySelector('svg g.cursor-pointer') as SVGGElement;
    dot.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await fixture.whenStable();
    expect(selectRow('legacy.ts').getAttribute('aria-pressed')).toBe('true');
    expect(opened).toEqual([]);
  });

  it('reveals a hover tooltip with the file name and metrics over a quadrant bubble', async () => {
    await setState(KNOWLEDGE);
    button('Knowledge')!.click();
    await fixture.whenStable();

    // Nothing tooltip-specific until a bubble is hovered.
    expect(text()).not.toContain('bus factor');

    // The riskiest file (legacy.ts, 800 B) sorts first, so it's the first bubble.
    const bubble = fixture.nativeElement.querySelector('svg g.cursor-pointer') as SVGGElement;
    bubble.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
    await fixture.whenStable();

    const t = text();
    expect(t).toContain('bus factor'); // the expert / bus-factor line
    expect(t).toContain('800 B'); // the size, shown only in the tooltip

    bubble.dispatchEvent(new MouseEvent('mouseleave', { bubbles: true }));
    await fixture.whenStable();
    expect(text()).not.toContain('bus factor');
  });

  it('prompts to analyze on the knowledge tab when only a focus filter is set', async () => {
    await setFocus(FOCUSED); // focus auto-selects coupling…
    button('Knowledge')!.click(); // …switch to knowledge, which has no repo-wide state
    await fixture.whenStable();

    expect(text()).toContain('Analyze the history to map knowledge risk');
    button('Analyze recent history')!.click();
    expect(analyzed).toBe(1);
  });

  it('filters coupling to one file, drills on click, and opens/clears from the banner', async () => {
    await setFocus(FOCUSED); // the focus input auto-selects the Coupling tab

    const t = text();
    expect(t).toContain('Coupling for');
    expect(t).toContain('session.ts');
    expect(t).toContain('README.md'); // minSupport 1 in focus mode

    button('session.ts')!.click();
    expect(focused).toEqual(['src/session.ts']);

    button('Open file')!.click();
    expect(opened).toEqual(['src/auth.ts']);

    button('Clear filter')!.click();
    expect(clearedFocus).toBe(1);
  });

  it('shows the file filter alongside the overview, and keeps the overview when cleared', async () => {
    await setState(OVERVIEW);
    await setFocus(FOCUSED);

    // The filter takes over the coupling tab…
    expect(text()).toContain('Coupling for');

    // …and the repo-wide hotspots are still there underneath.
    button('Hotspots')!.click();
    await fixture.whenStable();
    expect(text()).toContain('hot.ts');
  });

  it('graphs only linked developers and lists the silos beneath', async () => {
    await setState(TEAM);
    button('Team')!.click();
    await fixture.whenStable();

    // Only the two linked developers (Ada, Bo) get a node; Cy works alone, so it
    // is left out of the graph and listed underneath instead.
    expect(fixture.nativeElement.querySelectorAll('svg circle').length).toBe(2);
    const titles = Array.from(
      fixture.nativeElement.querySelectorAll('svg title') as SVGTitleElement[],
    ).map((el) => el.textContent ?? '');
    expect(titles.some((title) => title.includes('Cy'))).toBe(false);

    const t = text();
    expect(t).toContain('3 developers');
    expect(t).toMatch(/\b1 tie\b/);
    expect(t).toContain('Most connected');
    expect(t).toContain('Working in isolation');
    expect(t).toContain('Cy'); // listed beneath the graph, not drawn in it
  });

  it('selects a developer to reveal their collaborators, and clears again', async () => {
    await setState(TEAM);
    button('Team')!.click();
    await fixture.whenStable();

    const node = Array.from(fixture.nativeElement.querySelectorAll('g') as SVGGElement[]).find(
      (g) => (g.querySelector('title')?.textContent ?? '').includes('Ada'),
    );
    node!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await fixture.whenStable();

    // The collaborator panel lists Bo with the shared-file count…
    expect(text()).toContain('Collaborators');
    expect(text()).toContain('2 shared');
    expect(text()).not.toContain('Most connected');

    button('Clear')!.click();
    await fixture.whenStable();
    expect(text()).toContain('Most connected');
    expect(text()).not.toContain('Collaborators');
  });

  it('prompts to analyze on the Team tab when only a file filter is active', async () => {
    await setFocus(FOCUSED); // a focus but no repo-wide overview
    button('Team')!.click();
    await fixture.whenStable();

    expect(text()).toContain('Analyze the history to map the team.');
    button('Analyze recent history')!.click();
    expect(analyzed).toBe(1);
  });

  it('exposes a temporal-weight slider that updates its readout', async () => {
    await setState(TEAM);
    button('Team')!.click();
    await fixture.whenStable();

    // Defaults to a balanced blend, shown as a percentage.
    expect(text()).toContain('50%');

    drag('Temporal weighting', 100);
    await fixture.whenStable();
    expect(text()).toContain('100%');
  });

  it('keeps ties visible even when the slider fades them out', async () => {
    await setState(TEAM);
    button('Team')!.click();
    await fixture.whenStable();
    // The Ada–Bo tie is drawn at the default blend…
    expect(fixture.nativeElement.querySelector('svg line')).not.toBeNull();

    // …and dates from decades ago, so fully weighted toward recent it fades to
    // next to nothing — but it is de-emphasised, not removed.
    drag('Temporal weighting', 100);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('svg line')).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('svg circle').length).toBe(2);
  });

  describe('Age tab (code survival)', () => {
    async function setSurvival(survival: SurvivalState): Promise<void> {
      fixture.componentRef.setInput('survivalAvailable', true);
      fixture.componentRef.setInput('survival', survival);
      await fixture.whenStable();
    }

    it('offers a survival analysis from the cold start and emits it (local repos)', async () => {
      fixture.componentRef.setInput('survivalAvailable', true);
      await fixture.whenStable();
      expect(text()).toContain('code survival');
      button('Analyze code age & survival')!.click();
      expect(survivalRuns).toBe(1);
    });

    it('hides the Age option for non-local repositories', async () => {
      // Cold start, hosted repo: no survival entry…
      expect(button('Analyze code age & survival')).toBeUndefined();
      // …and once coupling is analysed, the tab bar shows no Age tab.
      fixture.componentRef.setInput('state', OVERVIEW);
      await fixture.whenStable();
      expect(button('Age')).toBeUndefined();
      expect(button('Hotspots')).toBeDefined();
    });

    it('charts the cohort stack, authorship and Kaplan–Meier curve when ready', async () => {
      await setSurvival(SURVIVAL);
      button('Age')!.click();
      await fixture.whenStable();

      expect(text()).toContain('Survival curve');
      expect(text()).toContain('Kaplan–Meier');
      expect(text()).toContain('Code half-life');
      expect(text()).toContain('surviving code by author');
      // The fixture's history is < 10 years, so 10-year survival is not extrapolated.
      expect(text()).toContain('unobserved');
      // Birth-year cohorts and authors of the live code show up in the legends.
      expect(text()).toContain('2020');
      expect(text()).toContain('Ada');
      // The three charts each render at least one SVG.
      expect(fixture.nativeElement.querySelectorAll('svg').length).toBeGreaterThanOrEqual(3);
    });

    it('emits a cohort-granularity change from the slider and reflects the bound bucket', async () => {
      await setSurvival(SURVIVAL);
      button('Age')!.click();
      await fixture.whenStable();

      const slider = fixture.nativeElement.querySelector(
        'input[aria-label^="Cohort granularity"]',
      ) as HTMLInputElement;
      expect(slider).toBeTruthy();
      // Default granularity is 'year' → the rightmost stop.
      expect(slider.value).toBe('2');
      expect(text()).toContain('Surviving lines by year added');

      // Dragging to the middle stop emits 'month'.
      slider.value = '1';
      slider.dispatchEvent(new Event('input'));
      expect(bucketChanges).toEqual(['month']);

      // The title and slider position follow the bound granularity input.
      fixture.componentRef.setInput('cohortBucket', 'week');
      await fixture.whenStable();
      expect(text()).toContain('Surviving lines by week added');
      expect(slider.value).toBe('0');
    });

    it('redraws the cohort chart when the report is re-bucketed', async () => {
      await setSurvival(SURVIVAL); // year-bucketed cohorts
      button('Age')!.click();
      await fixture.whenStable();
      // Year legend shows bare years, no month suffix.
      expect(text()).toContain('2024');
      expect(text()).not.toContain('2024-01');

      // The slider emits 'month'; the store responds by pushing a re-bucketed
      // report plus the new bound bucket — exactly what viewer-page wires up.
      const slider = fixture.nativeElement.querySelector(
        'input[aria-label^="Cohort granularity"]',
      ) as HTMLInputElement;
      slider.value = '1';
      slider.dispatchEvent(new Event('input'));
      expect(bucketChanges).toEqual(['month']);

      fixture.componentRef.setInput('cohortBucket', 'month');
      fixture.componentRef.setInput('survival', {
        ...SURVIVAL,
        report: summarizeSurvival(LIFETIMES, resolveAuthors([]), {
          now: SURVIVAL_NOW,
          bucket: 'month',
        }),
      });
      await fixture.whenStable();
      // The chart and legend now reflect monthly cohorts.
      expect(text()).toContain('Surviving lines by month added');
      expect(text()).toContain('2024-01');
    });

    it('shows progress while the history is still being walked', async () => {
      await setSurvival({
        status: 'computing',
        scanned: 40,
        total: 100,
        read: 120,
        report: summarizeSurvival([], resolveAuthors([]), { now: SURVIVAL_NOW }),
      });
      button('Age')!.click();
      await fixture.whenStable();
      expect(text()).toContain('Walking the full history');
      expect(covers()).toContain('40/100 commits…');
    });

    it('accounts for the commits that reached the mainline in a merge', async () => {
      await setSurvival({ ...SURVIVAL, read: 319, total: 291, scanned: 291 });
      button('Age')!.click();
      await fixture.whenStable();

      expect(covers()).toContain('whole history · 319 commits · 291 on the mainline');
      expect(why('291 on the mainline')).toContain('The other 28 commits were made on branches');
      expect(text()).toContain('alive across the whole history of 319 commits');
    });

    it('describes its own walk, not the overview next to it', async () => {
      await setState(CAPPED);
      await setSurvival(SURVIVAL);
      expect(covers()).toContain('last 75 commits');

      button('Age')!.click();
      await fixture.whenStable();
      expect(covers()).toContain('whole history · 12 commits');
      expect(covers()).not.toContain('75');
      expect(button('Load all')).toBeUndefined();
    });
  });

  describe('Bus factor', () => {
    it('lists contributors and simulates a departure', async () => {
      await setState(KNOWLEDGE);
      button('Bus factor')!.click();
      await fixture.whenStable();

      // Contributors from the knowledge model, and the already-orphaned baseline
      // (legacy.ts has only an inactive author).
      expect(text()).toContain('Ada');
      expect(text()).toContain('Linus');
      expect(text()).toContain('1/2 owned files are already orphaned');

      // fresh.ts rests on Ada + Linus together; remove both and it is orphaned.
      clickContaining('Ada');
      clickContaining('Linus');
      await fixture.whenStable();
      expect(text()).toContain('1 more file would be orphaned');
      expect(text()).toContain('fresh.ts');

      // The tab offers CSV/JSON export.
      expect(button('CSV')).toBeDefined();
      expect(button('JSON')).toBeDefined();
    });
  });

  describe('Git Wrapped', () => {
    const PUNCH = analysed([
      { at: '2024-01-03T14:20:00Z', files: ['src/a.ts'] },
      { at: '2024-01-03T14:00:00Z', files: ['src/a.ts'] },
      { at: '2024-01-01T09:00:00Z', files: ['src/a.ts'] },
    ]);

    it('keeps the punch card (with its grid and toggles) under the Wrapped tab', async () => {
      await setState(PUNCH);
      button('Git Wrapped')!.click();
      await fixture.whenStable();
      expect(text()).toContain('3 commits');
      expect(text()).toContain('Wed 14:00'); // busiest slot
      expect(text()).toContain('weekends');
      expect(text()).toContain('Mon');
      expect(text()).toContain('Sun');

      // Toggle to the year × month view.
      button('Year × month')!.click();
      await fixture.whenStable();
      expect(text()).toContain('2024');

      // …and the month × weekday (seasonal) view.
      button('Month × weekday')!.click();
      await fixture.whenStable();
      expect(text()).toContain('Jan');
      expect(text()).toContain('Dec');
    });

    it('shows year-in-review cards with a PNG export', async () => {
      await setState(PUNCH);
      button('Git Wrapped')!.click();
      await fixture.whenStable();
      expect(text()).toContain('Git Wrapped');
      expect(text()).toContain('Busiest day');
      expect(text()).toContain('2024-01-03'); // the busiest day's date
      expect(button('PNG')).toBeDefined(); // each card exports a poster
    });

    it('disables the card posters while commits are still streaming in', async () => {
      await setState({ ...PUNCH, status: 'computing' });
      button('Git Wrapped')!.click();
      await fixture.whenStable();
      // The in-progress cards render, but sharing a partial poster waits.
      expect(text()).toContain('read so far');
      expect(button('PNG')!.disabled).toBe(true);

      await setState(PUNCH);
      expect(button('PNG')!.disabled).toBe(false);
    });

    it('features the top code eliminator (most lines deleted) instead of top contributor', async () => {
      await setState(
        analysed([
          { by: 'Ada', files: ['a.ts'], deletions: 200 },
          { by: 'Linus', files: ['b.ts'], deletions: 50 },
        ]),
      );
      button('Git Wrapped')!.click();
      await fixture.whenStable();

      expect(text()).toContain('Top code eliminator');
      expect(text()).toContain('Ada'); // deleted the most (200 > 50)
      expect(text()).toContain('200 lines deleted');
      expect(text()).not.toContain('Top contributor');
    });

    it('picks the oldest cohort that still has live lines', async () => {
      await setState(PUNCH);
      // SURVIVAL's 2019 cohort is fully dead by the tip; 2020 is still alive.
      fixture.componentRef.setInput('survival', SURVIVAL);
      await fixture.whenStable();
      button('Git Wrapped')!.click();
      await fixture.whenStable();
      expect(text()).toContain('Oldest code alive');
      expect(text()).toContain('2020'); // the oldest cohort with live lines…
      expect(text()).not.toContain('2019'); // …not the fully-dead 2019 cohort
    });

    it.each(['reading', 'computing', 'error'] as const)(
      'does not call code the oldest while the Age walk is in status "%s"',
      async (status) => {
        await setState(PUNCH);
        fixture.componentRef.setInput('survival', { ...SURVIVAL, status });
        await fixture.whenStable();
        button('Git Wrapped')!.click();
        await fixture.whenStable();
        expect(text()).toContain('Busiest day');
        expect(text()).not.toContain('Oldest code alive');
      },
    );
  });

  describe('Surprising couplings', () => {
    const DISTANT = analysed(times(2, { files: ['src/auth.ts', 'test/e2e.ts'] }));

    it('flags strong couplings across distant folders', async () => {
      await setState(DISTANT);
      button('Coupling')!.click();
      await fixture.whenStable();
      expect(text()).toContain('Surprising couplings');
      expect(text()).toContain('e2e.ts');
    });
  });

  describe('Forecast', () => {
    const RISING = analysed([
      ...times(3, { files: ['src/rising.ts'] }),
      { files: ['src/rising.ts'], at: iso(100) },
    ]);

    it('lists accelerating files under the Hotspots tab', async () => {
      await setState(RISING); // hotspots is the default tab
      expect(text()).toContain('Forecast — heating up');
      expect(text()).toContain('rising.ts 1 → 3 +2');
    });
  });

  describe('what the figures cover', () => {
    const TABS = ['Hotspots', 'Coupling', 'Team', 'Knowledge', 'Bus factor', 'Git Wrapped'];

    it('is the same statement in every tab, with the commits that do not count explained', async () => {
      await setState(CAPPED);
      for (const tab of TABS) {
        await openTab(tab);
        expect(covers()).toBe('last 75 commits · 72 in file metrics · 4 merges skipped');
      }
      expect(why('72 in file metrics')).toContain('2 change more than 25 files at once');
      expect(why('72 in file metrics')).toContain('1 changes no file that is analysed');
    });

    it('is what the punch card and the Wrapped cards count, too', async () => {
      await setState(CAPPED);
      await openTab('Git Wrapped');
      expect(text()).toContain('75 commits · busiest');
      expect(text()).toContain('Commits 75 the most recent ones');
    });

    it('lists the same people in every tab, also those whose files do not count', async () => {
      await setState(
        analysed([
          { by: 'Timon', files: ['src/a.ts'] },
          { by: 'timon', files: ['src/a.ts'] },
          { by: 'Steven', files: SWEEP },
        ]),
      );
      for (const tab of ['Team', 'Knowledge', 'Bus factor']) {
        await openTab(tab);
        expect(text(), tab).toContain('Timon');
        expect(text(), tab).toContain('Steven');
        expect(text(), tab).not.toContain('timon');
      }
    });

    it('counts bots as changes but not as people, and says so', async () => {
      await setState(
        analysed([
          { by: 'Ada', files: ['src/a.ts'] },
          { by: 'renovate[bot]', files: ['src/a.ts'] },
        ]),
      );
      expect(text()).toContain('a.ts 2×');
      await openTab('Team');
      expect(text()).toMatch(/\b1 developer\b/);
      expect(text()).toContain('1 bot commit not shown');
    });

    it('follows the coupling of a single file to the history of that file', async () => {
      await setState(CAPPED);
      await setFocus(FOCUSED); // opens the Coupling tab
      expect(covers()).toBe('whole history · 3 commits');
      expect(text()).toContain('across all 3 commits that touched it');

      await openTab('Hotspots');
      expect(covers()).toContain('last 75 commits');
    });

    it('offers the rest of a history that was cut off at the limit', async () => {
      await setState(CAPPED);
      button('Load all')!.click();
      expect(loadedAll).toBe(1);

      await setState({ ...CAPPED, status: 'computing' });
      expect(button('Load all')).toBeUndefined();
      await setState({ ...CAPPED, incomplete: 'limit reached' }); // "Load all" got nowhere
      expect(button('Load all')).toBeDefined();
      await setState(OVERVIEW); // read to the end within the limit
      expect(button('Load all')).toBeUndefined();
    });
  });

  describe('Exports', () => {
    /** Clicks an export button and reads the file it hands to the browser. */
    async function download(format: 'CSV' | 'JSON'): Promise<{ name: string; content: string }> {
      const files: { name: string; blob: Blob }[] = [];
      let blob: Blob | undefined;
      vi.stubGlobal(
        'URL',
        Object.assign(class extends URL {}, {
          createObjectURL: (source: Blob) => ((blob = source), 'blob:test'),
          revokeObjectURL: () => {},
        }),
      );
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
        this: HTMLAnchorElement,
      ) {
        files.push({ name: this.download, blob: blob! });
      });
      try {
        button(format)!.click();
        await new Promise((resolve) => setTimeout(resolve)); // the URL is revoked a tick later
      } finally {
        click.mockRestore();
        vi.unstubAllGlobals();
      }
      expect(files).toHaveLength(1);
      return { name: files[0].name, content: await files[0].blob.text() };
    }

    beforeEach(() => fixture.componentRef.setInput('repoName', 'MemoizR'));

    it('name the tab and what it covers, in the file name and in the JSON', async () => {
      await setState(CAPPED);
      const table = await download('CSV');
      expect(table.name).toBe('memoizr-hotspots-last-75-commits.csv');
      expect(table.content.split('\r\n')[1]).toMatch(/^src\/auth\.ts,/);

      await openTab('Bus factor');
      const { name, content } = await download('JSON');
      expect(name).toBe('memoizr-busfactor-last-75-commits.json');
      const { scope, contributors } = JSON.parse(content);
      expect(scope).toMatchObject({
        limit: 75,
        complete: false,
        commits: 75,
        counted: 72,
        sweeps: 2,
        withoutFiles: 1,
        mergesSkipped: 4,
      });
      expect(contributors).toMatchObject([{ name: 'Ada', commits: 75 }]);
    });

    it('name the file whose coupling is shown', async () => {
      await setState(CAPPED);
      await setFocus(FOCUSED);
      const { name, content } = await download('JSON');
      expect(name).toBe('memoizr-coupling-src-auth-ts-whole-history.json');
      const { scope, related } = JSON.parse(content);
      expect(scope).toMatchObject({ focus: 'src/auth.ts', commits: 3, complete: true });
      expect(related).toHaveLength(2);
    });

    it('tell the module coupling from that of files', async () => {
      await setState(MODULES);
      await openTab('Coupling');
      expect((await download('CSV')).name).toBe('memoizr-coupling-whole-history.csv');
      await openTab('Modules');
      expect((await download('CSV')).name).toBe('memoizr-coupling-modules-whole-history.csv');
    });

    it('state both commit counts of the code survival walk', async () => {
      fixture.componentRef.setInput('survivalAvailable', true);
      fixture.componentRef.setInput('survival', { ...SURVIVAL, read: 319, total: 291 });
      await fixture.whenStable();
      await openTab('Age');
      const { name, content } = await download('JSON');
      expect(name).toBe('memoizr-code-survival-whole-history.json');
      expect(JSON.parse(content).scope).toEqual({
        commits: 319,
        mainlineCommits: 291,
        complete: true,
      });
    });
  });
});
