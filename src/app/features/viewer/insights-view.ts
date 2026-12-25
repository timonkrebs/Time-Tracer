import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
} from '@angular/core';

import { CoChangeState, SurvivalState } from '../../core/store/repo-store';
import { CSV_MIME, JSON_MIME, fileSlug, round, toCsv, toJson } from '../../core/util/data-export';
import { downloadBlob, downloadText } from '../../core/util/download';
import { composeStackedSvg, svgToPngBlob } from '../../core/util/image-export';
import { busiestDay, longestStreak } from '../../core/util/wrapped';
import { Contributor, busFactorBoard, simulateDeparture } from '../../core/util/bus-factor';
import {
  CoChangeCluster,
  CoChangePair,
  SurprisingPair,
  autoModuleDepth,
  clusterCoChange,
  computeModuleCoChange,
  modulePairDrivers,
  relatedFiles,
  surprisingCouplings,
} from '../../core/util/co-change';
import { ForceEdge, Point, forceLayout } from '../../core/util/force-layout';
import { ScopePart, describeScope, scopeName, scopeSlug } from '../../core/util/history-label';
import {
  PunchCard,
  monthWeekday,
  punchCard,
  punchInsights,
  yearMonth,
} from '../../core/util/punch-card';
import { HEAT_THRESHOLDS, Hotspot } from '../../core/util/hotspots';
import { AuthorPresence, KnowledgeRisk, RISK_THRESHOLDS } from '../../core/util/knowledge';
import { disambiguateLabels } from '../../core/util/path-label';
import { plural, pluralNoun } from '../../core/util/plural';
import { relativeTime } from '../../core/util/relative-time';
import {
  CODE_HALF_LIFE_BENCHMARK,
  CohortBucket,
  DAYS_PER_YEAR,
  SurvivalReport,
  foldTail,
  survivalAt,
} from '../../core/util/survival';
import {
  Collaboration,
  Collaborator,
  Developer,
  EMPTY_TEAM_GRAPH,
  TeamGraph,
  blendStrength,
  collaboratorsOf,
} from '../../core/util/team-graph';
import { TreemapTile, squarify } from '../../core/util/treemap';
import { SERIES_COLORS } from './series-colors';

/** The Insights tabs; also the `?insights=` deep-link values. */
export type InsightsTab =
  | 'hotspots'
  | 'coupling'
  | 'team'
  | 'knowledge'
  | 'busfactor'
  | 'wrapped'
  | 'age';

export const INSIGHTS_TABS: readonly InsightsTab[] = [
  'hotspots',
  'coupling',
  'team',
  'knowledge',
  'busfactor',
  'wrapped',
  'age',
];

const MAX_PAIRS = 60;
const MAX_RELATED = 100;
const MAX_HOTSPOTS = 45;
/** Rising files listed in the tech-debt forecast. */
const MAX_FORECAST = 12;
const MAX_RISK = 45;
/** Contributors listed in the Knowledge "holders" breakdown. */
const MAX_HOLDERS = 10;
/** Contributors listed in the bus-factor leaderboard before "+N more". */
const MAX_CONTRIBUTORS = 40;
/** Authors told apart in the "% of surviving code" bar; the rest are "Others". */
const MAX_CODE_AUTHORS = 8;
/** Risk-quadrant hover tooltip box, in treemap viewBox units. */
const QUAD_TIP_W = 640;
const QUAD_TIP_H = 150;
const MAX_CLUSTERS = 10;
/** Cluster-size range bounds: the floor can dip to 2 (a bare pair) on demand. */
const CLUSTER_SIZE_FLOOR = 2;
const CLUSTER_SIZE_CEIL = 50;
/** Default visible band: 3 up to 20 files; bigger ones become hairballs. */
const DEFAULT_MIN_CLUSTER_FILES = 3;
const DEFAULT_MAX_CLUSTER_FILES = 20;
const MODULE_MIN_SUPPORT = 2;
/** File pairs shown as the "via …" explanation under a module pair. */
const MODULE_DRIVERS_SHOWN = 2;
/** Module clusters are the architecture story, so keep a generous size band. */
const MODULE_CLUSTER_MIN_FILES = 3;
const MODULE_CLUSTER_MAX_FILES = 12;
/** Treemap coordinate space (16:9, scaled uniformly to fill its box). */
const TREEMAP_W = 1600;
const TREEMAP_H = 900;
/** Per-cluster graph coordinate space. */
const CLUSTER_W = 240;
const CLUSTER_H = 220;
/**
 * Rotate the ring of nodes ~20° off the cardinal axes. Labels are centered
 * above each node, so they collide most when nodes share a baseline (e.g. two
 * level on a horizontal axis); the tilt staggers their heights while the text
 * itself stays horizontal and readable.
 */
const CLUSTER_ROTATION = (20 * Math.PI) / 180;
/** Cold → hot fills at the five heat/risk thresholds; `styles.css` has the values per theme. */
const HEAT_FILLS = [0, 1, 2, 3, 4].map((level) => `var(--heat-${level})`);

/** Most active developers drawn in the team graph (the rest stay in the data). */
const MAX_DEVELOPERS = 40;
/** Strongest collaboration ties drawn, to keep the graph from hairballing. */
const MAX_TEAM_EDGES = 140;
/** Collaborators listed for the selected developer. */
const MAX_COLLABORATORS = 60;
/** "Most connected" developers shown when nothing is selected. */
const MAX_CONNECTORS = 8;
/** Team-graph coordinate space (16:9, scaled to fill its box). */
const TEAM_W = 1600;
const TEAM_H = 900;
/** Padding (viewBox units) kept around the fitted graph for discs + labels. */
const TEAM_MARGIN = 150;
/** Fill for a developer who shares no files with anyone (a silo). */
const SILO_FILL = 'var(--color-zinc-600)';
/** Default blend toward the temporal (recent-collaboration) tie strength. */
const DEFAULT_TEMPORAL_WEIGHT = 0.5;
/** Edge pull (< 1) for the team layout — loosens tight clusters so labels stay legible. */
const TEAM_ATTRACTION = 0.3;

/**
 * Cold → hot fill for `value`, interpolated *continuously* between the
 * {@link HEAT_FILLS} stops anchored at `thresholds` (the same absolute scale the
 * file-tree heat badges use, so a colour means the same thing across the app).
 * Unlike a hard five-bucket mapping, a low-but-nonzero value reads as a faint
 * warm tint rather than the same flat grey as zero — which is what lets the
 * treemap actually show variation when most scores sit below the first bucket.
 */
function heatColor(value: number, thresholds: readonly number[]): string {
  if (value <= thresholds[0]) return HEAT_FILLS[0];
  for (let i = 1; i < thresholds.length; i++) {
    if (value < thresholds[i]) {
      const span = thresholds[i] - thresholds[i - 1] || 1;
      const share = ((value - thresholds[i - 1]) / span) * 100;
      return `color-mix(in srgb, ${HEAT_FILLS[i - 1]}, ${HEAT_FILLS[i]} ${share.toFixed(1)}%)`;
    }
  }
  return HEAT_FILLS[HEAT_FILLS.length - 1];
}

/** Human-readable byte size for the size-filter readout. */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Median of a numeric list (0 for empty). */
function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Weekday names by index (0 = Sunday). */
const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Month names by index (0 = January). */
const MONTH_LABELS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** One row of the punch-card view model (a weekday in hour mode, a year in year mode). */
interface PunchRow {
  readonly label: string;
  readonly cells: readonly number[];
  readonly total: number;
}
/** The punch card rendered as a labelled grid with row + column marginals. */
interface PunchView {
  readonly rows: readonly PunchRow[];
  /** Sparse axis labels for the columns ('' hides one). */
  readonly colAxis: readonly string[];
  /** Full column labels, used in the cell tooltips. */
  readonly colFull: readonly string[];
  readonly colTotals: readonly number[];
  readonly max: number;
  readonly maxRowTotal: number;
  readonly maxColTotal: number;
}

/** One "Git Wrapped" year-in-review card. */
interface WrappedCard {
  readonly key: string;
  readonly title: string;
  /** The headline value (a name, count, date, …). */
  readonly value: string;
  readonly caption: string;
  /** The part of the history it is about, for the exported poster. */
  readonly scope: string;
  /** Accent colour (hex) for the title and card tint. */
  readonly accent: string;
  /** CSS background for the in-app card. */
  readonly bg: string;
}

/** Longest part of a path that goes into the name of an exported file. */
const MAX_FILE_NAME_PATH = 100;

const POSTER_FONT = 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';

function escapeXml(value: string): string {
  return value.replace(
    /[<>&"']/g,
    (char) =>
      ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char] ?? char,
  );
}

/** A share as a percentage. Next to nothing reads `<1%`, all but everything `>99%`. */
function percent(share: number): string {
  const rounded = Math.round(share * 100);
  if (rounded === 0 && share > 0) return '<1%';
  if (rounded === 100 && share < 1 - 1e-9) return '>99%'; // sums of shares are not exact
  return `${rounded}%`;
}

function ellipsize(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Builds a 1080×1080 shareable poster SVG for one Git Wrapped card. */
function wrappedPoster(card: WrappedCard, repo: string): string {
  const size = 1080;
  const id = `g-${card.key}`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" ` +
    `viewBox="0 0 ${size} ${size}" font-family="${POSTER_FONT}">` +
    `<defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="${card.accent}" stop-opacity="0.35"/>` +
    `<stop offset="0.7" stop-color="#09090b"/></linearGradient></defs>` +
    `<rect width="${size}" height="${size}" fill="#09090b"/>` +
    `<rect width="${size}" height="${size}" fill="url(#${id})"/>` +
    `<text x="96" y="250" font-size="34" font-weight="600" letter-spacing="3" fill="${card.accent}">` +
    `${escapeXml(card.title.toUpperCase())}</text>` +
    `<rect x="96" y="284" width="84" height="10" rx="5" fill="${card.accent}"/>` +
    `<text x="92" y="470" font-size="104" font-weight="700" fill="#fafafa">` +
    `${escapeXml(ellipsize(card.value, 22))}</text>` +
    `<text x="96" y="556" font-size="40" fill="#a1a1aa">${escapeXml(ellipsize(card.caption, 40))}</text>` +
    `<text x="96" y="${size - 84}" font-size="30" font-weight="600" fill="#e4e4e7">` +
    `${escapeXml(ellipsize(repo, 36))}</text>` +
    `<text x="96" y="${size - 40}" font-size="26" fill="#71717a">` +
    `Time Tracer · Git Wrapped · ${escapeXml(card.scope)}</text>` +
    `</svg>`
  );
}

/** Flattens a survival report into a JSON-friendly export payload. */
function survivalJson(report: SurvivalReport, bucket: CohortBucket) {
  return {
    aliveLines: report.aliveLines,
    trackedLines: report.trackedLines,
    halfLifeDays: report.curve.halfLifeDays,
    curve: report.curve.points.map((point) => ({
      ageDays: round(point.ageDays, 1),
      survival: round(point.survival, 4),
      atRisk: point.atRisk,
    })),
    cohorts: {
      bucket,
      bands: report.cohorts.bands,
      sampleTimes: report.cohorts.times.map((time) => new Date(time).toISOString()),
      counts: Object.fromEntries(report.cohorts.counts),
    },
    authors: report.authors.map((author) => ({
      author: author.name,
      lines: author.lines,
      share: round(author.share, 4),
    })),
  };
}

/** Coordinate spaces for the Age tab's SVG charts (scaled uniformly to fill). */
const SURVIVAL_VB = { w: 340, h: 180, l: 38, r: 12, t: 12, b: 26 };
const COHORT_VB = { w: 340, h: 150, l: 38, r: 12, t: 12, b: 10 };
/** Cohort granularities in slider order (narrow → wide). */
const COHORT_BUCKETS: readonly CohortBucket[] = ['week', 'month', 'year'];
/** Categorical fills for the authorship breakdown, cycled. */
const AUTHOR_FILLS = [
  'var(--chart-indigo)',
  'var(--chart-emerald)',
  'var(--chart-amber)',
  'var(--chart-red)',
  'var(--chart-cyan)',
  'var(--chart-purple)',
  'var(--chart-pink)',
  'var(--chart-lime)',
  'var(--chart-orange)',
  'var(--chart-slate)',
];

interface GraphNode {
  readonly path: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
}
interface GraphEdge {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  /** Edge midpoint — where the weight label sits. */
  readonly mx: number;
  readonly my: number;
  /** Stroke width and opacity, both scaled from the coupling degree. */
  readonly width: number;
  readonly opacity: number;
  /** Co-change count (raw) and Jaccard degree (the labelled coupling strength). */
  readonly support: number;
  readonly degree: number;
}
interface ClusterGraph {
  readonly files: number;
  readonly nodes: readonly GraphNode[];
  readonly edges: readonly GraphEdge[];
}

/** One developer placed in the team graph. */
interface TeamNode {
  /** Stable identity — the selection/edge key. */
  readonly id: string;
  /** Display name (also the node's tooltip). */
  readonly name: string;
  /** Short display label (the full name is in the node's tooltip). */
  readonly label: string;
  readonly x: number;
  readonly y: number;
  /** Disc radius, scaled by commit count. */
  readonly r: number;
  /** Label anchor point and text alignment, fanned radially off the disc. */
  readonly lx: number;
  readonly ly: number;
  readonly anchor: 'start' | 'middle' | 'end';
  readonly fill: string;
  readonly commits: number;
  readonly files: number;
  readonly collaborators: number;
}
interface TeamEdge {
  readonly a: string;
  readonly b: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly width: number;
  readonly strength: number;
}
interface TeamLayout {
  readonly nodes: readonly TeamNode[];
  readonly edges: readonly TeamEdge[];
}

/** One file plotted in the knowledge-risk quadrant. */
interface QuadrantPoint {
  readonly file: KnowledgeRisk;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill: string;
}
/** The knowledge-risk scatter: bubbles plus the median crosshair and plot box. */
interface Quadrant {
  readonly points: readonly QuadrantPoint[];
  readonly midX: number;
  readonly midY: number;
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

/**
 * Repository Insights — a metrics view over recent history, from one capped (or
 * full, on demand) commit walk.
 *
 * **Hotspots**: files ranked by recency-weighted churn, as a treemap + list.
 * **Coupling**: files that change together, as the top clusters (node-link
 * graphs) + the pair list, and filterable to one file's full-history coupling.
 * **Team**: a developer social graph — who works with whom, inferred from
 * shared file authorship, surfacing collaborators, connectors and silos.
 * **Knowledge**: files at risk of knowledge loss — authored knowledge whose
 * contributors have gone quiet — as a risk treemap + ranked list.
 */
@Component({
  selector: 'app-insights-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'flex h-full min-h-0 flex-col bg-zinc-950' },
  // A two-thumb range slider: two native range inputs overlaid on one track.
  // Only the thumbs take pointer events, so both handles stay grabbable.
  styles: `
    .dual-range input[type='range'] {
      -webkit-appearance: none;
      appearance: none;
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      margin: 0;
      background: transparent;
      pointer-events: none;
    }
    .dual-range input[type='range']:focus-visible {
      outline: none;
    }
    .dual-range input[type='range']::-webkit-slider-thumb {
      -webkit-appearance: none;
      pointer-events: auto;
      height: 0.75rem;
      width: 0.75rem;
      border-radius: 9999px;
      background: var(--chart-indigo);
      border: 2px solid var(--color-zinc-900);
      cursor: pointer;
    }
    .dual-range input[type='range']::-moz-range-thumb {
      pointer-events: auto;
      height: 0.75rem;
      width: 0.75rem;
      border-radius: 9999px;
      background: var(--chart-indigo);
      border: 2px solid var(--color-zinc-900);
      cursor: pointer;
    }
    .dual-range input[type='range']:focus-visible::-webkit-slider-thumb {
      outline: 2px solid var(--color-indigo-300);
      outline-offset: 1px;
    }
    .dual-range input[type='range']:focus-visible::-moz-range-thumb {
      outline: 2px solid var(--color-indigo-300);
      outline-offset: 1px;
    }
  `,
  template: `
    <header class="flex h-10 shrink-0 items-center gap-2 border-b border-zinc-800 bg-zinc-900 px-4">
      <svg
        class="size-4 text-indigo-300"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M3 3v18h18" />
        <path d="m7 14 4-4 3 3 5-5" />
      </svg>
      <h2 class="text-sm font-semibold tracking-tight text-zinc-100">Insights</h2>
      <span class="flex-1"></span>
      @if (exportFormats().length) {
        <span class="text-[11px] text-zinc-600">Export</span>
        @for (format of exportFormats(); track format) {
          <button
            type="button"
            class="rounded border border-zinc-700 px-2 py-0.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-zinc-700 disabled:hover:text-zinc-300"
            [disabled]="!exportsReady()"
            (click)="exportCurrent(format)"
            [title]="exportsReady() ? exportHint(format) : 'Available once the analysis completes'"
          >
            {{ format.toUpperCase() }}
          </button>
        }
      }
      @if (state() || focus() || survival()) {
        <button
          type="button"
          class="rounded border border-zinc-700 px-2 py-0.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
          (click)="clear.emit()"
        >
          Reset
        </button>
      }
    </header>

    <div class="slim-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
      @if (state() || focus() || survival()) {
        <!-- Tabs are always available once anything has been analysed. -->
        <div class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          <div
            class="flex flex-wrap items-center gap-x-3 gap-y-1"
            role="tablist"
            aria-label="Insights tabs"
          >
            @for (t of visibleTabs(); track t.key) {
              <button
                type="button"
                role="tab"
                class="whitespace-nowrap border-b-2 pb-1 font-medium transition"
                [class]="
                  tab() === t.key
                    ? 'border-indigo-400 text-zinc-100'
                    : 'border-transparent text-zinc-500 hover:text-zinc-300'
                "
                [attr.aria-selected]="tab() === t.key"
                (click)="tab.set(t.key)"
              >
                {{ t.label }}
              </button>
            }
          </div>
          <!-- Goes to a line of its own where the panel is too narrow for both. -->
          <div class="ml-auto flex items-center gap-3">
            <span class="text-right text-zinc-600" role="group" aria-label="Commits analysed">
              @for (part of scopeParts(); track $index) {
                @if (!$first) {
                  ·
                }
                @if (part.title; as title) {
                  <span
                    class="whitespace-nowrap underline decoration-dotted underline-offset-2"
                    [title]="title"
                    >{{ part.text }}</span
                  >
                } @else {
                  <span class="whitespace-nowrap">{{ part.text }}</span>
                }
              }
            </span>
            @if (canLoadAll()) {
              <button
                type="button"
                class="shrink-0 text-zinc-400 underline-offset-2 transition hover:text-zinc-200 hover:underline"
                title="Analyze the whole history instead"
                (click)="loadAll.emit()"
              >
                Load all
              </button>
            }
          </div>
        </div>

        @if (shown()?.incomplete; as note) {
          <div
            class="mb-3 rounded-lg border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs leading-5 text-amber-300"
            role="status"
          >
            Stopped early — showing partial insights from the commits loaded so far. {{ note }}
            <button
              type="button"
              class="font-medium underline underline-offset-2 transition hover:text-amber-100"
              (click)="tryAgain()"
            >
              Try again
            </button>
          </div>
        }
        @if (analysisRunning()) {
          <div
            class="mb-3 rounded-lg border border-indigo-400/40 bg-indigo-500/10 px-3 py-2 text-xs leading-5 text-indigo-300"
            role="status"
          >
            Analysis in progress — the figures below are partial and update as commits stream in.
          </div>
        }

        @if (tab() === 'hotspots') {
          @if (state(); as s) {
            @if (s.status === 'error') {
              <p class="text-sm text-rose-400">{{ s.message }}</p>
            } @else if (s.message) {
              <p class="text-sm text-zinc-500">{{ s.message }}</p>
            } @else {
              <div class="mb-2 flex items-center gap-3 text-xs text-zinc-500">
                <span>Hottest files by recent churn — click a file to open it.</span>
                @if (canFilterBySize()) {
                  <span class="flex-1"></span>
                  <span class="text-zinc-600">max size</span>
                  <span
                    class="dual-range relative h-3 w-28"
                    role="group"
                    aria-label="Maximum file size"
                  >
                    <span
                      class="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded bg-zinc-700"
                    ></span>
                    <span
                      class="pointer-events-none absolute top-1/2 left-0 h-1 -translate-y-1/2 rounded bg-indigo-400"
                      [style.right.%]="100 - maxFileSizePct()"
                    ></span>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      [value]="maxFileSizePct()"
                      (input)="onMaxFileSize($event)"
                      aria-label="Maximum file size"
                    />
                  </span>
                  <span class="w-16 text-right tabular-nums text-zinc-400">{{ sizeLabel() }}</span>
                }
              </div>
              @if (tiles().length) {
                <svg
                  class="aspect-[16/9] w-full rounded border border-zinc-800"
                  [attr.viewBox]="'0 0 ' + treemapW + ' ' + treemapH"
                  preserveAspectRatio="xMidYMid meet"
                >
                  @for (tile of tiles(); track tile.value.path) {
                    <g class="cursor-pointer" (click)="openFile.emit(tile.value.path)">
                      <title>
                        {{ tile.value.path }} — score {{ score(tile.value) }},
                        {{ plural(tile.value.metric.revisions, 'change') }}
                      </title>
                      <rect
                        [attr.x]="tile.x"
                        [attr.y]="tile.y"
                        [attr.width]="tile.w"
                        [attr.height]="tile.h"
                        [attr.fill]="fill(tile.value)"
                        stroke="var(--color-zinc-900)"
                        stroke-width="2"
                        class="transition-opacity hover:opacity-80"
                      />
                      @if (tile.w > 120 && tile.h > 40) {
                        <text
                          [attr.x]="tile.x + 6"
                          [attr.y]="tile.y + 22"
                          fill="#fafafa"
                          font-size="15"
                          class="pointer-events-none font-mono"
                        >
                          {{ label(tile.value.path) }}
                        </text>
                      }
                    </g>
                  }
                </svg>
                <ul class="mt-3 space-y-0.5">
                  @for (hot of list(); track hot.path) {
                    <li>
                      <button
                        type="button"
                        class="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm transition hover:bg-overlay/[0.03]"
                        [title]="hot.path + ' — score ' + score(hot)"
                        (click)="openFile.emit(hot.path)"
                      >
                        <span
                          class="size-2 shrink-0 rounded-sm"
                          [style.background]="fill(hot)"
                        ></span>
                        <span class="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{{
                          label(hot.path)
                        }}</span>
                        <span class="shrink-0 text-[11px] text-zinc-500 tabular-nums">
                          {{ hot.metric.revisions }}×
                        </span>
                        @if (hot.metric.lastChange; as last) {
                          <span class="shrink-0 text-[11px] text-zinc-600">{{ when(last) }}</span>
                        }
                      </button>
                    </li>
                  }
                </ul>
              } @else if (s.status === 'ready') {
                @if (anyHotspots()) {
                  <p class="text-sm text-zinc-500">No files within the selected size range.</p>
                } @else {
                  <p class="text-sm text-zinc-500">No file activity in the analysed commits.</p>
                }
              } @else {
                <p class="text-sm text-zinc-500">Crunching hotspots…</p>
              }
              @if (forecast().length) {
                <section class="mt-5 border-t border-zinc-800/70 pt-4">
                  <h3 class="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                    🌡️ Forecast — heating up
                  </h3>
                  <p class="mt-0.5 mb-2 text-[11px] leading-4 text-zinc-600">
                    Files whose churn is accelerating (recent vs. earlier in the analysed history) —
                    likely next hotspots. Click to open.
                  </p>
                  <ul class="space-y-1">
                    @for (file of forecast(); track file.path) {
                      <li>
                        <button
                          type="button"
                          class="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm transition hover:bg-overlay/[0.03]"
                          [title]="
                            file.path +
                            ' — ' +
                            file.recent +
                            ' recent vs ' +
                            file.prior +
                            ' earlier changes'
                          "
                          (click)="openFile.emit(file.path)"
                        >
                          <span class="shrink-0 text-amber-400" aria-hidden="true">↑</span>
                          <span class="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{{
                            label(file.path)
                          }}</span>
                          <span class="shrink-0 text-[11px] text-zinc-500 tabular-nums">
                            {{ file.prior }} → {{ file.recent }}
                          </span>
                          <span
                            class="w-8 shrink-0 text-right text-[11px] text-amber-300 tabular-nums"
                          >
                            +{{ file.acceleration }}
                          </span>
                        </button>
                      </li>
                    }
                  </ul>
                </section>
              }
            }
          } @else {
            <p class="mb-3 text-sm text-zinc-500">Analyze the history to see hotspots.</p>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                (click)="analyze.emit()"
              >
                Analyze recent history
              </button>
              <button
                type="button"
                class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="loadAll.emit()"
              >
                Load all commits
              </button>
            </div>
          }
        } @else if (tab() === 'coupling') {
          <!-- Coupling tab -->
          @if (focus(); as f) {
            <div class="mb-3 flex items-center gap-2">
              <span class="min-w-0 flex-1 truncate text-sm text-zinc-200">
                Coupling for
                <span class="font-mono" [title]="focusPath()">{{ label(focusPath()) }}</span>
              </span>
              <button
                type="button"
                class="shrink-0 rounded border border-zinc-700 px-2 py-0.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="openFile.emit(focusPath())"
              >
                Open file
              </button>
              <button
                type="button"
                class="shrink-0 rounded border border-zinc-700 px-2 py-0.5 text-xs text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="clearFocus.emit()"
              >
                Clear filter
              </button>
            </div>
            <p class="mb-3 text-xs text-zinc-500">
              @if (f.status === 'computing') {
                Walking this file's history… {{ plural(f.history.scope.commits, 'commit') }}
              } @else if (f.status === 'error') {
                {{ f.message }}
              } @else if (f.message) {
                {{ f.message }}
              } @else {
                Only files that change with it, across
                {{ f.history.scope.complete ? 'all' : 'the last' }}
                {{ plural(f.history.scope.commits, 'commit') }} that touched it, also under earlier
                names — click one to filter by it.
              }
            </p>
            @if (focusRelated().length) {
              <ul class="space-y-1">
                @for (rel of focusRelated(); track rel.path) {
                  <li
                    class="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-overlay/[0.03]"
                  >
                    <button
                      type="button"
                      class="min-w-0 flex-1 truncate text-left font-mono text-xs text-zinc-200 underline-offset-2 hover:text-indigo-300 hover:underline"
                      [title]="rel.path"
                      (click)="focusFile.emit(rel.path)"
                    >
                      {{ label(rel.path) }}
                    </button>
                    <span
                      class="shrink-0 text-[11px] text-zinc-500 tabular-nums"
                      [title]="
                        'Changed together in ' +
                        plural(rel.support, 'commit') +
                        ' of the ' +
                        f.history.scope.counted +
                        ' that count'
                      "
                    >
                      {{ rel.support }}× · {{ pct(rel.confidence) }}%
                    </span>
                  </li>
                }
              </ul>
            } @else if (f.status === 'ready') {
              <p class="text-sm text-zinc-500">
                {{ label(focusPath()) }} hasn't changed alongside other files in its history.
              </p>
            }
          } @else if (state(); as s) {
            @if (s.status === 'error') {
              <p class="text-sm text-rose-400">{{ s.message }}</p>
            } @else if (s.message) {
              <p class="text-sm text-zinc-500">{{ s.message }}</p>
            } @else if (s.history.scope.counted) {
              <!--
                Gated on commits analysed (not file pairs): module coupling can
                exist even when no file pair clears minSupport, so the toggle
                must stay reachable. Each mode renders its own empty state.
              -->
              <div class="mb-2 flex items-center gap-3 text-xs text-zinc-500">
                <span
                  class="inline-flex overflow-hidden rounded border border-zinc-700"
                  role="group"
                  aria-label="Coupling granularity"
                >
                  <button
                    type="button"
                    class="px-2 py-0.5 transition"
                    [class]="
                      granularity() === 'files'
                        ? 'bg-zinc-700/60 font-medium text-zinc-200'
                        : 'hover:bg-overlay/10'
                    "
                    [attr.aria-pressed]="granularity() === 'files'"
                    (click)="granularity.set('files')"
                  >
                    Files
                  </button>
                  <button
                    type="button"
                    class="border-l border-zinc-700 px-2 py-0.5 transition"
                    [class]="
                      granularity() === 'modules'
                        ? 'bg-zinc-700/60 font-medium text-zinc-200'
                        : 'hover:bg-overlay/10'
                    "
                    [attr.aria-pressed]="granularity() === 'modules'"
                    (click)="granularity.set('modules')"
                  >
                    Modules
                  </button>
                </span>
                @if (granularity() === 'files' && pairs().length) {
                  <span>Most-coupled clusters — click a file to filter by it.</span>
                }
                <span class="flex-1"></span>
                @if (granularity() === 'files' && pairs().length) {
                  <span class="text-zinc-600">files</span>
                  <span class="w-7 text-right tabular-nums text-zinc-400">{{
                    minClusterSize()
                  }}</span>
                  <span
                    class="dual-range relative h-3 w-28"
                    role="group"
                    aria-label="Cluster size range"
                  >
                    <span
                      class="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded bg-zinc-700"
                    ></span>
                    <span
                      class="pointer-events-none absolute top-1/2 h-1 -translate-y-1/2 rounded bg-indigo-400"
                      [style.left.%]="rangePercent().left"
                      [style.right.%]="rangePercent().right"
                    ></span>
                    <input
                      type="range"
                      [min]="floor"
                      [max]="ceil"
                      step="1"
                      [value]="minClusterSize()"
                      (input)="onMinClusterSize($event)"
                      aria-label="Minimum cluster size"
                    />
                    <input
                      type="range"
                      [min]="floor"
                      [max]="ceil"
                      step="1"
                      [value]="maxClusterSize()"
                      (input)="onMaxClusterSize($event)"
                      aria-label="Maximum cluster size"
                    />
                  </span>
                  <span class="w-7 tabular-nums text-zinc-400">{{ maxClusterSize() }}</span>
                }
              </div>
              @if (granularity() === 'modules') {
                <p class="mb-2 text-xs text-zinc-500">
                  Folders that change together, with the file pairs driving each coupling.
                  Cross-boundary coupling is the architectural-decay smell; churn within a folder
                  collapses away, and root-level files (manifests, docs) are ignored.
                </p>
                @if (moduleClusterGraphs().length) {
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    @for (graph of moduleClusterGraphs(); track $index) {
                      <div class="rounded border border-zinc-800 bg-zinc-900/30 p-1">
                        <svg
                          [attr.viewBox]="'0 0 ' + clusterW + ' ' + clusterH"
                          class="w-full overflow-hidden"
                          role="img"
                        >
                          @for (edge of graph.edges; track $index) {
                            <g>
                              <title>
                                change together {{ pct(edge.degree) }}% of the time ({{
                                  edge.support
                                }}
                                commits)
                              </title>
                              <line
                                [attr.x1]="edge.x1"
                                [attr.y1]="edge.y1"
                                [attr.x2]="edge.x2"
                                [attr.y2]="edge.y2"
                                stroke="var(--chart-indigo)"
                                [attr.stroke-opacity]="edge.opacity"
                                [attr.stroke-width]="edge.width"
                              />
                              <text
                                [attr.x]="edge.mx"
                                [attr.y]="edge.my"
                                text-anchor="middle"
                                dominant-baseline="central"
                                font-size="9"
                                fill="var(--color-indigo-200)"
                                stroke="var(--color-zinc-950)"
                                stroke-width="2.5"
                                paint-order="stroke"
                                class="pointer-events-none font-mono tabular-nums"
                              >
                                {{ pct(edge.degree) }}%
                              </text>
                            </g>
                          }
                          @for (node of graph.nodes; track node.path) {
                            <g>
                              <title>{{ node.path }}</title>
                              <circle
                                [attr.cx]="node.x"
                                [attr.cy]="node.y"
                                r="5"
                                fill="var(--chart-indigo)"
                              />
                              <text
                                [attr.x]="node.x"
                                [attr.y]="node.y - 9"
                                text-anchor="middle"
                                font-size="11"
                                fill="var(--color-zinc-200)"
                                class="pointer-events-none font-mono"
                              >
                                {{ nodeLabel(node.label) }}
                              </text>
                            </g>
                          }
                        </svg>
                        <p class="text-center text-[11px] text-zinc-600">
                          {{ graph.files }} modules
                        </p>
                      </div>
                    }
                  </div>
                  <p
                    class="mt-3 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase"
                  >
                    All module pairs
                  </p>
                }
                @if (modulePairs().length) {
                  <ul class="space-y-1">
                    @for (pair of modulePairs(); track $index) {
                      <li class="rounded px-2 py-1.5 text-sm">
                        <span class="flex items-center gap-2">
                          <span class="flex min-w-0 flex-1 items-center gap-1.5">
                            <span
                              class="truncate font-mono text-xs text-zinc-200"
                              [title]="pair.a"
                              >{{ moduleLabel(pair.a) }}</span
                            >
                            <span class="shrink-0 text-zinc-600">↔</span>
                            <span
                              class="truncate font-mono text-xs text-zinc-200"
                              [title]="pair.b"
                              >{{ moduleLabel(pair.b) }}</span
                            >
                          </span>
                          <span
                            class="shrink-0 text-[11px] text-zinc-500 tabular-nums"
                            title="Changed together in {{ plural(pair.support, 'commit') }} — {{
                              pct(pair.degree)
                            }}% of the commits touching either"
                          >
                            {{ pair.support }}× · {{ pct(pair.degree) }}%
                          </span>
                        </span>
                        @if (driversFor(pair.a, pair.b); as drivers) {
                          @if (drivers.length) {
                            <span class="mt-0.5 block truncate text-[11px] text-zinc-600">
                              via
                              @for (driver of drivers; track $index) {
                                <span class="font-mono" [title]="driver.a + ' ↔ ' + driver.b"
                                  >{{ label(driver.a) }} ↔ {{ label(driver.b) }}</span
                                >
                                ({{ driver.support }}×)
                                @if (!$last) {
                                  ,
                                }
                              }
                            </span>
                          }
                        }
                      </li>
                    }
                  </ul>
                  @if (moduleMore() > 0) {
                    <p class="mt-2 text-[11px] text-zinc-600">
                      +{{ moduleMore() }} more module pairs
                    </p>
                  }
                } @else if (s.status === 'computing') {
                  <p class="text-sm text-zinc-500">Finding coupling…</p>
                } @else {
                  <p class="text-sm text-zinc-500">
                    No folders change together in the analysed commits.
                  </p>
                }
              } @else if (pairs().length) {
                @if (clusters().length) {
                  <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    @for (graph of clusterGraphs(); track $index) {
                      <div class="rounded border border-zinc-800 bg-zinc-900/30 p-1">
                        <svg
                          [attr.viewBox]="'0 0 ' + clusterW + ' ' + clusterH"
                          class="w-full overflow-hidden"
                          role="img"
                        >
                          @for (edge of graph.edges; track $index) {
                            <g>
                              <title>
                                change together {{ pct(edge.degree) }}% of the time ({{
                                  edge.support
                                }}
                                commits)
                              </title>
                              <line
                                [attr.x1]="edge.x1"
                                [attr.y1]="edge.y1"
                                [attr.x2]="edge.x2"
                                [attr.y2]="edge.y2"
                                stroke="var(--chart-indigo)"
                                [attr.stroke-opacity]="edge.opacity"
                                [attr.stroke-width]="edge.width"
                              />
                              <text
                                [attr.x]="edge.mx"
                                [attr.y]="edge.my"
                                text-anchor="middle"
                                dominant-baseline="central"
                                font-size="9"
                                fill="var(--color-indigo-200)"
                                stroke="var(--color-zinc-950)"
                                stroke-width="2.5"
                                paint-order="stroke"
                                class="pointer-events-none font-mono tabular-nums"
                              >
                                {{ pct(edge.degree) }}%
                              </text>
                            </g>
                          }
                          @for (node of graph.nodes; track node.path) {
                            <g class="cursor-pointer" (click)="focusFile.emit(node.path)">
                              <title>{{ node.path }}</title>
                              <circle
                                [attr.cx]="node.x"
                                [attr.cy]="node.y"
                                r="5"
                                fill="var(--chart-indigo)"
                              />
                              <text
                                [attr.x]="node.x"
                                [attr.y]="node.y - 9"
                                text-anchor="middle"
                                font-size="11"
                                fill="var(--color-zinc-200)"
                                class="pointer-events-none font-mono"
                              >
                                {{ nodeLabel(node.label) }}
                              </text>
                            </g>
                          }
                        </svg>
                        <p class="text-center text-[11px] text-zinc-600">
                          {{ plural(graph.files, 'file') }}
                        </p>
                      </div>
                    }
                  </div>
                  <p
                    class="mt-3 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase"
                  >
                    All pairs
                  </p>
                }
                <ul class="space-y-1">
                  @for (pair of pairs(); track $index) {
                    <li
                      class="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-overlay/[0.03]"
                    >
                      <span class="flex min-w-0 flex-1 items-center gap-1.5">
                        <button
                          type="button"
                          class="truncate font-mono text-xs text-zinc-200 underline-offset-2 hover:text-indigo-300 hover:underline"
                          [title]="pair.a"
                          (click)="focusFile.emit(pair.a)"
                        >
                          {{ label(pair.a) }}
                        </button>
                        <span class="shrink-0 text-zinc-600">↔</span>
                        <button
                          type="button"
                          class="truncate font-mono text-xs text-zinc-200 underline-offset-2 hover:text-indigo-300 hover:underline"
                          [title]="pair.b"
                          (click)="focusFile.emit(pair.b)"
                        >
                          {{ label(pair.b) }}
                        </button>
                      </span>
                      <span
                        class="shrink-0 text-[11px] text-zinc-500 tabular-nums"
                        [title]="
                          'co-changed in ' +
                          plural(pair.support, 'commit') +
                          ' · coupled ' +
                          pct(pair.degree) +
                          '% of the time either file changes'
                        "
                      >
                        {{ pair.support }}× · {{ pct(pair.degree) }}%
                      </span>
                    </li>
                  }
                </ul>
                @if (more() > 0) {
                  <p class="mt-2 text-[11px] text-zinc-600">+{{ more() }} more pairs</p>
                }
                @if (surprising().length) {
                  <p
                    class="mt-4 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase"
                  >
                    Surprising couplings
                  </p>
                  <p class="mb-1.5 text-[11px] leading-4 text-zinc-600">
                    Strongly coupled files that sit far apart in the tree — often a hidden
                    dependency worth a look.
                  </p>
                  <ul class="space-y-1">
                    @for (pair of surprising(); track $index) {
                      <li
                        class="flex items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-overlay/[0.03]"
                      >
                        <span class="flex min-w-0 flex-1 items-center gap-1.5">
                          <button
                            type="button"
                            class="truncate font-mono text-xs text-zinc-200 underline-offset-2 hover:text-indigo-300 hover:underline"
                            [title]="pair.a"
                            (click)="focusFile.emit(pair.a)"
                          >
                            {{ label(pair.a) }}
                          </button>
                          <span class="shrink-0 text-zinc-600">↔</span>
                          <button
                            type="button"
                            class="truncate font-mono text-xs text-zinc-200 underline-offset-2 hover:text-indigo-300 hover:underline"
                            [title]="pair.b"
                            (click)="focusFile.emit(pair.b)"
                          >
                            {{ label(pair.b) }}
                          </button>
                        </span>
                        <span
                          class="shrink-0 text-[11px] text-zinc-500 tabular-nums"
                          [title]="
                            'co-changed in ' +
                            plural(pair.support, 'commit') +
                            ', across distant folders'
                          "
                        >
                          {{ pair.support }}× · {{ pct(pair.degree) }}%
                        </span>
                      </li>
                    }
                  </ul>
                }
                <p
                  class="mt-3 border-t border-zinc-800/70 pt-2 text-[11px] leading-5 text-zinc-600"
                >
                  <span class="font-medium text-zinc-500">N× · M%</span> — co-changed in N commits
                  and coupled M% of the time either file changes (their share of shared changes).
                  Ranked by coupling strength: the % weighted by how much evidence backs it, so a
                  high % from only a couple of commits doesn't outrank a well-supported one.
                </p>
              } @else if (s.status === 'computing') {
                <p class="text-sm text-zinc-500">Finding coupling…</p>
              } @else {
                <p class="text-sm text-zinc-500">
                  No files changed together often enough in the analysed commits.
                </p>
              }
            } @else if (s.status === 'ready') {
              <p class="text-sm text-zinc-500">
                No files changed together often enough in the analysed commits.
              </p>
            } @else {
              <p class="text-sm text-zinc-500">Finding coupling…</p>
            }
          } @else {
            <p class="text-sm text-zinc-500">
              Pick a file in the tree to filter, or analyze the history.
            </p>
          }
        } @else if (tab() === 'team') {
          <!-- Team tab -->
          @if (state(); as s) {
            @if (s.status === 'error') {
              <p class="text-sm text-rose-400">{{ s.message }}</p>
            } @else if (s.message) {
              <p class="text-sm text-zinc-500">{{ s.message }}</p>
            } @else if (graph().developers.length) {
              <p class="mb-2 text-xs text-zinc-500">
                Who works with whom — developers are linked when they edit the same files. Click one
                to trace their collaborators; people who share no files are listed below.
              </p>
              <div
                class="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-600"
              >
                <span class="tabular-nums">{{
                  plural(graph().developers.length, 'developer')
                }}</span>
                <span>·</span>
                <span class="tabular-nums">{{ plural(graph().collaborations.length, 'tie') }}</span>
                @if (graph().silos.length) {
                  <span>·</span>
                  <span class="tabular-nums">{{ graph().silos.length }} working solo</span>
                }
                @if (moreDevelopers() > 0) {
                  <span class="text-zinc-600">· showing the {{ maxDevelopers }} most active</span>
                }
                @if (s.history.scope.byBots; as bots) {
                  <span
                    class="text-zinc-600"
                    title="Automated accounts are not listed as people. Their commits still count as changes in Hotspots and Coupling."
                    >· {{ plural(bots, 'bot commit') }} not shown</span
                  >
                }
                @if (graph().collaborations.length) {
                  <span
                    class="flex min-w-0 flex-1 items-center gap-2 text-zinc-500"
                    title="Weight ties toward co-edits that happened close together in time — handoffs and recent pairing — instead of any shared file ever."
                  >
                    <span class="shrink-0">Timing</span>
                    <span class="shrink-0 text-zinc-600">all-time</span>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      [value]="temporalWeightPct()"
                      (input)="onTemporalWeight($event)"
                      class="h-1 min-w-0 flex-1 cursor-pointer accent-indigo-400"
                      aria-label="Temporal weighting"
                    />
                    <span class="shrink-0 text-zinc-600">recent</span>
                    <span class="w-8 shrink-0 text-right tabular-nums text-zinc-400">
                      {{ temporalWeightPct() }}%
                    </span>
                  </span>
                }
              </div>

              @if (teamLayout().nodes.length) {
                <svg
                  class="aspect-[16/9] w-full rounded border border-zinc-800 bg-zinc-900/30"
                  [attr.viewBox]="'0 0 ' + teamW + ' ' + teamH"
                  preserveAspectRatio="xMidYMid meet"
                  role="img"
                >
                  @for (edge of teamLayout().edges; track $index) {
                    <line
                      [attr.x1]="edge.x1"
                      [attr.y1]="edge.y1"
                      [attr.x2]="edge.x2"
                      [attr.y2]="edge.y2"
                      stroke="var(--chart-link)"
                      [attr.stroke-opacity]="edgeOpacity(edge)"
                      [attr.stroke-width]="edge.width"
                    />
                  }
                  @for (node of teamLayout().nodes; track node.id) {
                    <g
                      class="cursor-pointer"
                      [attr.opacity]="nodeOpacity(node)"
                      (click)="toggleDeveloper(node.id)"
                    >
                      <title>{{ nodeTitle(node) }}</title>
                      <circle
                        [attr.cx]="node.x"
                        [attr.cy]="node.y"
                        [attr.r]="node.r"
                        [attr.fill]="node.fill"
                        [attr.stroke]="
                          selected() === node.id ? 'var(--color-zinc-50)' : 'var(--color-zinc-900)'
                        "
                        [attr.stroke-width]="selected() === node.id ? 4 : 2"
                      />
                      <text
                        [attr.x]="node.lx"
                        [attr.y]="node.ly"
                        [attr.text-anchor]="node.anchor"
                        font-size="20"
                        fill="var(--color-zinc-300)"
                        class="pointer-events-none font-mono"
                      >
                        {{ node.label }}
                      </text>
                    </g>
                  }
                </svg>
              } @else {
                <p
                  class="rounded border border-zinc-800 bg-zinc-900/30 p-4 text-center text-xs text-zinc-500"
                >
                  No shared-file collaborations in the analysed window — everyone below worked on
                  separate files.
                </p>
              }

              @if (selectedDeveloper(); as dev) {
                <div class="mt-3 rounded border border-zinc-800 bg-zinc-900/40 p-3">
                  <div class="flex items-center gap-2">
                    <span
                      class="size-2.5 shrink-0 rounded-full"
                      [style.background]="fillFor(dev.id)"
                    ></span>
                    <span
                      class="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100"
                      [title]="dev.name"
                      >{{ dev.name }}</span
                    >
                    <span class="shrink-0 text-[11px] text-zinc-500 tabular-nums">
                      {{ plural(dev.commits, 'commit') }} · {{ plural(dev.files, 'file') }}
                    </span>
                    <button
                      type="button"
                      class="shrink-0 rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                      (click)="clearDeveloper()"
                    >
                      Clear
                    </button>
                  </div>
                  @if (selectedCollaborators().length) {
                    <p
                      class="mt-3 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase"
                    >
                      Collaborators
                    </p>
                    <ul class="space-y-1">
                      @for (mate of selectedCollaborators(); track mate.id) {
                        <li
                          class="flex items-center gap-2 rounded px-2 py-1 text-sm hover:bg-overlay/[0.03]"
                        >
                          <span
                            class="size-2 shrink-0 rounded-full"
                            [style.background]="fillFor(mate.id)"
                          ></span>
                          <button
                            type="button"
                            class="min-w-0 flex-1 truncate text-left text-xs text-zinc-200 underline-offset-2 hover:text-indigo-300 hover:underline"
                            [title]="mate.name"
                            (click)="toggleDeveloper(mate.id)"
                          >
                            {{ mate.name }}
                          </button>
                          <span class="shrink-0 text-[11px] text-zinc-500 tabular-nums">
                            {{ mate.sharedFiles }} shared · {{ tieLabel(mate) }} overlap
                          </span>
                        </li>
                      }
                    </ul>
                  } @else {
                    <p class="mt-2 text-xs text-zinc-500">
                      Works alone in the analysed window — no files shared with anyone else.
                    </p>
                  }
                </div>
              } @else {
                @if (connectors().length) {
                  <p
                    class="mt-3 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase"
                  >
                    Most connected
                  </p>
                  <ul class="space-y-0.5">
                    @for (dev of connectors(); track dev.id) {
                      <li>
                        <button
                          type="button"
                          class="flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm transition hover:bg-overlay/[0.03]"
                          [title]="dev.name"
                          (click)="toggleDeveloper(dev.id)"
                        >
                          <span
                            class="size-2 shrink-0 rounded-full"
                            [style.background]="fillFor(dev.id)"
                          ></span>
                          <span class="min-w-0 flex-1 truncate text-xs text-zinc-200">{{
                            dev.name
                          }}</span>
                          <span class="shrink-0 text-[11px] text-zinc-500 tabular-nums">
                            {{ dev.collaborators }}
                            {{ dev.collaborators === 1 ? 'collaborator' : 'collaborators' }}
                          </span>
                        </button>
                      </li>
                    }
                  </ul>
                }
                @if (graph().silos.length) {
                  <p
                    class="mt-3 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase"
                  >
                    Working in isolation
                  </p>
                  <div class="flex flex-wrap gap-1.5">
                    @for (id of graph().silos; track id) {
                      <span
                        class="max-w-[12rem] truncate rounded-full border border-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400"
                        [title]="displayName(id)"
                      >
                        {{ displayName(id) }}
                      </span>
                    }
                  </div>
                }
              }
            } @else if (s.status === 'ready') {
              <p class="text-sm text-zinc-500">No authored commits in the analysed history.</p>
            } @else {
              <p class="text-sm text-zinc-500">Mapping the team…</p>
            }
          } @else {
            <p class="mb-3 text-sm text-zinc-500">Analyze the history to map the team.</p>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                (click)="analyze.emit()"
              >
                Analyze recent history
              </button>
              <button
                type="button"
                class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="loadAll.emit()"
              >
                Load all commits
              </button>
            </div>
          }
        } @else if (tab() === 'knowledge') {
          <!-- Knowledge tab -->
          @if (state(); as s) {
            @if (s.status === 'error') {
              <p class="text-sm text-rose-400">{{ s.message }}</p>
            } @else if (s.message) {
              <p class="text-sm text-zinc-500">{{ s.message }}</p>
            } @else {
              <div class="mb-2 flex items-center gap-3 text-xs text-zinc-500">
                <span>Files at risk of knowledge loss.</span>
                @if (canFilterBySize()) {
                  <span class="flex-1"></span>
                  <span class="text-zinc-600">max size</span>
                  <span
                    class="dual-range relative h-3 w-28"
                    role="group"
                    aria-label="Maximum file size"
                  >
                    <span
                      class="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded bg-zinc-700"
                    ></span>
                    <span
                      class="pointer-events-none absolute top-1/2 left-0 h-1 -translate-y-1/2 rounded bg-indigo-400"
                      [style.right.%]="100 - maxFileSizePct()"
                    ></span>
                    <input
                      type="range"
                      min="0"
                      max="100"
                      step="1"
                      [value]="maxFileSizePct()"
                      (input)="onMaxFileSize($event)"
                      aria-label="Maximum file size"
                    />
                  </span>
                  <span class="w-16 text-right tabular-nums text-zinc-400">{{ sizeLabel() }}</span>
                }
              </div>
              @if (riskList().length) {
                <p class="mb-2 text-xs leading-5 text-zinc-400">
                  <span class="font-medium text-zinc-200">{{ quietKnowledge() }}</span> of authored
                  knowledge is held by people who have gone quiet.
                  @if (busFactorOne() > 0) {
                    <span class="text-zinc-500"
                      >{{ busFactorOne() }}
                      {{ busFactorOne() === 1 ? 'file is' : 'files are' }} known to only one
                      person{{
                        busFactorOneGone() > 0 ? ' (' + busFactorOneGone() + ' already gone)' : ''
                      }}.</span
                    >
                  }
                </p>
                <svg
                  class="aspect-[16/9] w-full rounded border border-zinc-800 bg-zinc-900/30"
                  [attr.viewBox]="'0 0 ' + treemapW + ' ' + treemapH"
                  preserveAspectRatio="xMidYMid meet"
                >
                  @if (quadrant(); as q) {
                    <line
                      [attr.x1]="q.midX"
                      [attr.y1]="q.y1"
                      [attr.x2]="q.midX"
                      [attr.y2]="q.y0"
                      stroke="var(--color-zinc-700)"
                      stroke-width="1.5"
                      stroke-dasharray="6 7"
                    />
                    <line
                      [attr.x1]="q.x0"
                      [attr.y1]="q.midY"
                      [attr.x2]="q.x1"
                      [attr.y2]="q.midY"
                      stroke="var(--color-zinc-700)"
                      stroke-width="1.5"
                      stroke-dasharray="6 7"
                    />
                    <text
                      [attr.x]="q.x1"
                      [attr.y]="q.y0 + 40"
                      text-anchor="end"
                      fill="var(--color-zinc-500)"
                      font-size="22"
                    >
                      larger files →
                    </text>
                    <text
                      [attr.x]="q.x0 - 6"
                      [attr.y]="q.y1 - 16"
                      fill="var(--color-zinc-500)"
                      font-size="22"
                    >
                      ↑ more orphaned
                    </text>
                    <text
                      [attr.x]="q.x1"
                      [attr.y]="q.y1 - 16"
                      text-anchor="end"
                      fill="var(--color-zinc-400)"
                      font-size="22"
                    >
                      most at risk ↗
                    </text>
                    @for (p of q.points; track p.file.path) {
                      <g
                        class="cursor-pointer"
                        (click)="selectFromChart(p.file.path)"
                        (mouseenter)="hovered.set(p)"
                        (mouseleave)="hovered.set(null)"
                      >
                        @if (selectedRisk() === p.file.path) {
                          <circle
                            [attr.cx]="p.cx"
                            [attr.cy]="p.cy"
                            [attr.r]="p.r + 7"
                            fill="none"
                            stroke="var(--chart-indigo)"
                            stroke-width="3"
                          />
                        }
                        <circle
                          [attr.cx]="p.cx"
                          [attr.cy]="p.cy"
                          [attr.r]="p.r"
                          [attr.fill]="p.fill"
                          stroke="var(--color-zinc-900)"
                          stroke-width="2"
                        />
                      </g>
                    }
                    @if (hovered(); as h) {
                      <g class="pointer-events-none">
                        <circle
                          [attr.cx]="h.cx"
                          [attr.cy]="h.cy"
                          [attr.r]="h.r"
                          fill="none"
                          stroke="var(--color-zinc-50)"
                          stroke-width="2.5"
                        />
                        <rect
                          [attr.x]="tipX(h)"
                          [attr.y]="tipY(h)"
                          [attr.width]="quadTipW"
                          [attr.height]="quadTipH"
                          rx="12"
                          fill="var(--color-zinc-950)"
                          fill-opacity="0.95"
                          stroke="var(--color-zinc-700)"
                          stroke-width="1.5"
                        />
                        <text
                          [attr.x]="tipX(h) + 24"
                          [attr.y]="tipY(h) + 46"
                          fill="var(--color-zinc-50)"
                          font-size="26"
                          font-weight="600"
                        >
                          {{ label(h.file.path) }}
                        </text>
                        <text
                          [attr.x]="tipX(h) + 24"
                          [attr.y]="tipY(h) + 86"
                          fill="var(--color-zinc-400)"
                          font-size="23"
                        >
                          {{ pct(h.file.orphanedShare) }}% orphaned · {{ sizeOf(h.file.size) }}
                        </text>
                        <text
                          [attr.x]="tipX(h) + 24"
                          [attr.y]="tipY(h) + 124"
                          fill="var(--color-zinc-400)"
                          font-size="23"
                        >
                          {{ expertLine(h.file) }}
                        </text>
                      </g>
                    }
                  }
                </svg>
                <div
                  class="mt-3 flex items-center gap-2 px-2 text-[10px] font-medium tracking-wide text-zinc-600 uppercase"
                >
                  <span class="w-12 shrink-0">risk</span>
                  <span class="min-w-0 flex-1">file</span>
                  <span class="shrink-0">expert</span>
                  <span class="w-16 shrink-0 text-right">orphaned</span>
                </div>
                <ul class="mt-1 space-y-0.5">
                  @for (risk of riskList(); track risk.path) {
                    <li
                      [attr.data-risk-path]="risk.path"
                      class="flex items-center gap-1 rounded transition"
                      [style.background-color]="
                        selectedRisk() === risk.path ? 'rgb(99 102 241 / 0.12)' : ''
                      "
                    >
                      <button
                        type="button"
                        class="flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1 text-left text-sm transition hover:bg-overlay/[0.03]"
                        [attr.aria-pressed]="selectedRisk() === risk.path"
                        [title]="
                          label(risk.path) +
                          ' — ' +
                          pct(risk.orphanedShare) +
                          '% orphaned · click to highlight on the chart'
                        "
                        (click)="toggleRisk(risk.path)"
                      >
                        <span
                          class="h-1.5 w-12 shrink-0 overflow-hidden rounded-sm bg-zinc-800"
                          title="risk = file size × orphaned share (the list's sort key)"
                        >
                          <span
                            class="block h-full rounded-sm bg-indigo-400"
                            [style.width.%]="riskBar(risk)"
                          ></span>
                        </span>
                        <span class="min-w-0 flex-1 truncate font-mono text-xs text-zinc-200">{{
                          label(risk.path)
                        }}</span>
                        @if (risk.primaryExpert; as ex) {
                          <span class="shrink-0 truncate text-[11px] text-zinc-500">{{
                            ex.name
                          }}</span>
                          @if (!ex.active && ex.lastActiveAt) {
                            <span class="shrink-0 text-[11px] text-amber-300/80"
                              >gone {{ when(ex.lastActiveAt) }}</span
                            >
                          }
                        }
                        <span
                          class="flex w-16 shrink-0 items-center justify-end gap-1.5 text-[11px] tabular-nums text-zinc-400"
                        >
                          <span
                            class="size-2 shrink-0 rounded-sm"
                            [style.background]="riskFill(risk)"
                          ></span>
                          {{ pct(risk.orphanedShare) }}%
                        </span>
                      </button>
                      <button
                        type="button"
                        class="shrink-0 rounded p-1.5 text-zinc-500 transition hover:bg-overlay/[0.06] hover:text-indigo-300"
                        [attr.aria-label]="'Open ' + risk.path"
                        [title]="'Open ' + label(risk.path)"
                        (click)="openFile.emit(risk.path)"
                      >
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          stroke-width="2"
                          stroke-linecap="round"
                          stroke-linejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                          <polyline points="15 3 21 3 21 9" />
                          <line x1="10" y1="14" x2="21" y2="3" />
                        </svg>
                      </button>
                    </li>
                  }
                </ul>
                <div class="mt-4 border-t border-zinc-800/70 pt-3">
                  <p class="mb-1.5 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                    Knowledge holders
                  </p>
                  <ul class="space-y-1.5">
                    @for (a of knowledgeHolders(); track a.id) {
                      <li>
                        <div class="flex items-baseline gap-2 text-xs">
                          <span class="min-w-0 flex-1 truncate text-zinc-200" [title]="a.name">{{
                            a.name
                          }}</span>
                          @if (!a.active && a.lastActiveAt) {
                            <span class="shrink-0 text-[11px] text-amber-300/80"
                              >gone {{ when(a.lastActiveAt) }}</span
                            >
                          }
                          <span class="shrink-0 tabular-nums text-zinc-500">{{
                            percent(holderShare(a))
                          }}</span>
                        </div>
                        <div class="mt-0.5 h-1.5 overflow-hidden rounded-full bg-zinc-800">
                          <div
                            class="h-full rounded-full"
                            [style.width.%]="holderShare(a) * 100"
                            [style.background]="holderFill(a)"
                          ></div>
                        </div>
                      </li>
                    }
                  </ul>
                </div>
                <dl
                  class="mt-3 grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 border-t border-zinc-800/70 pt-2 text-[11px] text-zinc-600"
                >
                  <dt class="font-medium text-zinc-500">dot</dt>
                  <dd>
                    a file — right = larger, up = more orphaned; size &amp; colour = risk (size ×
                    orphaned), so the top-right is most at risk
                  </dd>
                  <dt class="font-medium text-zinc-500">orphaned</dt>
                  <dd>share of recent authorship held by contributors who've gone quiet</dd>
                  <dt class="font-medium text-zinc-500">holders</dt>
                  <dd>contributors by authored-knowledge share; redder = more gone</dd>
                  <dt class="font-medium text-zinc-500">select</dt>
                  <dd>
                    click a dot or a list row to highlight it in the other; the ↗ icon opens the
                    file
                  </dd>
                </dl>
                <p class="mt-2 text-[11px] leading-5 text-zinc-600">
                  <span class="font-medium text-zinc-500">How orphaned is calculated.</span>
                  Each contributor's recent commits to a file — weighted by recency, with a 90-day
                  half-life so a commit a quarter ago counts half as much as one today — give them a
                  share of its know-how. Each contributor also carries a departure factor that ramps
                  from 0 to 1 the longer they stay silent across the whole repo (120-day half-life —
                  about ½ after four quiet months, never a sudden cliff). A file's orphaned share is
                  the sum over its contributors of share × departure: the fraction of recent
                  authorship now held by people who've gone quiet, independent of file size.
                  Example: someone who wrote 70% of a file and left ~4 months ago, with the other
                  30% fresh, reads ≈ 35% orphaned.
                </p>
                @if (partialNote(); as note) {
                  <p class="mt-2 text-[11px] text-zinc-600">{{ note }}</p>
                }
              } @else if (s.status === 'ready') {
                @if (anyRisk()) {
                  <p class="text-sm text-zinc-500">No files within the selected size range.</p>
                } @else {
                  <p class="text-sm text-zinc-500">No authored activity in the analysed commits.</p>
                  @if (partialNote(); as note) {
                    <p class="mt-2 text-[11px] text-zinc-600">{{ note }}</p>
                  }
                }
              } @else {
                <p class="text-sm text-zinc-500">Mapping knowledge…</p>
              }
            }
          } @else {
            <p class="mb-3 text-sm text-zinc-500">Analyze the history to map knowledge risk.</p>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                (click)="analyze.emit()"
              >
                Analyze recent history
              </button>
              <button
                type="button"
                class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="loadAll.emit()"
              >
                Load all commits
              </button>
            </div>
          }
        } @else if (tab() === 'busfactor') {
          <!-- Bus factor: contributor leaderboard + "what if they left?" -->
          @if (state(); as s) {
            @if (s.status === 'error') {
              <p class="text-sm text-rose-400">{{ s.message }}</p>
            } @else if (busBoard().length) {
              <p class="mb-2 text-xs text-zinc-500">
                Who holds the knowledge — click contributors to simulate their departure and see
                which files would lose their last active expert.
              </p>
              @if (departure(); as d) {
                <div class="mb-3 rounded border border-zinc-800 bg-zinc-900/40 p-3">
                  @if (departedCount() > 0) {
                    <p class="text-sm text-zinc-200">
                      If {{ departedCount() }}
                      {{ departedCount() === 1 ? 'contributor leaves' : 'contributors leave' }},
                      <span class="font-medium text-amber-300">{{ d.newlyOrphaned }}</span>
                      more {{ d.newlyOrphaned === 1 ? 'file' : 'files' }} would be orphaned —
                      {{ d.orphanedAfter }}/{{ d.filesWithExperts }} owned
                      {{ pluralNoun(d.filesWithExperts, 'file') }} ({{
                        orphanPct(d.orphanedAfter, d.filesWithExperts)
                      }}%) left with no active expert.
                    </p>
                  } @else {
                    <p class="text-sm text-zinc-400">
                      {{ d.alreadyOrphaned }}/{{ d.filesWithExperts }} owned
                      {{ pluralNoun(d.filesWithExperts, 'file') }}
                      {{ d.filesWithExperts === 1 ? 'is' : 'are' }} already orphaned (no active
                      expert). Pick contributors to see who else holds the keys.
                    </p>
                  }
                  <svg
                    class="mt-2 w-full"
                    viewBox="0 0 100 4"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect x="0" y="0" width="100" height="4" fill="var(--color-zinc-700)" />
                    <rect
                      x="0"
                      y="0"
                      [attr.width]="barPct(d.alreadyOrphaned, d.filesWithExperts)"
                      height="4"
                      fill="var(--heat-4)"
                    />
                    <rect
                      [attr.x]="barPct(d.alreadyOrphaned, d.filesWithExperts)"
                      y="0"
                      [attr.width]="barPct(d.newlyOrphaned, d.filesWithExperts)"
                      height="4"
                      fill="var(--chart-at-risk)"
                    />
                  </svg>
                  @if (newlyOrphanedTop().length) {
                    <ul class="mt-2 space-y-0.5">
                      @for (path of newlyOrphanedTop(); track path) {
                        <li class="truncate font-mono text-[11px] text-amber-200/80" [title]="path">
                          {{ label(path) }}
                        </li>
                      }
                    </ul>
                    @if (d.newlyOrphanedPaths.length > newlyOrphanedTop().length) {
                      <p class="text-[10px] text-zinc-600">
                        +{{ d.newlyOrphanedPaths.length - newlyOrphanedTop().length }} more
                      </p>
                    }
                  }
                  @if (departedCount() > 0) {
                    <button
                      type="button"
                      class="mt-2 text-[11px] text-zinc-400 underline-offset-2 transition hover:text-zinc-200 hover:underline"
                      (click)="clearDeparted()"
                    >
                      Clear selection
                    </button>
                  }
                </div>
              }
              <ul class="space-y-1">
                @for (c of busListed(); track c.id) {
                  <li>
                    <button
                      type="button"
                      class="flex w-full items-center gap-2 rounded px-2 py-1 text-left transition"
                      [class]="
                        isDeparted(c.id)
                          ? 'bg-amber-500/15 ring-1 ring-amber-400/40'
                          : 'hover:bg-overlay/[0.03]'
                      "
                      (click)="toggleDeparted(c.id)"
                      [title]="'Toggle ' + c.name + ' as departed'"
                    >
                      <span
                        class="size-2 shrink-0 rounded-full"
                        [class]="c.active ? 'bg-emerald-400' : 'bg-zinc-600'"
                        [title]="c.active ? 'active' : 'gone quiet'"
                      ></span>
                      <span class="min-w-0 flex-1 truncate text-sm text-zinc-200">{{
                        c.name
                      }}</span>
                      @if (aliveByAuthor().get(c.id); as lines) {
                        <span
                          class="shrink-0 text-[11px] text-zinc-600 tabular-nums"
                          title="lines alive today"
                        >
                          {{ lines }} ln
                        </span>
                      }
                      <span
                        class="shrink-0 text-[11px] text-zinc-500 tabular-nums"
                        [title]="plural(c.filesOwned, 'file') + ' owned (primary expert)'"
                      >
                        {{ c.filesOwned }} owned
                      </span>
                      <span
                        class="w-16 shrink-0 text-right text-[11px] tabular-nums"
                        [class]="c.busRisk > 0 ? 'text-amber-300' : 'text-zinc-600'"
                        [title]="plural(c.busRisk, 'file') + ' orphaned if they left'"
                      >
                        {{ c.busRisk }} at risk
                      </span>
                    </button>
                  </li>
                }
              </ul>
              @if (busExtra() > 0) {
                <p class="mt-1.5 text-[11px] text-zinc-600">+{{ busExtra() }} more contributors</p>
              }
              @if (partialNote(); as note) {
                <p class="mt-2 text-[11px] text-zinc-600">{{ note }}</p>
              }
            } @else if (s.status === 'ready') {
              <p class="text-sm text-zinc-500">No contributor data in the analysed commits.</p>
            } @else {
              <p class="text-sm text-zinc-500">Crunching contributors…</p>
            }
          } @else {
            <p class="mb-3 text-sm text-zinc-500">Analyze the history to see the bus factor.</p>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                (click)="analyze.emit()"
              >
                Analyze recent history
              </button>
              <button
                type="button"
                class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="loadAll.emit()"
              >
                Load all commits
              </button>
            </div>
          }
        } @else if (tab() === 'wrapped') {
          <!-- Git Wrapped: the punch card plus a swipeable year-in-review -->
          @if (state(); as s) {
            @if (s.status === 'error') {
              <p class="text-sm text-rose-400">{{ s.message }}</p>
            } @else if (punch().total > 0) {
              <div class="mb-2 flex items-start justify-between gap-3">
                @if (insights(); as ins) {
                  <p class="min-w-0 text-xs text-zinc-500">
                    {{ plural(punch().total, 'commit') }} · busiest
                    <span class="text-zinc-300"
                      >{{ weekdayLabel(ins.peakDay) }} {{ ins.peakHour }}:00</span
                    >
                    · <span class="text-zinc-300">{{ pct(ins.afterHoursShare) }}%</span> after hours
                    · <span class="text-zinc-300">{{ pct(ins.weekendShare) }}%</span> weekends ·
                    active {{ ins.firstActiveHour }}:00–{{ ins.lastActiveHour }}:00
                    @if (punchInUtc()) {
                      ·
                      <span
                        class="underline decoration-dotted"
                        title="The host reports commit times in UTC without the authors' time zones, so hours, after-hours and weekend shares are in UTC rather than each author's local time."
                        >hours in UTC</span
                      >
                    }
                  </p>
                }
                <div
                  class="flex shrink-0 overflow-hidden rounded border border-zinc-700 text-[11px]"
                  role="group"
                  aria-label="Punch card axes"
                >
                  <button
                    type="button"
                    class="px-2 py-0.5 transition"
                    [class]="
                      punchMode() === 'hour'
                        ? 'bg-zinc-700/60 font-medium text-zinc-200'
                        : 'text-zinc-400 hover:bg-overlay/10'
                    "
                    (click)="punchMode.set('hour')"
                  >
                    Weekday × hour
                  </button>
                  <button
                    type="button"
                    class="border-l border-zinc-700 px-2 py-0.5 transition"
                    [class]="
                      punchMode() === 'month'
                        ? 'bg-zinc-700/60 font-medium text-zinc-200'
                        : 'text-zinc-400 hover:bg-overlay/10'
                    "
                    (click)="punchMode.set('month')"
                  >
                    Month × weekday
                  </button>
                  <button
                    type="button"
                    class="border-l border-zinc-700 px-2 py-0.5 transition"
                    [class]="
                      punchMode() === 'year'
                        ? 'bg-zinc-700/60 font-medium text-zinc-200'
                        : 'text-zinc-400 hover:bg-overlay/10'
                    "
                    (click)="punchMode.set('year')"
                  >
                    Year × month
                  </button>
                </div>
              </div>
              <div class="overflow-x-auto">
                <table class="border-separate" style="border-spacing: 2px">
                  <thead>
                    <tr>
                      <th></th>
                      @for (label of punchView().colAxis; track $index) {
                        <th class="text-[9px] font-normal text-zinc-600 tabular-nums">
                          {{ label }}
                        </th>
                      }
                      <th class="pl-1 text-[9px] font-normal text-zinc-600">Σ</th>
                    </tr>
                  </thead>
                  <tbody>
                    @for (row of punchView().rows; track row.label) {
                      <tr>
                        <td class="pr-1 text-right text-[10px] text-zinc-500 tabular-nums">
                          {{ row.label }}
                        </td>
                        @for (count of row.cells; track $index) {
                          <td>
                            <div
                              class="size-3 rounded-[2px]"
                              [style.background]="punchColor(count, punchView().max)"
                              [title]="
                                row.label +
                                ' ' +
                                punchView().colFull[$index] +
                                ' — ' +
                                plural(count, 'commit')
                              "
                            ></div>
                          </td>
                        }
                        <td class="pl-1">
                          <div
                            class="h-3 w-10 overflow-hidden rounded-sm bg-zinc-800"
                            [title]="plural(row.total, 'commit')"
                          >
                            <div
                              class="h-full rounded-sm bg-indigo-400/70"
                              [style.width.%]="barOf(row.total, punchView().maxRowTotal)"
                            ></div>
                          </div>
                        </td>
                      </tr>
                    }
                    <tr>
                      <td></td>
                      @for (total of punchView().colTotals; track $index) {
                        <td class="align-bottom">
                          <div
                            class="flex h-6 items-end justify-center"
                            [title]="plural(total, 'commit')"
                          >
                            <div
                              class="w-3 rounded-[1px] bg-indigo-400/70"
                              [style.height.%]="barOf(total, punchView().maxColTotal)"
                            ></div>
                          </div>
                        </td>
                      }
                      <td></td>
                    </tr>
                  </tbody>
                </table>
              </div>
              @if (partialNote(); as note) {
                <p class="mt-2 text-[11px] text-zinc-600">{{ note }}</p>
              }
              @if (wrappedCards().length) {
                <div class="mt-5 border-t border-zinc-800/70 pt-4">
                  <div class="mb-2 flex items-center gap-2">
                    <h3 class="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                      Git Wrapped
                    </h3>
                    <span class="flex-1"></span>
                    <button
                      type="button"
                      class="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                      (click)="scrollWrapped(-1)"
                      aria-label="Previous card"
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      class="rounded border border-zinc-700 px-1.5 py-0.5 text-[11px] text-zinc-400 transition hover:border-zinc-500 hover:text-zinc-200"
                      (click)="scrollWrapped(1)"
                      aria-label="Next card"
                    >
                      ›
                    </button>
                  </div>
                  <div
                    #wrappedTrack
                    class="slim-scrollbar flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2"
                  >
                    <!-- Dark in either theme (literal colours), like the PNG a card exports. -->
                    @for (card of wrappedCards(); track card.key) {
                      <figure
                        class="relative flex aspect-square w-56 shrink-0 snap-start flex-col justify-between overflow-hidden rounded-xl border border-zinc-800 p-4"
                        [style.background]="card.bg"
                      >
                        <figcaption
                          class="text-[11px] font-medium tracking-wide uppercase"
                          [style.color]="card.accent"
                        >
                          {{ card.title }}
                        </figcaption>
                        <div class="min-h-0">
                          <p
                            class="truncate text-2xl font-semibold text-[#fafafa]"
                            [title]="card.value"
                          >
                            {{ card.value }}
                          </p>
                          <p class="mt-1 line-clamp-2 text-xs text-[#a1a1aa]">{{ card.caption }}</p>
                        </div>
                        <button
                          type="button"
                          class="absolute top-2 right-2 rounded border border-white/15 bg-black/20 px-1.5 py-0.5 text-[10px] text-[#e4e4e7] transition hover:bg-black/40 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-black/20"
                          [disabled]="!exportsReady()"
                          (click)="exportCard(card)"
                          [title]="
                            exportsReady()
                              ? 'Download this card as a PNG'
                              : 'Available once the analysis completes'
                          "
                        >
                          PNG
                        </button>
                      </figure>
                    }
                  </div>
                  <p class="mt-1 text-[11px] text-zinc-600">
                    Swipe the cards · each exports as a PNG to share.
                  </p>
                </div>
              }
            } @else if (s.status === 'ready') {
              <p class="text-sm text-zinc-500">No dated commits in the analysed history.</p>
            } @else {
              <p class="text-sm text-zinc-500">Collecting commit times…</p>
            }
          } @else {
            <p class="mb-3 text-sm text-zinc-500">Analyze the history to see your Git Wrapped.</p>
            <div class="flex flex-wrap gap-2">
              <button
                type="button"
                class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
                (click)="analyze.emit()"
              >
                Analyze recent history
              </button>
              <button
                type="button"
                class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
                (click)="loadAll.emit()"
              >
                Load all commits
              </button>
            </div>
          }
        } @else {
          <!-- Age tab: code survival & cohorts (Git of Theseus) -->
          @if (survival(); as sv) {
            @if (sv.status === 'error') {
              <p class="mb-2 text-sm text-rose-400">{{ sv.message }}</p>
            }
            @if (report()?.trackedLines) {
              <p class="mb-2 text-xs text-zinc-500">
                @if (sv.status === 'error') {
                  Partial result — {{ plural(report()!.aliveLines, 'line') }} alive before the walk
                  stopped.
                } @else {
                  How long code lives — {{ plural(report()!.aliveLines, 'line') }} alive across the
                  whole history of {{ plural(sv.read, 'commit') }}.
                }
              </p>

              @if (survivalChart(); as c) {
                <p class="mt-1 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                  Survival curve · Kaplan–Meier
                </p>
                <svg
                  class="w-full rounded border border-zinc-800 bg-zinc-900/30"
                  [attr.viewBox]="'0 0 ' + c.w + ' ' + c.h"
                  preserveAspectRatio="xMidYMid meet"
                  data-chart-title="Survival curve (Kaplan–Meier)"
                >
                  @for (yt of c.yticks; track yt.label) {
                    <line
                      [attr.x1]="c.leftX"
                      [attr.y1]="yt.y"
                      [attr.x2]="c.rightX"
                      [attr.y2]="yt.y"
                      stroke="var(--color-zinc-800)"
                      stroke-width="1"
                    />
                    <text
                      [attr.x]="c.leftX - 4"
                      [attr.y]="yt.y + 3"
                      text-anchor="end"
                      font-size="9"
                      fill="var(--color-zinc-500)"
                    >
                      {{ yt.label }}%
                    </text>
                  }
                  @for (xt of c.xticks; track xt.label) {
                    <text
                      [attr.x]="xt.x"
                      [attr.y]="c.h - 12"
                      text-anchor="middle"
                      font-size="9"
                      fill="var(--color-zinc-500)"
                    >
                      {{ xt.label }}y
                    </text>
                  }
                  <!-- Bernhardsson reference (dashed): ≈6y half-life, ≈40% at 10y -->
                  <polyline
                    [attr.points]="c.bench"
                    fill="none"
                    stroke="var(--color-zinc-400)"
                    stroke-width="1.5"
                    stroke-dasharray="4 3"
                    stroke-opacity="0.7"
                  />
                  @if (c.halfLifeX !== null) {
                    <line
                      [attr.x1]="c.halfLifeX"
                      [attr.y1]="c.t"
                      [attr.x2]="c.halfLifeX"
                      [attr.y2]="c.halfY"
                      stroke="var(--chart-emerald)"
                      stroke-width="1"
                      stroke-dasharray="2 2"
                    />
                  }
                  <path
                    [attr.d]="c.path"
                    fill="none"
                    stroke="var(--chart-indigo)"
                    stroke-width="2"
                  />
                </svg>
                <div class="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-zinc-400">
                  <span>
                    Code half-life:
                    <span class="font-medium text-emerald-300">
                      {{
                        c.halfLifeYears !== null
                          ? years(report()!.curve.halfLifeDays) + ' yr'
                          : 'not reached'
                      }}
                    </span>
                  </span>
                  <span>
                    Alive at 10 yr:
                    @if (c.tenYearSurvival !== null) {
                      <span class="font-medium text-indigo-300">{{ pct(c.tenYearSurvival) }}%</span>
                    } @else {
                      <span class="text-zinc-500" title="The history is shorter than 10 years">
                        unobserved
                      </span>
                    }
                  </span>
                  <span class="text-zinc-600">
                    dashed = benchmark ≈ {{ benchmark.halfLifeYears }} yr ·
                    {{ pct(benchmark.survivalAtTenYears) }}% @ 10 yr
                  </span>
                </div>
              }

              @if (cohortChart(); as c) {
                <div class="mt-3 mb-1 flex items-end justify-between gap-3">
                  <p class="text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                    Surviving lines by {{ cohortBucket() }} added
                  </p>
                  <!-- Granularity slider: how wide each birth cohort is. -->
                  <div class="flex shrink-0 flex-col items-stretch">
                    <input
                      type="range"
                      min="0"
                      max="2"
                      step="1"
                      [value]="cohortBucketIndex()"
                      (input)="onCohortBucket($event)"
                      class="h-1 w-28 cursor-pointer accent-indigo-400"
                      aria-label="Cohort granularity: week, month or year"
                      [attr.aria-valuetext]="cohortBucket()"
                    />
                    <div class="mt-0.5 flex justify-between text-[9px] text-zinc-600 select-none">
                      <span>Week</span><span>Month</span><span>Year</span>
                    </div>
                  </div>
                </div>
                <svg
                  class="w-full rounded border border-zinc-800 bg-zinc-900/30"
                  [attr.viewBox]="'0 0 ' + c.w + ' ' + c.h"
                  preserveAspectRatio="none"
                  [attr.data-chart-title]="'Surviving lines by ' + cohortBucket() + ' added'"
                >
                  @for (band of c.bands; track band.key) {
                    <path
                      [attr.d]="band.path"
                      [attr.fill]="band.color"
                      fill-opacity="0.85"
                      stroke="var(--color-zinc-900)"
                      stroke-width="0.4"
                    >
                      <title>{{ band.key }} — {{ plural(band.current, 'line') }} now</title>
                    </path>
                  }
                </svg>
                <div class="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-zinc-400">
                  @for (band of c.bands; track band.key) {
                    <span class="flex items-center gap-1">
                      <span class="size-2 rounded-sm" [style.background]="band.color"></span>
                      {{ band.key }}
                    </span>
                  }
                </div>
              }

              @if (authorChart(); as c) {
                <p class="mt-3 mb-1 text-[11px] font-medium tracking-wide text-zinc-500 uppercase">
                  % of surviving code by author
                </p>
                <svg
                  class="w-full"
                  viewBox="0 0 100 6"
                  preserveAspectRatio="none"
                  data-chart-title="% of surviving code by author"
                >
                  @for (seg of c.segments; track $index) {
                    <rect
                      [attr.x]="seg.x"
                      y="0"
                      [attr.width]="seg.width"
                      height="6"
                      [attr.fill]="seg.color"
                    >
                      <title>
                        {{ seg.author }} — {{ plural(seg.lines, 'line') }} ({{
                          percent(seg.share)
                        }})
                      </title>
                    </rect>
                  }
                </svg>
                <ul class="mt-1.5 space-y-0.5">
                  @for (seg of c.segments; track $index) {
                    <li class="flex items-center gap-2 text-xs">
                      <span
                        class="size-2 shrink-0 rounded-sm"
                        [style.background]="seg.color"
                      ></span>
                      <span class="min-w-0 flex-1 truncate text-zinc-300">{{ seg.author }}</span>
                      <span class="shrink-0 text-[11px] text-zinc-500 tabular-nums">
                        {{ seg.lines }} · {{ percent(seg.share) }}
                      </span>
                    </li>
                  }
                </ul>
              }
            } @else if (sv.status === 'reading' || sv.status === 'computing') {
              <p class="text-sm text-zinc-500">{{ sv.message ?? 'Walking the full history…' }}</p>
            } @else if (sv.status !== 'error') {
              <p class="text-sm text-zinc-500">{{ sv.message ?? 'No tracked lines found.' }}</p>
            }
          } @else {
            <p class="mb-3 text-sm text-zinc-500">
              Chart how long this repository's code survives — a cohort stack by year added, the
              authorship of the code alive today, and a Kaplan–Meier survival curve with the repo's
              code half-life set against Bernhardsson's "half-life of code" benchmark.
            </p>
            <p class="mb-3 text-xs text-zinc-600">
              Walks the <span class="text-zinc-400">whole history</span> from this local
              repository's object database — entirely offline, no network requests.
            </p>
            <button
              type="button"
              class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
              (click)="startSurvival()"
            >
              Analyze code age &amp; survival
            </button>
          }
        }
      } @else {
        <div class="mx-auto max-w-md py-10 text-center">
          <h3 class="text-sm font-medium text-zinc-200">Find files that change together</h3>
          <p class="mt-2 text-xs leading-5 text-zinc-500">
            Analyze up to the last {{ commitCap() }} commits, merges not counted, for
            <span class="text-zinc-300">hotspots</span> (files churning the most, recently) and
            <span class="text-zinc-300">change coupling</span> (files that change together) — or
            load the whole history.
            @if (!survivalAvailable()) {
              One request per commit, so on the anonymous API budget add a token first.
            }
          </p>
          <div class="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              class="rounded-lg bg-indigo-500 px-4 py-2 text-sm font-medium text-white transition hover:bg-indigo-400"
              (click)="analyze.emit()"
            >
              Analyze recent history
            </button>
            <button
              type="button"
              class="rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
              (click)="loadAll.emit()"
            >
              Load all commits
            </button>
          </div>
          @if (survivalAvailable()) {
            <p class="mt-4 text-xs leading-5 text-zinc-500">
              Or chart <span class="text-zinc-300">code survival &amp; age</span> — cohorts by year,
              authorship of the live code, and a Kaplan–Meier half-life.
            </p>
            <button
              type="button"
              class="mt-2 rounded-lg border border-zinc-700 px-4 py-2 text-sm text-zinc-300 transition hover:border-zinc-500 hover:text-zinc-100"
              (click)="startSurvival()"
            >
              Analyze code age &amp; survival
            </button>
          }
        </div>
      }
    </div>
  `,
})
export class InsightsView {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  /** Repo-wide analysis (hotspots + coupling overview). */
  readonly state = input<CoChangeState | null>(null);
  /** Active "filter coupling by file" result, or null. */
  readonly focus = input<CoChangeState | null>(null);
  /** Code-survival analysis (cohorts + Kaplan–Meier), or null. */
  readonly survival = input<SurvivalState | null>(null);
  /**
   * Whether the code-survival ("Age") analysis is offered. It walks the full
   * history, so it is enabled only for local repositories (a local object DB,
   * no per-commit network requests); hosted repos hide the tab.
   */
  readonly survivalAvailable = input<boolean>(false);
  readonly commitCap = input<number>(75);
  /** Cohort-stack granularity for the Age tab (week / month / year). */
  readonly cohortBucket = input<CohortBucket>('year');
  /** Repository display name — only used to name exported files. */
  readonly repoName = input<string>('repository');

  readonly analyze = output<void>();
  readonly loadAll = output<void>();
  /** Walk the whole history for the code-survival analysis. */
  readonly computeSurvival = output<void>();
  /** Change the cohort-stack granularity (re-buckets without a re-walk). */
  readonly cohortBucketChange = output<CohortBucket>();
  /** Full reset (drops the overview, any filter and the survival analysis). */
  readonly clear = output<void>();
  /** Filter coupling by a file (its full history). */
  readonly focusFile = output<string>();
  /** Remove the file filter, keeping the overview. */
  readonly clearFocus = output<void>();
  /** Leave Insights and open a file. */
  readonly openFile = output<string>();

  protected readonly plural = plural;
  protected readonly pluralNoun = pluralNoun;
  protected readonly percent = percent;
  protected readonly treemapW = TREEMAP_W;
  protected readonly treemapH = TREEMAP_H;
  protected readonly clusterW = CLUSTER_W;
  protected readonly clusterH = CLUSTER_H;
  protected readonly teamW = TEAM_W;
  protected readonly teamH = TEAM_H;
  protected readonly maxDevelopers = MAX_DEVELOPERS;
  protected readonly quadTipW = QUAD_TIP_W;
  protected readonly quadTipH = QUAD_TIP_H;
  /** The risk-quadrant bubble under the pointer, or null — drives the tooltip. */
  protected readonly hovered = signal<QuadrantPoint | null>(null);
  /** File selected in the Knowledge list/quadrant — cross-highlights both, or null. */
  protected readonly selectedRisk = signal<string | null>(null);
  protected readonly benchmark = CODE_HALF_LIFE_BENCHMARK;
  /** Active tab — two-way bound so the host can persist it in the URL. */
  readonly tab = model<InsightsTab>('hotspots');

  /** Tab strip entries; Age appears only where the survival walk is offered. */
  protected readonly visibleTabs = computed<readonly { key: InsightsTab; label: string }[]>(() => {
    const tabs: { key: InsightsTab; label: string }[] = [
      { key: 'hotspots', label: 'Hotspots' },
      { key: 'coupling', label: 'Coupling' },
      { key: 'team', label: 'Team' },
      { key: 'knowledge', label: 'Knowledge' },
      { key: 'busfactor', label: 'Bus factor' },
      { key: 'wrapped', label: 'Git Wrapped' },
    ];
    if (this.survivalAvailable()) tabs.push({ key: 'age', label: 'Age' });
    return tabs;
  });
  /** The file the coupling is filtered by, '' without a filter. */
  protected readonly focusPath = computed(() => this.focus()?.history.scope.focus ?? '');
  /**
   * The walk behind the figures on screen: the file filter's own in Coupling,
   * else the overview. Null in the Age tab, which has a walk of a kind of its own.
   */
  protected readonly shown = computed<CoChangeState | null>(() => {
    if (this.tab() === 'age') return null;
    return (this.tab() === 'coupling' && this.focus()) || this.state();
  });
  /** What the figures on screen are based on, as stated in the header. */
  protected readonly scopeParts = computed<readonly ScopePart[]>(() => {
    if (this.tab() === 'age') return this.survivalScope();
    const shown = this.shown();
    return shown ? describeScope(shown.history.scope, shown.status === 'computing') : [];
  });
  /** Whether the overview stopped at its commit limit, so there is more to read. */
  protected readonly canLoadAll = computed(() => {
    const s = this.state();
    if (!s || s !== this.shown() || s.status !== 'ready') return false;
    const { complete, commits, limit } = s.history.scope;
    return !complete && commits === limit;
  });
  /** Repeats the walk behind the figures on screen after it was stopped. */
  protected tryAgain(): void {
    const { focus, limit, commits } = this.shown()!.history.scope;
    if (focus) this.focusFile.emit(focus);
    // An overview that is complete up to its limit was kept by a "Load all" that got nowhere.
    else if (limit === null || commits === limit) this.loadAll.emit();
    else this.analyze.emit();
  }
  /** Says that the overview does not cover the whole history, '' when it does. */
  protected readonly partialNote = computed(() => {
    const s = this.state();
    if (!s || s.status !== 'ready' || s.history.scope.complete) return '';
    const base = `Based on the ${scopeName(s.history.scope)}`;
    return s.incomplete
      ? `${base}, up to where the analysis stopped.`
      : `${base} — load all commits for the complete picture.`;
  });

  protected readonly floor = CLUSTER_SIZE_FLOOR;
  protected readonly ceil = CLUSTER_SIZE_CEIL;
  protected readonly minClusterSize = signal(DEFAULT_MIN_CLUSTER_FILES);
  protected readonly maxClusterSize = signal(DEFAULT_MAX_CLUSTER_FILES);
  /** The developer the team graph is focused on, or null. */
  private readonly selectedDev = signal<string | null>(null);
  /** Slider 0..1: blend ties from all-time (0) toward recent collaboration (1). */
  protected readonly temporalWeight = signal(DEFAULT_TEMPORAL_WEIGHT);
  protected readonly temporalWeightPct = computed(() => Math.round(this.temporalWeight() * 100));
  /** Treemap size filter as a 0–100 slider position (100 = no limit). */
  protected readonly maxFileSizePct = signal(100);

  /** The selected band as track percentages, for the slider's filled segment. */
  protected readonly rangePercent = computed(() => {
    const span = this.ceil - this.floor || 1;
    return {
      left: ((this.minClusterSize() - this.floor) / span) * 100,
      right: ((this.ceil - this.maxClusterSize()) / span) * 100,
    };
  });

  /**
   * Largest analysed file size (bytes) — the top of the size-filter slider. The
   * hotspots are all files that changed, those of the Knowledge tab included.
   */
  protected readonly sizeCeil = computed(() =>
    (this.state()?.hotspots ?? []).reduce((max, hot) => Math.max(max, hot.size), 0),
  );

  /** Only worth offering the size filter when there is more than one file to filter. */
  protected readonly canFilterBySize = computed(
    () => (this.state()?.hotspots.length ?? 0) > 1 && this.sizeCeil() > 0,
  );

  /**
   * Selected upper size bound, in bytes. The slider position maps on a log2
   * scale (file sizes span orders of magnitude, so a linear handle would bunch
   * everything at the low end). 100 — or a result too small to show the control
   * ({@link canFilterBySize}) — means "no limit", so a stale value can't keep
   * silently filtering once the slider is hidden.
   */
  protected readonly maxFileBytes = computed(() => {
    const pct = this.maxFileSizePct();
    if (pct >= 100 || !this.canFilterBySize()) return Number.POSITIVE_INFINITY;
    return 2 ** (Math.log2(Math.max(this.sizeCeil(), 1)) * (pct / 100));
  });

  /** File counts before the size filter, for the empty-state copy. */
  protected readonly anyHotspots = computed(() => (this.state()?.hotspots.length ?? 0) > 0);
  protected readonly anyRisk = computed(() => (this.state()?.knowledge.files.length ?? 0) > 0);

  protected readonly pairs = computed(() => (this.state()?.result.pairs ?? []).slice(0, MAX_PAIRS));
  protected readonly more = computed(() =>
    Math.max(0, (this.state()?.result.pairs.length ?? 0) - MAX_PAIRS),
  );
  protected readonly focusRelated = computed(() => {
    const f = this.focus();
    return f ? relatedFiles(f.result, this.focusPath(), MAX_RELATED) : [];
  });

  /** The commits behind the overview, for what is computed here on top of it. */
  private readonly commits = computed(() => this.state()?.history.commits ?? []);
  /** When they were authored (ISO), for the punch card and the Wrapped cards. */
  private readonly commitTimes = computed(() => this.commits().map((commit) => commit.authoredAt));

  /** Coupling granularity: individual files vs. rolled-up folder modules. */
  protected readonly granularity = signal<'files' | 'modules'>('files');
  /**
   * Folder grouping depth, picked automatically per repository: deep enough
   * that no single folder swallows the tree (`src/app/…`), no knob to tune.
   */
  private readonly moduleDepth = computed(() => autoModuleDepth(this.commits()));
  /** Coupling rolled up to folder modules at the automatic depth. */
  private readonly moduleResult = computed(() =>
    computeModuleCoChange(this.commits(), {
      depth: this.moduleDepth(),
      minSupport: MODULE_MIN_SUPPORT,
    }),
  );
  protected readonly modulePairs = computed(() => this.moduleResult().pairs.slice(0, MAX_PAIRS));
  protected readonly moduleMore = computed(() =>
    Math.max(0, this.moduleResult().pairs.length - MAX_PAIRS),
  );
  /**
   * The file pairs that make each module pair couple, keyed like the pairs.
   * A single pass over the commits that skips same-module and root pairs at
   * the source (the overwhelming majority), so switching to Modules after a
   * big "Load all" walk never materializes the full file-pair list here.
   */
  private readonly moduleDrivers = computed(() =>
    modulePairDrivers(this.commits(), this.moduleDepth()),
  );
  /** Module clusters drawn as graphs — the architecture entanglement, visualised. */
  private readonly moduleClusters = computed(() =>
    clusterCoChange(this.moduleResult().pairs, {
      limit: MAX_CLUSTERS,
      minFiles: MODULE_CLUSTER_MIN_FILES,
      maxFiles: MODULE_CLUSTER_MAX_FILES,
    }),
  );
  protected readonly moduleClusterGraphs = computed(() =>
    this.moduleClusters().map((c) => this.layout(c)),
  );

  /**
   * All displayable connected components, computed once per analysis state.
   * The size band only filters — splitting it out keeps the union-find over
   * the full pair list (potentially 10⁵+ pairs after "Load all") off the
   * slider's input path, which otherwise re-clustered everything per drag
   * tick. Bounded by the slider's own floor/ceiling, so components no band
   * can ever show (notably super-cluster hairballs) are skipped before their
   * member lists are materialized and sorted.
   */
  private readonly allClusters = computed(() =>
    clusterCoChange(this.state()?.result.pairs ?? [], {
      limit: Number.POSITIVE_INFINITY,
      minFiles: CLUSTER_SIZE_FLOOR,
      maxFiles: CLUSTER_SIZE_CEIL,
    }),
  );
  protected readonly clusters = computed(() => {
    const min = this.minClusterSize();
    const max = this.maxClusterSize();
    return this.allClusters()
      .filter((cluster) => cluster.files.length >= min && cluster.files.length <= max)
      .slice(0, MAX_CLUSTERS);
  });
  protected readonly clusterGraphs = computed(() => this.clusters().map((c) => this.layout(c)));

  private readonly hotspots = computed(() => {
    const max = this.maxFileBytes();
    return (this.state()?.hotspots ?? []).filter((hot) => hot.size <= max).slice(0, MAX_HOTSPOTS);
  });
  protected readonly list = computed(() => this.hotspots());
  /** Files whose churn is accelerating — the tech-debt forecast (top risers). */
  protected readonly forecast = computed(() =>
    (this.state()?.forecast.files ?? []).slice(0, MAX_FORECAST),
  );
  protected readonly tiles = computed<TreemapTile<Hotspot>[]>(() =>
    squarify(
      // A touched file missing from the current tree has size 0; squarify drops
      // non-positive weights, so clamp to keep it a (tiny) tile — otherwise it
      // would show in the ranked list but never in the treemap.
      this.hotspots().map((hot) => ({ weight: Math.max(hot.size, 1), value: hot })),
      TREEMAP_W,
      TREEMAP_H,
    ),
  );

  private readonly knowledgeFiles = computed(() => {
    const max = this.maxFileBytes();
    return (this.state()?.knowledge.files ?? [])
      .filter((risk) => risk.size <= max)
      .slice(0, MAX_RISK);
  });
  protected readonly riskList = computed(() => this.knowledgeFiles());
  /** Largest riskScore among the files shown — scales the importance bars. */
  protected readonly maxRisk = computed(() =>
    this.riskList().reduce((max, risk) => Math.max(max, risk.riskScore), 0),
  );
  // Risk quadrant: x = file size (log), y = orphaned share, bubble area = riskScore.
  protected readonly quadrant = computed<Quadrant>(() => {
    const files = this.riskList();
    const x0 = 64;
    const x1 = TREEMAP_W - 48;
    const y0 = TREEMAP_H - 64;
    const y1 = 48;
    const logs = files.map((f) => Math.log(Math.max(f.size, 1)));
    const loMin = logs.length ? Math.min(...logs) : 0;
    const span = (logs.length ? Math.max(...logs) : 1) - loMin || 1;
    const maxRisk = this.maxRisk() || 1;
    const xOf = (size: number): number =>
      x0 + ((Math.log(Math.max(size, 1)) - loMin) / span) * (x1 - x0);
    const yOf = (orphaned: number): number => y0 + orphaned * (y1 - y0);
    return {
      points: files.map((f) => ({
        file: f,
        cx: xOf(f.size),
        cy: yOf(f.orphanedShare),
        r: 10 + Math.sqrt(f.riskScore / maxRisk) * 40,
        fill: heatColor(f.orphanedShare, RISK_THRESHOLDS),
      })),
      midX: xOf(median(files.map((f) => Math.max(f.size, 1)))),
      midY: yOf(median(files.map((f) => f.orphanedShare))),
      x0,
      x1,
      y0,
      y1,
    };
  });

  /** Contributors holding the most authored knowledge (departed ones flagged). */
  protected readonly knowledgeHolders = computed(() =>
    (this.state()?.knowledge.authors ?? []).slice(0, MAX_HOLDERS),
  );
  protected readonly totalKnowledge = computed(
    () => (this.state()?.knowledge.authors ?? []).reduce((sum, a) => sum + a.knowledge, 0) || 1,
  );
  /**
   * Share of the authored knowledge whose holders have gone quiet: the combined
   * share of those the list below marks as gone.
   */
  protected readonly quietKnowledge = computed(() =>
    percent(
      (this.state()?.knowledge.authors ?? [])
        .filter((author) => !author.active)
        .reduce((sum, author) => sum + this.holderShare(author), 0),
    ),
  );
  /** Files only one contributor knows — a single point of failure. */
  protected readonly busFactorOne = computed(
    () => (this.state()?.knowledge.files ?? []).filter((f) => f.busFactor === 1).length,
  );
  /** …of those, the ones whose sole owner has already gone quiet. */
  protected readonly busFactorOneGone = computed(
    () =>
      (this.state()?.knowledge.files ?? []).filter(
        (f) => f.busFactor === 1 && f.primaryExpert && !f.primaryExpert.active,
      ).length,
  );

  /** Display labels for every file shown, full-path when basenames collide. */
  private readonly labels = computed(() => {
    const paths = new Set<string>();
    if (this.focusPath()) paths.add(this.focusPath());
    for (const rel of this.focusRelated()) paths.add(rel.path);
    for (const pair of this.pairs()) {
      paths.add(pair.a);
      paths.add(pair.b);
    }
    for (const hot of this.hotspots()) paths.add(hot.path);
    for (const risk of this.knowledgeFiles()) paths.add(risk.path);
    for (const cluster of this.clusters()) for (const file of cluster.files) paths.add(file);
    // Only pay for the module roll-up once the user actually switches to it.
    if (this.granularity() === 'modules') {
      for (const cluster of this.moduleClusters()) {
        for (const module of cluster.files) paths.add(module);
      }
      for (const drivers of this.moduleDrivers().values()) {
        for (const driver of drivers) {
          paths.add(driver.a);
          paths.add(driver.b);
        }
      }
    }
    return disambiguateLabels(paths);
  });

  /** The developer collaboration graph from the overview walk. */
  protected readonly graph = computed<TeamGraph>(() => this.state()?.teamGraph ?? EMPTY_TEAM_GRAPH);
  /** Developers with ≥ 1 collaborator — the only ones drawn in the graph. */
  private readonly linkedDevelopers = computed<Developer[]>(() =>
    this.graph().developers.filter((d) => d.collaborators > 0),
  );
  /** Linked developers beyond the render cap (shown only as a count). */
  protected readonly moreDevelopers = computed(() =>
    Math.max(0, this.linkedDevelopers().length - MAX_DEVELOPERS),
  );

  /**
   * The selected developer, re-validated against the current graph so a stale
   * selection (after a re-analyze that dropped them) clears itself.
   */
  protected readonly selectedDeveloper = computed<Developer | null>(() => {
    const id = this.selectedDev();
    return id ? (this.graph().developers.find((d) => d.id === id) ?? null) : null;
  });
  /** Identity of the selected developer, or null. */
  protected readonly selected = computed(() => this.selectedDeveloper()?.id ?? null);

  protected readonly selectedCollaborators = computed<Collaborator[]>(() => {
    const id = this.selected();
    return id ? collaboratorsOf(this.graph(), id, MAX_COLLABORATORS, this.temporalWeight()) : [];
  });

  /** Developers with the most collaborators — the people who bridge the work. */
  protected readonly connectors = computed<Developer[]>(() =>
    [...this.graph().developers]
      .filter((d) => d.collaborators > 0)
      .sort(
        (a, b) =>
          b.collaborators - a.collaborators ||
          b.commits - a.commits ||
          a.name.localeCompare(b.name),
      )
      .slice(0, MAX_CONNECTORS),
  );

  /** Display name per developer identity — for the silo chips and lookups. */
  private readonly nameById = computed<ReadonlyMap<string, string>>(
    () => new Map(this.graph().developers.map((d) => [d.id, d.name])),
  );

  // The layout is selection-aware: it always draws the selected developer and
  // their collaborators (even past the caps), so clicking anyone — including a
  // silo or a less-central developer outside the top slice — lights up a real
  // neighbourhood instead of dimming the graph to nothing. It also depends on
  // the temporal weight, so dragging the slider re-shapes the graph live.
  protected readonly teamLayout = computed<TeamLayout>(() =>
    this.layoutTeam(this.graph(), this.selected(), this.temporalWeight()),
  );

  /** Fill per rendered developer identity, for the swatches in the lists. */
  private readonly fillById = computed<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const node of this.teamLayout().nodes) map.set(node.id, node.fill);
    return map;
  });

  /** The selected developer plus all their collaborators — the lit-up subgraph. */
  private readonly highlighted = computed<ReadonlySet<string>>(() => {
    const id = this.selected();
    if (!id) return new Set();
    const set = new Set<string>([id]);
    for (const mate of collaboratorsOf(this.graph(), id)) set.add(mate.id);
    return set;
  });

  // ── Age tab ──────────────────────────────────────────────────────────────
  protected readonly report = computed(() => this.survival()?.report ?? null);

  /** What the Age tab is based on; see {@link scopeParts}. */
  private readonly survivalScope = computed<readonly ScopePart[]>(() => {
    const walk = this.survival();
    if (!walk) return [];
    const { status, scanned, total, read } = walk;
    if (status === 'reading') return [{ text: `reading ${plural(read, 'commit')}…` }];
    if (status === 'computing') {
      return [{ text: `${scanned}/${total} ${pluralNoun(total, 'commit')}…` }];
    }
    const parts: ScopePart[] = [
      { text: `${status === 'ready' ? 'whole history · ' : ''}${plural(read, 'commit')}` },
    ];
    if (total < read) {
      parts.push({
        text: `${total} on the mainline`,
        title: `Code age is replayed along the mainline, the first parent of every merge. The other ${plural(read - total, 'commit')} were made on branches and take effect in one step, with the merge that brought them in.`,
      });
    }
    return parts;
  });

  /** The Kaplan–Meier survival curve as SVG geometry, or null when there's nothing to plot. */
  protected readonly survivalChart = computed(() => {
    const report = this.report();
    if (!report || report.curve.totalLines === 0) return null;
    const curve = report.curve;
    const { w, h, l, r, t, b } = SURVIVAL_VB;
    const maxDays = Math.max(
      curve.points.at(-1)?.ageDays ?? 0,
      curve.halfLifeDays ?? 0,
      10 * DAYS_PER_YEAR,
    );
    const maxYears = Math.max(1, Math.ceil(maxDays / DAYS_PER_YEAR));
    // The curve has no support past the oldest observed line; the axis still runs
    // to 10y so the benchmark stays visible for comparison, but we never draw or
    // read the repo's own curve beyond what it actually observed.
    const observedYears = curve.maxObservedAgeDays / DAYS_PER_YEAR;
    const px = (years: number): number => l + (years / maxYears) * (w - l - r);
    const py = (s: number): number => t + (1 - s) * (h - t - b);

    // Kaplan–Meier step path: flat between death ages, then a vertical drop.
    let path = `M ${px(0)} ${py(1)}`;
    for (const point of curve.points) {
      path += ` H ${px(point.ageDays / DAYS_PER_YEAR).toFixed(1)} V ${py(point.survival).toFixed(1)}`;
    }
    path += ` H ${px(Math.min(maxYears, observedYears)).toFixed(1)}`; // stop at observed support

    const bench = CODE_HALF_LIFE_BENCHMARK.points
      .filter((point) => point.years <= maxYears)
      .map((point) => `${px(point.years).toFixed(1)},${py(point.survival).toFixed(1)}`)
      .join(' ');

    const step = maxYears <= 12 ? 2 : Math.ceil(maxYears / 6);
    const xticks: { x: number; label: number }[] = [];
    for (let year = 0; year <= maxYears; year += step) xticks.push({ x: px(year), label: year });
    const yticks = [0, 0.5, 1].map((s) => ({ y: py(s), label: Math.round(s * 100) }));

    const halfLifeYears = curve.halfLifeDays !== null ? curve.halfLifeDays / DAYS_PER_YEAR : null;
    return {
      w,
      h,
      l,
      r,
      t,
      b,
      path,
      bench,
      halfY: py(0.5),
      leftX: px(0),
      rightX: px(maxYears),
      halfLifeX: halfLifeYears !== null ? px(halfLifeYears) : null,
      halfLifeYears,
      // Only report 10-year survival when the history actually reaches that far —
      // otherwise it's extrapolation that flatters a young repo.
      tenYearSurvival: observedYears >= 10 ? survivalAt(curve, 10 * DAYS_PER_YEAR) : null,
      xticks,
      yticks,
    };
  });

  /** The birth-year cohort stack as stacked-area SVG polygons. */
  protected readonly cohortChart = computed(() => {
    const report = this.report();
    if (!report) return null;
    const stack = report.cohorts;
    const bandCount = stack.bands.length;
    const samples = stack.times.length;
    if (!bandCount || !samples) return null;
    const { w, h, l, r, t, b } = COHORT_VB;

    let peak = 0;
    for (let i = 0; i < samples; i++) {
      let sum = 0;
      for (const band of stack.bands) sum += stack.counts.get(band)![i];
      if (sum > peak) peak = sum;
    }
    peak = peak || 1;
    const px = (i: number): number => l + (samples === 1 ? 0 : (i / (samples - 1)) * (w - l - r));
    const py = (v: number): number => t + (1 - v / peak) * (h - t - b);

    const cum = new Array<number>(samples).fill(0);
    const bands = stack.bands.map((band, bandIndex) => {
      const series = stack.counts.get(band)!;
      const top: string[] = [];
      const bottom: string[] = [];
      for (let i = 0; i < samples; i++) {
        const base = cum[i];
        const next = base + series[i];
        top.push(`${px(i).toFixed(1)},${py(next).toFixed(1)}`);
        bottom.push(`${px(i).toFixed(1)},${py(base).toFixed(1)}`);
        cum[i] = next;
      }
      bottom.reverse();
      return {
        key: band,
        color: this.cohortFill(bandIndex, bandCount),
        path: `M ${top.join(' L ')} L ${bottom.join(' L ')} Z`,
        current: series[samples - 1],
      };
    });
    return { w, h, l, r, t, b, bands, peak, baseY: py(0), topY: py(peak) };
  });

  /** The "% of code by author" 100%-stacked bar segments. */
  protected readonly authorChart = computed(() => {
    const report = this.report();
    if (!report || report.aliveLines === 0) return null;
    let offset = 0;
    const segments = foldTail(report.authors, MAX_CODE_AUTHORS).map((author, i) => {
      const width = author.share * 100;
      const segment = {
        author: author.name,
        color: this.authorFill(i),
        x: offset,
        width,
        share: author.share,
        lines: author.lines,
      };
      offset += width;
      return segment;
    });
    return { segments, total: report.aliveLines };
  });

  protected cohortFill(index: number, count: number): string {
    // Oldest cohort cool (blue), newest warm (orange).
    const hue = count <= 1 ? 210 : 210 - (190 * index) / (count - 1);
    return `hsl(${hue.toFixed(0)} 70% var(--cohort-lightness))`;
  }

  /** Slider position (0 week, 1 month, 2 year) for the current granularity. */
  protected readonly cohortBucketIndex = computed(() => {
    const i = COHORT_BUCKETS.indexOf(this.cohortBucket());
    return i < 0 ? COHORT_BUCKETS.indexOf('year') : i;
  });

  /** Map a granularity-slider change to a bucket and bubble it up. */
  protected onCohortBucket(event: Event): void {
    const index = Number((event.target as HTMLInputElement).value);
    this.cohortBucketChange.emit(COHORT_BUCKETS[index] ?? 'year');
  }

  protected authorFill(index: number): string {
    return AUTHOR_FILLS[index % AUTHOR_FILLS.length];
  }

  protected years(days: number | null): string {
    return days === null ? '—' : (days / DAYS_PER_YEAR).toFixed(1);
  }

  // ───────────────────────── Bus factor / Punch card ─────────────────────────

  /** Contributor leaderboard with per-author bus risk (empty until analysed). */
  protected readonly busBoard = computed<Contributor[]>(() => {
    const knowledge = this.state()?.knowledge;
    return knowledge ? busFactorBoard(knowledge) : [];
  });
  protected readonly busListed = computed(() => this.busBoard().slice(0, MAX_CONTRIBUTORS));
  protected readonly busExtra = computed(() =>
    Math.max(0, this.busBoard().length - MAX_CONTRIBUTORS),
  );

  /** Ids of the contributors toggled as "departed" for the what-if simulation. */
  private readonly departed = signal<ReadonlySet<string>>(new Set());
  protected departedCount(): number {
    return this.departed().size;
  }
  protected isDeparted(id: string): boolean {
    return this.departed().has(id);
  }
  protected toggleDeparted(id: string): void {
    const next = new Set(this.departed());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.departed.set(next);
  }
  protected clearDeparted(): void {
    this.departed.set(new Set());
  }

  /** The departure simulation for the current selection, or null until analysed. */
  protected readonly departure = computed(() => {
    const knowledge = this.state()?.knowledge;
    return knowledge ? simulateDeparture(knowledge, this.departed()) : null;
  });
  protected readonly newlyOrphanedTop = computed(() =>
    (this.departure()?.newlyOrphanedPaths ?? []).slice(0, 12),
  );

  /** Lines alive today by author id — populated only when a survival report exists. */
  protected readonly aliveByAuthor = computed(
    () => new Map(this.report()?.authors.map(({ id, lines }) => [id, lines])),
  );

  /** Commit punch card from the walked commit timestamps. */
  protected readonly punch = computed<PunchCard>(() => punchCard(this.commitTimes()));
  /** Which axes the punch card shows: weekday × hour, month × weekday, or year × weekday. */
  protected readonly punchMode = signal<'hour' | 'month' | 'year'>('hour');
  /** The coarser year × month histogram, for the toggle's "year" mode. */
  protected readonly punchYear = computed(() => yearMonth(this.commitTimes()));
  /** The seasonal month × weekday histogram, for the toggle's "month" mode. */
  protected readonly punchMonth = computed(() => monthWeekday(this.commitTimes()));
  /** Work-rhythm headline (peak slot, off-hours/weekend share, active span). */
  protected readonly insights = computed(() => punchInsights(this.punch()));
  /**
   * Whether every walked commit time is written in UTC (`Z` or `+00:00`).
   * Hosts such as GitHub drop the author's zone, so the card's hours are then
   * UTC hours, not the authors' local working hours, and the header says so.
   */
  protected readonly punchInUtc = computed(() => {
    const times = this.commitTimes();
    return times.length > 0 && times.every((time) => /(?:Z|[+-]00:?00)$/i.test(time.trim()));
  });

  /**
   * The punch card as a labelled grid with marginals — one shape for every
   * mode, so a single template renders weekday × hour, month × weekday and
   * year × month. Weekday columns are laid out Monday-first.
   */
  protected readonly punchView = computed<PunchView>(() => {
    const weekdayColumns = (colTotals: readonly number[], max: number, rows: PunchRow[]) => ({
      rows,
      colAxis: this.punchDays.map((day) => day.label),
      colFull: this.punchDays.map((day) => day.label),
      colTotals,
      max,
      maxRowTotal: Math.max(1, ...rows.map((row) => row.total)),
      maxColTotal: Math.max(1, ...colTotals),
    });

    if (this.punchMode() === 'year') {
      const card = this.punchYear();
      const rows: PunchRow[] = card.years.map((year, index) => ({
        label: String(year),
        cells: card.grid[index], // one count per month, January → December
        total: card.byYear[index],
      }));
      return {
        rows,
        colAxis: MONTH_LABELS,
        colFull: MONTH_LABELS,
        colTotals: card.byMonth,
        max: card.max,
        maxRowTotal: Math.max(1, ...card.byYear),
        maxColTotal: Math.max(1, ...card.byMonth),
      };
    }
    if (this.punchMode() === 'month') {
      const card = this.punchMonth();
      const rows: PunchRow[] = MONTH_LABELS.map((label, month) => ({
        label,
        cells: this.punchDays.map((day) => card.grid[month][day.idx]),
        total: card.byMonth[month],
      }));
      return weekdayColumns(
        this.punchDays.map((day) => card.byWeekday[day.idx]),
        card.max,
        rows,
      );
    }
    const card = this.punch();
    const rows: PunchRow[] = this.punchDays.map((day) => ({
      label: day.label,
      cells: card.grid[day.idx],
      total: card.byDay[day.idx],
    }));
    return {
      rows,
      colAxis: this.hours.map((hour) => (hour % 6 === 0 ? String(hour) : '')),
      colFull: this.hours.map((hour) => `${hour}:00`),
      colTotals: card.byHour,
      max: card.max,
      maxRowTotal: Math.max(1, ...card.byDay),
      maxColTotal: Math.max(1, ...card.byHour),
    };
  });

  /** Strong couplings between files far apart in the tree (shown in Coupling). */
  protected readonly surprising = computed<SurprisingPair[]>(() =>
    surprisingCouplings(this.state()?.result.pairs ?? [], { limit: 8 }),
  );

  protected readonly hours = Array.from({ length: 24 }, (_, hour) => hour);
  /** Weekday rows, Monday first (Sunday is `getUTCDay` 0). */
  protected readonly punchDays = [
    { label: 'Mon', idx: 1 },
    { label: 'Tue', idx: 2 },
    { label: 'Wed', idx: 3 },
    { label: 'Thu', idx: 4 },
    { label: 'Fri', idx: 5 },
    { label: 'Sat', idx: 6 },
    { label: 'Sun', idx: 0 },
  ] as const;

  protected orphanPct(value: number, total: number): number {
    return total > 0 ? Math.round((value / total) * 100) : 0;
  }
  protected barPct(value: number, total: number): number {
    return total > 0 ? (value / total) * 100 : 0;
  }
  /** Heat colour for a punch-card cell (theme-aware empty track, indigo fill). */
  protected punchColor(count: number, max: number): string {
    if (count === 0 || max === 0) return 'var(--color-zinc-800)';
    return `rgba(99, 102, 241, ${(0.2 + 0.8 * (count / max)).toFixed(3)})`;
  }
  /** Marginal-bar length as a percentage of the largest marginal. */
  protected barOf(value: number, max: number): number {
    return max > 0 ? (value / max) * 100 : 0;
  }
  protected weekdayLabel(day: number): string {
    return WEEKDAY_LABELS[day] ?? '';
  }

  // ─────────────────────────── Git Wrapped ───────────────────────────

  private readonly wrappedTrack = viewChild<ElementRef<HTMLElement>>('wrappedTrack');

  /** The year-in-review cards, assembled from the analyses already on hand. */
  protected readonly wrappedCards = computed<WrappedCard[]>(() => {
    const s = this.state();
    if (!s) return [];
    const cards: WrappedCard[] = [];
    const add = (
      key: string,
      title: string,
      value: string,
      caption: string,
      accent: string,
      scope = scopeName(s.history.scope),
    ) =>
      cards.push({
        key,
        title,
        value,
        caption,
        scope,
        accent,
        bg: `linear-gradient(140deg, ${accent}33, #0b0b0f 70%), #09090b`,
      });
    const times = this.commitTimes();
    if (times.length) {
      const { complete, limit } = s.history.scope;
      const caption =
        s.status !== 'ready'
          ? 'read so far'
          : complete
            ? 'in the whole history'
            : s.incomplete || limit === null
              ? 'read before the analysis stopped'
              : 'the most recent ones';
      add('commits', 'Commits', String(times.length), caption, '#818cf8');
    }
    // The contributor who removed the most lines across the analysed history
    // (knowledge.authors is sorted by knowledge, not by lines deleted). Shown
    // only where the provider reports per-file deletions (GitHub today); on
    // providers without that stat every author is 0 and the card is omitted by
    // design rather than falling back to a commit-count card.
    const topEraser = s.knowledge.authors.reduce<(typeof s.knowledge.authors)[number] | null>(
      (best, author) => (!best || author.deletions > best.deletions ? author : best),
      null,
    );
    if (topEraser && topEraser.deletions > 0) {
      add(
        'top-eraser',
        'Top code eliminator',
        topEraser.name,
        `${plural(topEraser.deletions, 'line')} deleted`,
        '#fb7185',
      );
    }
    const busy = busiestDay(times);
    if (busy)
      add(
        'busiest-day',
        'Busiest day',
        busy.date,
        `${plural(busy.count, 'commit')} in a day`,
        '#fbbf24',
      );

    const streak = longestStreak(times);
    if (streak && streak.days > 1) {
      add(
        'streak',
        'Longest streak',
        `${streak.days} days`,
        `${streak.start} → ${streak.end}`,
        '#f472b6',
      );
    }
    const hottest = s.hotspots[0];
    if (hottest) {
      add(
        'hottest',
        'Hottest file',
        this.label(hottest.path),
        `${plural(hottest.metric.revisions, 'change')}, the recent ones weigh most`,
        '#fb923c',
      );
    }
    const ins = this.insights();
    if (ins.hasData) {
      add(
        'rhythm',
        ins.afterHoursShare >= 0.5 ? 'Night owl' : 'Nine to five',
        `${this.pct(ins.afterHoursShare)}% after hours`,
        `busiest ${this.weekdayLabel(ins.peakDay)} ${ins.peakHour}:00`,
        '#22d3ee',
      );
    }
    // A walk that is running or has failed knows only a part of the history.
    const survival = this.survival();
    const report = survival?.status === 'ready' ? survival.report : null;
    if (report && report.aliveLines > 0) {
      // The oldest cohort that still has lines alive at the tip — not just the
      // oldest cohort ever observed (whose lines may all have since died).
      const oldestAlive = report.cohorts.bands.find(
        (band) => (report.cohorts.counts.get(band)?.at(-1) ?? 0) > 0,
      );
      if (oldestAlive) {
        add(
          'oldest',
          'Oldest code alive',
          oldestAlive,
          `${plural(report.aliveLines, 'line')} still live`,
          '#a78bfa',
          'whole history', // the Age walk always reads all of it
        );
      }
    }
    return cards;
  });

  /** Scrolls the card track by roughly one card (the ‹ / › buttons). */
  protected scrollWrapped(direction: number): void {
    const track = this.wrappedTrack()?.nativeElement;
    if (track)
      track.scrollBy({ left: direction * Math.min(track.clientWidth, 260), behavior: 'smooth' });
  }

  /** Renders a card as a 1080² poster PNG and downloads it. */
  protected async exportCard(card: WrappedCard): Promise<void> {
    if (!this.exportsReady()) return;
    try {
      const blob = await svgToPngBlob(wrappedPoster(card, this.repoName()), 1080, 1080, 1);
      const name = [this.repoName(), 'wrapped', card.key, card.scope].map(fileSlug).join('-');
      downloadBlob(`${name}.png`, blob);
    } catch {
      // Rasterization unsupported in this browser — nothing to download.
    }
  }

  protected startSurvival(): void {
    this.tab.set('age');
    this.computeSurvival.emit();
  }

  constructor() {
    // Applying a file filter is a coupling action — show that tab. Keyed on
    // the focused *file*: the state object is republished on every streamed
    // progress update, and reacting to its identity would snap the user back
    // to Coupling every few commits for the whole walk. The first run only
    // records a focus cached from a previous open — reacting to it would
    // override the tab a deep link just asked for.
    let lastFocus = '';
    let firstRun = true;
    effect(() => {
      const file = this.focusPath();
      if (!firstRun && file && file !== lastFocus) this.tab.set('coupling');
      firstRun = false;
      lastFocus = file;
    });
    // The Age tab is local-only; if it's not offered (e.g. after opening a hosted
    // repo), fall back so a hidden tab can't stay selected.
    effect(() => {
      if (!this.survivalAvailable() && this.tab() === 'age') this.tab.set('hotspots');
    });
  }

  private layout(cluster: CoChangeCluster): ClusterGraph {
    const cx = CLUSTER_W / 2;
    const cy = CLUSTER_H / 2 + 6;
    const radius = 78;
    const n = cluster.files.length;
    const pos = new Map<string, { x: number; y: number }>();
    cluster.files.forEach((path, i) => {
      const angle = (2 * Math.PI * i) / n - Math.PI / 2 + CLUSTER_ROTATION;
      pos.set(path, {
        x: n === 1 ? cx : cx + radius * Math.cos(angle),
        y: n === 1 ? cy : cy + radius * Math.sin(angle),
      });
    });
    const nodes = cluster.files.map((path) => ({
      path,
      label: this.label(path),
      ...pos.get(path)!,
    }));
    const edges = cluster.edges.map((edge) => {
      const a = pos.get(edge.a)!;
      const b = pos.get(edge.b)!;
      return {
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        mx: (a.x + b.x) / 2,
        my: (a.y + b.y) / 2,
        // Both width and opacity track the coupling strength, so a strong edge
        // reads as strong even before you read its label.
        width: 1.5 + edge.degree * 5,
        opacity: 0.25 + edge.degree * 0.55,
        support: edge.support,
        degree: edge.degree,
      };
    });
    return { files: n, nodes, edges };
  }

  /**
   * Positions the **linked** developers with a force-directed simulation —
   * people who share no files are left out (listed beneath the graph instead of
   * floating as unconnected dots). Collaborators attract and everyone repels,
   * so teams clump together and whoever bridges them settles between, then the
   * result is scaled to fit the box. Disc size scales with commit count and
   * colour marks the connected component.
   *
   * Selection-aware: the rendered set is the most-active slice plus, when a
   * developer is selected, that developer and their collaborators — so drilling
   * into someone past the cap still shows a real neighbourhood rather than
   * dimming the graph to nothing. The selected developer's own ties are drawn
   * even past the global edge cap.
   */
  private layoutTeam(graph: TeamGraph, selectedId: string | null, weight: number): TeamLayout {
    // Only people with collaboration links belong in the graph; the rest are
    // listed beneath it, so they never appear as unconnected dots.
    const linked = graph.developers.filter((d) => d.collaborators > 0);
    if (linked.length === 0) return { nodes: [], edges: [] };

    const renderedIds = new Set(linked.slice(0, MAX_DEVELOPERS).map((d) => d.id));
    if (selectedId) {
      // Force the selection in only when it has links (a silo is never drawn);
      // its collaborators are linked by definition. Pass the slider weight so
      // the rendered neighbourhood matches the collaborator panel's order.
      if (graph.developers.find((d) => d.id === selectedId)?.collaborators) {
        renderedIds.add(selectedId);
      }
      for (const mate of collaboratorsOf(graph, selectedId, MAX_DEVELOPERS, weight))
        renderedIds.add(mate.id);
    }
    const rendered = graph.developers.filter((d) => renderedIds.has(d.id));

    const componentOf = new Map<string, number>();
    graph.components.forEach((members, index) => {
      for (const id of members) componentOf.set(id, index);
    });

    const order = [...rendered].sort(
      (a, b) =>
        (componentOf.get(a.id) ?? 0) - (componentOf.get(b.id) ?? 0) ||
        b.collaborators - a.collaborators ||
        b.commits - a.commits ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    );

    const maxCommits = Math.max(...order.map((d) => d.commits), 1);

    // Tie strength is blended toward recent collaboration by the slider weight;
    // it drives the layout pull, the drawn edges, and which survive the cap.
    const strengthOf = (edge: Collaboration): number =>
      blendStrength(edge.strength, edge.temporalStrength, weight);

    // Run the simulation over the real ties (all of them, not just the drawn
    // subset) for a faithful shape, then scale the result to fit the box.
    const renderedSet = new Set(order.map((d) => d.id));
    const simEdges: ForceEdge[] = graph.collaborations
      .filter((edge) => renderedSet.has(edge.a) && renderedSet.has(edge.b))
      .map((edge) => ({ a: edge.a, b: edge.b, weight: strengthOf(edge) }));
    const raw = forceLayout(
      order.map((d) => d.id),
      simEdges,
      { attraction: TEAM_ATTRACTION },
    );
    const place = fitToBox(raw.values(), TEAM_W, TEAM_H, TEAM_MARGIN);

    const pos = new Map<string, Point>();
    const nodes: TeamNode[] = order.map((dev) => {
      const point = place(raw.get(dev.id)!);
      pos.set(dev.id, point);
      const r = 6 + 12 * Math.sqrt(dev.commits / maxCommits);
      const component = componentOf.get(dev.id) ?? 0;
      return {
        id: dev.id,
        name: dev.name,
        label: shortName(dev.name),
        x: point.x,
        y: point.y,
        r,
        // The label sits centred just below each disc.
        lx: point.x,
        ly: point.y + r + 22,
        anchor: 'middle',
        fill: SERIES_COLORS[component % SERIES_COLORS.length],
        commits: dev.commits,
        files: dev.files,
        collaborators: dev.collaborators,
      };
    });

    // Draw the selected developer's ties first so they survive the cap, then
    // fill with the strongest remaining ties (by blended strength) between
    // rendered nodes. Every rendered tie keeps a (faint) line — a faded tie is
    // de-emphasised by opacity/width, never removed.
    const incident: TeamEdge[] = [];
    const rest: TeamEdge[] = [];
    for (const edge of graph.collaborations) {
      const a = pos.get(edge.a);
      const b = pos.get(edge.b);
      if (!a || !b) continue; // an endpoint sits beyond the rendered set
      const strength = strengthOf(edge);
      const line: TeamEdge = {
        a: edge.a,
        b: edge.b,
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        width: 1.2 + 5 * strength,
        strength,
      };
      if (selectedId && (edge.a === selectedId || edge.b === selectedId)) incident.push(line);
      else rest.push(line);
    }
    rest.sort((x, y) => y.strength - x.strength);
    const edges = incident;
    for (const line of rest) {
      if (edges.length >= MAX_TEAM_EDGES) break;
      edges.push(line);
    }
    return { nodes, edges };
  }

  /** Dim every node outside the selected developer's neighbourhood. */
  protected nodeOpacity(node: TeamNode): number {
    if (!this.selected()) return 1;
    return this.highlighted().has(node.id) ? 1 : 0.2;
  }

  /** A selection lights up its own ties; otherwise opacity tracks strength. */
  protected edgeOpacity(edge: TeamEdge): number {
    const id = this.selected();
    if (id) return edge.a === id || edge.b === id ? 0.85 : 0.08;
    // Every tie stays visible; strength only varies how strongly it reads.
    return 0.32 + 0.45 * edge.strength;
  }

  protected nodeTitle(node: TeamNode): string {
    const mates = plural(node.collaborators, 'collaborator');
    return `${node.name} — ${plural(node.commits, 'commit')}, ${plural(node.files, 'file')}, ${mates}`;
  }

  protected fillFor(id: string): string {
    return this.fillById().get(id) ?? SILO_FILL;
  }

  /** The display name for a developer identity — for the silo chips. */
  protected displayName(id: string): string {
    return this.nameById().get(id) ?? id;
  }

  /**
   * A collaborator's tie strength as a label, blended at the active slider
   * weight: `13%`, or `<1%` for a real-but-tiny tie (so a shared-file
   * collaboration never reads as a flat `0%`), or `0%` only when truly nil.
   */
  protected tieLabel(mate: Collaborator): string {
    return percent(blendStrength(mate.strength, mate.temporalStrength, this.temporalWeight()));
  }

  /** Selects a developer, or clears the selection when they are clicked again. */
  protected toggleDeveloper(id: string): void {
    this.selectedDev.update((current) => (current === id ? null : id));
  }

  protected clearDeveloper(): void {
    this.selectedDev.set(null);
  }

  protected onTemporalWeight(event: Event): void {
    this.temporalWeight.set(Number((event.target as HTMLInputElement).value) / 100);
  }

  /** The two handles can't cross: each clamps against the other. */
  protected onMinClusterSize(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.minClusterSize.set(Math.min(value, this.maxClusterSize()));
  }

  protected onMaxClusterSize(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    this.maxClusterSize.set(Math.max(value, this.minClusterSize()));
  }

  protected fill(hot: Hotspot): string {
    return heatColor(hot.metric.score, HEAT_THRESHOLDS);
  }

  protected riskFill(risk: KnowledgeRisk): string {
    return heatColor(risk.orphanedShare, RISK_THRESHOLDS);
  }

  /** Bar colour for a knowledge holder: heat by how departed they are. */
  protected holderFill(author: AuthorPresence): string {
    return heatColor(author.departed, RISK_THRESHOLDS);
  }

  /** A holder's share of the repo's authored knowledge, 0..1. */
  protected holderShare(author: AuthorPresence): number {
    return author.knowledge / this.totalKnowledge();
  }

  /**
   * Importance-bar width (%) for a row: the file's riskScore (size ×
   * orphanedShare — the list's sort key) relative to the riskiest file shown, so
   * the bars shrink down the list and the ordering is visible. A small floor
   * keeps a non-zero risk from rendering as nothing.
   */
  protected riskBar(risk: KnowledgeRisk): number {
    const max = this.maxRisk();
    if (max <= 0 || risk.riskScore <= 0) return 0;
    return Math.max(3, (risk.riskScore / max) * 100);
  }

  /** Toggle the cross-highlight selection for a file (click the same one again to clear). */
  protected toggleRisk(path: string): void {
    this.selectedRisk.update((cur) => (cur === path ? null : path));
  }

  /** Select from a quadrant bubble, then bring its list row into view. */
  protected selectFromChart(path: string): void {
    this.toggleRisk(path);
    if (this.selectedRisk() === path) this.scrollRowIntoView(path);
  }

  /** Best-effort scroll of a file's list row into view (no-op without layout, e.g. jsdom). */
  private scrollRowIntoView(path: string): void {
    const rows = this.host.nativeElement.querySelectorAll<HTMLElement>('[data-risk-path]');
    const row = Array.from(rows).find((el) => el.dataset['riskPath'] === path);
    try {
      row?.scrollIntoView({ block: 'nearest' });
    } catch {
      // Layout-less environments don't implement scrollIntoView; the highlight still applies.
    }
  }

  /** Left edge of the hover tooltip — placed beside the bubble, flipped/clamped to stay in view. */
  protected tipX(p: QuadrantPoint): number {
    const right = p.cx + p.r + 16;
    if (right + QUAD_TIP_W <= TREEMAP_W) return right;
    return Math.max(0, p.cx - p.r - 16 - QUAD_TIP_W);
  }

  /** Top edge of the hover tooltip — centred on the bubble, clamped to stay in view. */
  protected tipY(p: QuadrantPoint): number {
    return Math.max(0, Math.min(TREEMAP_H - QUAD_TIP_H, p.cy - QUAD_TIP_H / 2));
  }

  /** Human-readable size for the hover tooltip. */
  protected sizeOf(bytes: number): string {
    return formatBytes(bytes);
  }

  /** "bus factor N · Expert (gone)" summary line for the hover tooltip. */
  protected expertLine(file: KnowledgeRisk): string {
    const bus = `bus factor ${file.busFactor}`;
    const ex = file.primaryExpert;
    return ex ? `${bus} · ${ex.name}${ex.active ? '' : ' (gone)'}` : bus;
  }

  protected onMaxFileSize(event: Event): void {
    this.maxFileSizePct.set(Number((event.target as HTMLInputElement).value));
  }

  /** Readout for the size filter: the upper bound, or "All sizes" when off. */
  protected sizeLabel(): string {
    return this.maxFileSizePct() >= 100 ? 'All sizes' : '≤ ' + formatBytes(this.maxFileBytes());
  }

  protected score(hot: Hotspot): string {
    return hot.metric.score.toFixed(1);
  }

  protected pct(fraction: number): number {
    return Math.round(fraction * 100);
  }

  // ───────────────────────────── Exports ─────────────────────────────

  /**
   * Download formats offered for the active tab: the data tabs export their
   * table as CSV/JSON; the Age tab exports the survival report as a PNG of its
   * charts, or JSON.
   */
  protected readonly exportFormats = computed<readonly ('csv' | 'json' | 'png')[]>(() => {
    if (this.tab() === 'age') return this.report()?.trackedLines ? ['png', 'json'] : [];
    return this.hasTabData() ? ['csv', 'json'] : [];
  });

  /** True while the active tab's walk is still streaming results. */
  protected readonly analysisRunning = computed(() => {
    if (this.tab() === 'age') {
      const status = this.survival()?.status;
      return status === 'reading' || status === 'computing';
    }
    return this.shown()?.status === 'computing';
  });

  /**
   * Exports unlock only once the walk completes — a mid-walk snapshot looks
   * self-consistent but can differ enormously from the finished figures.
   */
  protected readonly exportsReady = computed(() => {
    if (this.tab() === 'age') return this.survival()?.status === 'ready';
    return this.shown()?.status === 'ready';
  });

  /** Whether the active data tab has rows worth exporting. */
  private readonly hasTabData = computed(() => {
    if (this.tab() === 'coupling' && this.focus()) return this.focusRelated().length > 0;
    const s = this.state();
    if (!s) return false;
    switch (this.tab()) {
      case 'hotspots':
        return s.hotspots.length > 0;
      case 'coupling':
        // The Modules view has its own table — exportable even when no file
        // pair cleared minSupport.
        return this.granularity() === 'modules'
          ? this.moduleResult().pairs.length > 0
          : s.result.pairs.length > 0;
      case 'team':
        return s.teamGraph.developers.length > 0;
      case 'knowledge':
        return s.knowledge.files.length > 0;
      case 'busfactor':
        return s.knowledge.authors.length > 0;
      case 'wrapped':
        return this.punch().total > 0;
      default:
        return false;
    }
  });

  protected exportHint(format: 'csv' | 'json' | 'png'): string {
    const shown = this.shown();
    const what = shown ? `${this.tab()} table` : 'survival report';
    const scope = shown ? scopeName(shown.history.scope) : 'whole history';
    return `Download the ${what} as ${format.toUpperCase()} (${scope})`;
  }

  /** Saves the active tab's data in the chosen format. */
  protected exportCurrent(format: 'csv' | 'json' | 'png'): void {
    if (!this.exportsReady()) return;
    const repo = fileSlug(this.repoName());
    if (this.tab() === 'age') {
      const report = this.report();
      const walk = this.survival();
      if (!report || !walk) return;
      const name = `${repo}-code-survival-whole-history`;
      if (format === 'png') {
        void this.exportSurvivalPng(name);
      } else {
        const scope = { commits: walk.read, mainlineCommits: walk.total, complete: true };
        const json = toJson({ scope, ...survivalJson(report, this.cohortBucket()) });
        downloadText(`${name}.json`, JSON_MIME, json);
      }
      return;
    }
    const dataset = this.tabDataset();
    const shown = this.shown();
    if (!dataset || !shown) return;
    const { scope } = shown.history;
    // The file name states what the figures cover: a CSV has no room for it.
    const modules = this.tab() === 'coupling' && !scope.focus && this.granularity() === 'modules';
    const name = [
      repo,
      this.tab(),
      ...(modules ? ['modules'] : []),
      ...(scope.focus ? [fileSlug(scope.focus.slice(-MAX_FILE_NAME_PATH))] : []),
      scopeSlug(scope),
    ].join('-');
    if (format === 'csv') {
      downloadText(`${name}.csv`, CSV_MIME, toCsv(dataset.headers, dataset.rows));
    } else {
      downloadText(`${name}.json`, JSON_MIME, toJson({ scope, ...dataset.json }));
    }
  }

  /** Rasterizes the Age tab's three SVG charts into one PNG and downloads it. */
  private async exportSurvivalPng(name: string): Promise<void> {
    const svgs = Array.from(
      this.host.nativeElement.querySelectorAll<SVGSVGElement>('svg[data-chart-title]'),
    );
    if (svgs.length === 0) return;
    const fragments = svgs.map((svg) => {
      const box = (svg.getAttribute('viewBox') ?? '0 0 100 100')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      return {
        title: svg.getAttribute('data-chart-title') ?? undefined,
        viewBoxW: box[2] || 100,
        viewBoxH: box[3] || 100,
        inner: svg.innerHTML,
      };
    });
    const scope = this.survivalScope()
      .map(({ text }) => text)
      .join(' · ');
    const header = `${this.repoName()} · code survival · ${scope}`;
    const { markup, width, height } = composeStackedSvg(fragments, { header });
    try {
      downloadBlob(`${name}.png`, await svgToPngBlob(markup, width, height, 2));
    } catch {
      // Rasterization unsupported in this browser — nothing to download.
    }
  }

  /** CSV header + rows and the JSON payload for the active data tab, or null. */
  private tabDataset(): { headers: string[]; rows: unknown[][]; json: object } | null {
    if (this.tab() === 'coupling') {
      const f = this.focus();
      if (f) {
        // Export what the focused screen shows — its partner files, not the
        // overview pairs behind it. Uncapped: the file carries the full list.
        const related = relatedFiles(f.result, this.focusPath(), Infinity);
        if (!related.length) return null;
        return {
          headers: ['file', 'coChanges', 'confidence'],
          rows: related.map((r) => [r.path, r.support, round(r.confidence, 4)]),
          json: {
            related: related.map((r) => ({
              file: r.path,
              coChanges: r.support,
              confidence: round(r.confidence, 4),
            })),
          },
        };
      }
    }
    const s = this.state();
    if (!s) return null;
    switch (this.tab()) {
      case 'hotspots': {
        if (!s.hotspots.length) return null;
        return {
          headers: [
            'path',
            'score',
            'revisions',
            'authors',
            'lastChange',
            'firstChange',
            'sizeBytes',
          ],
          rows: s.hotspots.map((h) => [
            h.path,
            round(h.metric.score),
            h.metric.revisions,
            h.metric.authors,
            h.metric.lastChange ?? '',
            h.metric.firstChange ?? '',
            h.size,
          ]),
          json: {
            hotspots: s.hotspots.map((h) => ({
              path: h.path,
              score: round(h.metric.score),
              revisions: h.metric.revisions,
              authors: h.metric.authors,
              lastChange: h.metric.lastChange,
              firstChange: h.metric.firstChange,
              sizeBytes: h.size,
            })),
          },
        };
      }
      case 'coupling': {
        // Export what the screen shows: folder pairs in Modules, file pairs
        // otherwise.
        if (this.granularity() === 'modules') {
          const modules = this.moduleResult();
          if (!modules.pairs.length) return null;
          return {
            headers: ['moduleA', 'moduleB', 'coChanges', 'degree'],
            rows: modules.pairs.map((p) => [p.a, p.b, p.support, round(p.degree, 4)]),
            json: {
              modulePairs: modules.pairs.map((p) => ({
                moduleA: p.a,
                moduleB: p.b,
                coChanges: p.support,
                degree: round(p.degree, 4),
              })),
            },
          };
        }
        const pairs = s.result.pairs;
        if (!pairs.length) return null;
        return {
          headers: ['fileA', 'fileB', 'coChanges', 'degree'],
          rows: pairs.map((p) => [p.a, p.b, p.support, round(p.degree, 4)]),
          json: {
            pairs: pairs.map((p) => ({
              fileA: p.a,
              fileB: p.b,
              coChanges: p.support,
              degree: round(p.degree, 4),
            })),
          },
        };
      }
      case 'team': {
        const g = s.teamGraph;
        if (!g.developers.length) return null;
        const nameById = new Map(g.developers.map((d) => [d.id, d.name]));
        const named = (id: string): string => nameById.get(id) ?? id;
        return {
          headers: ['developerA', 'developerB', 'sharedFiles', 'strength', 'temporalStrength'],
          rows: g.collaborations.map((c) => [
            named(c.a),
            named(c.b),
            c.sharedFiles,
            round(c.strength, 4),
            round(c.temporalStrength, 4),
          ]),
          json: {
            developers: g.developers.map((d) => ({
              id: d.id,
              name: d.name,
              commits: d.commits,
              files: d.files,
              collaborators: d.collaborators,
            })),
            collaborations: g.collaborations.map((c) => ({
              a: named(c.a),
              b: named(c.b),
              sharedFiles: c.sharedFiles,
              strength: round(c.strength, 4),
              temporalStrength: round(c.temporalStrength, 4),
            })),
            silos: g.silos.map(named),
          },
        };
      }
      case 'knowledge': {
        const k = s.knowledge;
        if (!k.files.length) return null;
        return {
          headers: [
            'path',
            'orphanedShare',
            'riskScore',
            'sizeBytes',
            'primaryExpert',
            'primaryExpertLastActive',
            'busFactor',
          ],
          rows: k.files.map((f) => [
            f.path,
            round(f.orphanedShare, 4),
            round(f.riskScore),
            f.size,
            f.primaryExpert?.name ?? '',
            f.primaryExpert?.lastActiveAt ?? '',
            f.busFactor,
          ]),
          json: {
            authors: k.authors.map((a) => ({
              name: a.name,
              commits: a.commits,
              knowledge: round(a.knowledge),
              lastActiveAt: a.lastActiveAt,
              active: a.active,
            })),
            files: k.files.map((f) => ({
              path: f.path,
              orphanedShare: round(f.orphanedShare, 4),
              riskScore: round(f.riskScore),
              sizeBytes: f.size,
              primaryExpert: f.primaryExpert?.name ?? null,
              primaryExpertLastActive: f.primaryExpert?.lastActiveAt ?? null,
              busFactor: f.busFactor,
            })),
          },
        };
      }
      case 'busfactor': {
        const board = this.busBoard();
        if (!board.length) return null;
        return {
          headers: [
            'contributor',
            'commits',
            'knowledge',
            'filesOwned',
            'busRisk',
            'active',
            'lastActiveAt',
          ],
          rows: board.map((c) => [
            c.name,
            c.commits,
            round(c.knowledge),
            c.filesOwned,
            c.busRisk,
            c.active,
            c.lastActiveAt ?? '',
          ]),
          json: {
            contributors: board.map((c) => ({
              name: c.name,
              commits: c.commits,
              knowledge: round(c.knowledge),
              filesOwned: c.filesOwned,
              busRisk: c.busRisk,
              active: c.active,
              lastActiveAt: c.lastActiveAt,
            })),
          },
        };
      }
      case 'wrapped': {
        const card = this.punch();
        if (card.total === 0) return null;
        const rows: unknown[][] = [];
        for (const day of this.punchDays) {
          for (const hour of this.hours) {
            const count = card.grid[day.idx][hour];
            if (count > 0) rows.push([day.label, hour, count]);
          }
        }
        return {
          headers: ['weekday', 'hour', 'commits'],
          rows,
          json: {
            total: card.total,
            max: card.max,
            byDay: card.byDay,
            byHour: card.byHour,
            grid: card.grid,
          },
        };
      }
      default:
        return null;
    }
  }

  protected label(path: string): string {
    return this.labels().get(path) ?? path.slice(path.lastIndexOf('/') + 1);
  }

  /** The top file pairs that make two modules couple — the tangible "why". */
  protected driversFor(moduleA: string, moduleB: string): readonly CoChangePair[] {
    const key = moduleA < moduleB ? moduleA + '\n' + moduleB : moduleB + '\n' + moduleA;
    return (this.moduleDrivers().get(key) ?? []).slice(0, MODULE_DRIVERS_SHOWN);
  }

  /** A module is a folder path; the repository root reads as "(root)". */
  protected moduleLabel(module: string): string {
    return module === '' ? '(root)' : module;
  }

  /**
   * A cluster-graph node label trimmed to fit the small graph (with a middle
   * ellipsis so both the start and the filename stay visible); the full path is
   * still in the node's `<title>` and one click away via "filter by file".
   */
  protected nodeLabel(label: string): string {
    const max = 24;
    if (label.length <= max) return label;
    const keep = max - 1;
    const head = Math.ceil(keep / 2);
    return label.slice(0, head) + '…' + label.slice(label.length - (keep - head));
  }

  protected when(iso: string): string {
    return relativeTime(iso);
  }
}

/**
 * A compact node label for a developer: the local part of an email or the
 * first name, capped so it doesn't crowd the graph (the full name is in the
 * node's tooltip and the lists).
 */
function shortName(name: string): string {
  const at = name.indexOf('@');
  const base = (at > 0 ? name.slice(0, at) : name).trim();
  const first = base.split(/\s+/)[0] || base;
  return first.length > 14 ? first.slice(0, 13) + '…' : first;
}

/**
 * Builds a mapper that scales the simulation's arbitrary coordinates uniformly
 * into a `width`×`height` box (centred, with `margin` to spare for discs and
 * labels), preserving the layout's aspect.
 */
function fitToBox(
  points: Iterable<Point>,
  width: number,
  height: number,
  margin: number,
): (p: Point) => Point {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const scale = Math.min((width - 2 * margin) / spanX, (height - 2 * margin) / spanY);
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  return (p) => ({ x: width / 2 + (p.x - midX) * scale, y: height / 2 + (p.y - midY) * scale });
}
