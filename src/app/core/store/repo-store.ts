import { Injectable, computed, inject, signal } from '@angular/core';

import { GitProvider, ProviderRegistry, RepoWebLinks } from '../git/git-provider';
import { normalizeInstanceHost } from '../git/host-url';
import { AnalysisRunner } from './analysis-runner';
import {
  CommitFileChange,
  CommitInfo,
  FileState,
  RepoFile,
  RepoLoadPhase,
  RepoMetadata,
  RepoProviderError,
  RepoSlug,
  TreeEntry,
  toRepoProviderError,
} from '../models';
import { AggregateResult, aggregateInsights } from '../util/analysis';
import { CoChangeResult, RelatedFile, relatedFiles } from '../util/co-change';
import { FileDiff, computeFileDiff, diffLines, lineSimilarity, splitLines } from '../util/diff';
import { Forecast } from '../util/forecast';
import {
  EMPTY_HISTORY,
  HistoryContext,
  HistoryDataset,
  HistoryWalk,
  WalkedCommit,
  buildHistory,
  isRemoval,
  missingFiles,
  renamedFrom,
} from '../util/history-dataset';
import { FileMetric, Hotspot, computeFileMetric } from '../util/hotspots';
import { AuthorIndex, resolveAuthors } from '../util/identity';
import { isGeneratedFile } from '../util/ignore';
import { KnowledgeModel } from '../util/knowledge';
import {
  LineRange,
  changeRegions,
  followRange,
  movedLinePairs,
  regionTouchesRange,
} from '../util/line-range';
import { EMPTY_MAILMAP, Mailmap } from '../util/mailmap';
import {
  FileBlame,
  FileRisk,
  OwnershipSummary,
  computeOwnershipRisk,
  selectOwnershipFiles,
  summarizeOwnership,
} from '../util/ownership';
import { applyPatch, parsePatch, patchStatsMatch } from '../util/patch';
import { plural } from '../util/plural';
import { prefetched } from '../util/prefetch';
import { findBlockOrigin, fuzzyLineSimilarity } from '../util/similarity';
import {
  CohortBucket,
  LineLifetime,
  SurvivalReport,
  authorShares,
  cohortStackFor,
  summarizeSurvival,
} from '../util/survival';
import { TeamGraph } from '../util/team-graph';
import { ancestorsOf, buildTree } from '../util/tree';
import { HistoryLoader, PathHistory } from './history-loader';
import { RecentRepos } from './recent-repos';

const HISTORY_PAGE_SIZE = 30;
/**
 * How many commits of a file are searched unasked for the one that made the
 * version on screen. On a host, every {@link HISTORY_PAGE_SIZE} of them take a request.
 */
const SEARCHED_COMMITS = 150;
/**
 * Page size for the bulk analysis walks (co-change, survival), which page
 * with their own local counters. Every hosted provider accepts 100, so a
 * full-history walk spends a third of the round trips (and rate budget) the
 * UI page size would. The History panel keeps {@link HISTORY_PAGE_SIZE} —
 * its page numbers are cached and continued across loads.
 */
const WALK_PAGE_SIZE = 100;
/**
 * Commits of a local repository read for their authors alone (see
 * `readLocalAuthors`), at 0.1 to 0.2 ms each.
 */
const LOCAL_AUTHOR_COMMITS = 2000;
/**
 * Commits fetched per branch page for the Branch Explorer graph — one request
 * per page, so the initial graph costs a single request and every "load older"
 * or added branch costs one more per branch.
 */
export const GRAPH_PAGE_SIZE = 100;
/**
 * Commits sized per "commit sizes" run of the Branch Explorer — one request
 * per commit not already in the shared per-sha cache, so the fill levels are
 * opt-in on hosted repositories (like the Insights walks, which share the
 * same cache — a repo analysed there sizes its graph for free).
 */
export const GRAPH_SIZE_CAP = 100;
/** Files the creating commit deleted that get a content comparison. */
const RENAME_DELETED_CAP = 8;
/** Files compared per hunk-origin search, by scope. */
const ORIGIN_COMMIT_CAP = 20;
const ORIGIN_SNAPSHOT_CAP = 30;
/** Hunk-origin candidates kept after ranking. */
const ORIGIN_RESULT_CAP = 8;
/** Files blamed for a per-folder ownership summary (it is request-heavy). */
export const FOLDER_OWNERSHIP_CAP = 30;
/** Files blamed concurrently for the folder ownership scan (each blame is independent). */
const FOLDER_OWNERSHIP_CONCURRENCY = 6;

/** Recent commits walked for the co-change analysis (one request per commit). */
export const CO_CHANGE_COMMIT_CAP = 75;
/** Per-commit changed-file fetches kept in flight at once during the co-change walk. */
const CO_CHANGE_PREFETCH = 12;

/** Safety cap for a single file's full-history co-change walk. */
export const FILE_COCHANGE_COMMIT_CAP = 400;
/** Requests a walk may spend on finding files that are gone today. */
const MISSING_FILE_REQUESTS = 24;
/** Commits considered per such file; the last one that touched it is usually enough. */
const MISSING_FILE_COMMITS = 5;

/** The empty aggregation used for the synchronous first 'computing' frame. */
const EMPTY_AGGREGATE: AggregateResult = aggregateInsights({
  history: EMPTY_HISTORY,
  sizes: new Map(),
});
/** Commit file-lists kept in flight at once during the survival walk (overlaps the requests). */
const SURVIVAL_PREFETCH = 12;
/** Minimum gap between two steps the survival walk shows. */
const SURVIVAL_PUBLISH_MS = 600;
/** The walk goes on for this many times as long as its last report took: that is O(lines). */
const SURVIVAL_REPORT_PAUSE = 10;
/** Cap on removed×added pairs the survival walk will similarity-test for renames per commit. */
const SURVIVAL_RENAME_PAIR_LIMIT = 200;
/** Minimum content similarity (0..1) to treat an unflagged remove+add as a rename. */
const SURVIVAL_RENAME_SIMILARITY = 0.5;

/** Why blame or a trace ends before the lines do. */
const TOO_LARGE = 'An older version of this file is too large to be read here.';

/** Walk steps between yields to the renderer (see {@link yieldToBrowser}). */
const WALK_YIELD_EVERY = 16;

/**
 * Hands control back to the event loop. The blame/trace walks pause only at
 * `await`s — and when every version is already cached (a local repo, or a
 * re-walk after paging) those resolve as microtasks, so the whole walk runs
 * as one unbroken block and none of its streamed progress ever paints. A
 * macrotask every few steps keeps the tab responsive.
 */
const yieldToBrowser = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

/** Async state of the repository's branch list (behind the branch selector). */
export type BranchesState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      /** Branch names, sorted alphabetically. */
      readonly names: readonly string[];
      /** True when the repository holds more branches than the provider cap. */
      readonly truncated: boolean;
    }
  | { readonly status: 'error'; readonly message: string };

/**
 * Async state of the Branch Explorer's commit graph: a window of recent
 * commits per loaded branch, merged into one DAG by sha. `loading-more` keeps
 * the current graph on screen while another branch or an older page arrives.
 */
export type BranchGraphState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'loading-more' | 'ready';
      /** Loaded commits across every loaded branch, deduped by sha. */
      readonly commits: readonly CommitInfo[];
      /** Loaded branch tips in load order (the viewed ref first): name → head sha. */
      readonly heads: ReadonlyMap<string, string>;
      /** True when at least one loaded branch has older commits to page in. */
      readonly hasMore: boolean;
      /**
       * True when the provider's bulk listing did not report commit parents
       * (Azure DevOps) — the graph shows dots without connections until
       * {@link RepoStore.resolveGraphParents} fetches them one commit at a time.
       */
      readonly parentsMissing?: boolean;
      /** A partial failure (e.g. one branch failed); the graph stays usable. */
      readonly message?: string;
    }
  | { readonly status: 'error'; readonly message: string };

/** How much one commit changed — the Branch Explorer's dot fill level. */
export interface CommitSizeStats {
  /** Lines added, when the provider reports line stats (GitHub does). */
  readonly additions: number;
  /** Lines removed, when the provider reports line stats. */
  readonly deletions: number;
  /** Files the commit touched — every provider reports this. */
  readonly files: number;
}

/**
 * Async state of the Branch Explorer's per-commit change sizes. Stats stream
 * into `sizes` as the per-commit fetches land; the map survives later runs
 * (paging in older commits sizes only what is still missing).
 */
export interface GraphSizesState {
  readonly status: 'sizing' | 'ready';
  /** Stats by commit sha, streaming in while sizing. */
  readonly sizes: ReadonlyMap<string, CommitSizeStats>;
  /** Commits fetched so far / to fetch in this run. */
  readonly scanned: number;
  readonly total: number;
  /** True when this run left eligible commits unsized (the per-run cap). */
  readonly capped: boolean;
  /** A failure that stopped the run early; fetched sizes stay usable. */
  readonly message?: string;
}

/** Async state of the Branch Explorer's tag chips. */
export type GraphTagsState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      /** Tag names by the sha of the commit they point at. */
      readonly bySha: ReadonlyMap<string, readonly string[]>;
      /** True when the repository holds more tags than the listing cap. */
      readonly truncated: boolean;
    }
  | { readonly status: 'error'; readonly message: string };

/** Async state of one commit's changed-file list (the detail bar's Files). */
export type CommitFilesState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly files: readonly CommitFileChange[] }
  | { readonly status: 'error'; readonly message: string };

/** Async state of the changes view for one `<commit, path>` pair. */
export type DiffState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly diff: FileDiff;
      readonly commit: CommitInfo;
      /** Parent commit the diff is against; null for a root commit. */
      readonly baseSha: string | null;
      /** Path that supplied the old side; null when the old side is empty. */
      readonly basePath: string | null;
      /** Path that supplied the new side; null when the commit deleted it. */
      readonly headPath: string | null;
    }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'error'; readonly message: string };

/**
 * Who introduced a line: a commit (with the line's position in the file as
 * of that commit — the hook for hunk-targeted time travel), `'older'` (a
 * commit further back than blame has gone) or null (not known, or not yet).
 */
export type BlameOwner = { readonly commit: CommitInfo; readonly line: number } | 'older' | null;

/** A possible predecessor of a file whose recorded history ended. */
export interface RenameCandidate {
  readonly path: string;
  /** Blob sha of the candidate at the parent commit. */
  readonly sha: string;
  readonly size?: number;
  /** 0..1 — how likely this is the same file under an earlier name. */
  readonly confidence: number;
  readonly reasons: readonly (
    | 'github-rename'
    | 'deleted-in-commit'
    | 'identical-content'
    | 'similar-content'
    | 'heuristic'
  )[];
}

/** Async state of the rename-candidate search for one path. */
export type RenameState =
  | { readonly status: 'loading' }
  | {
      readonly status: 'ready';
      readonly candidates: readonly RenameCandidate[];
      /** Parent of the commit that created the path — where candidates live. */
      readonly parentSha: string;
      /** The oldest known commit of the path (its apparent creation). */
      readonly endCommit: CommitInfo;
    }
  | { readonly status: 'unavailable'; readonly reason: string }
  | { readonly status: 'error'; readonly message: string };

/** Async state of the blame annotations for one `<version, path>` pair. */
export interface BlameState {
  readonly status: 'computing' | 'ready' | 'unavailable' | 'error';
  /** One owner per line of the blamed version; empty after an error before the first one. */
  readonly lines: readonly BlameOwner[];
  /** True when some lines come from further back than it has gone. */
  readonly truncated: boolean;
  /** Where in the history the version was made, or -1 while that is not loaded. */
  readonly place: number;
  /** How many commits of the history it had to go by — used to extend it later. */
  readonly processed: number;
  /** Why no line has an owner, or not every line. */
  readonly message?: string;
}

/** Blame of one version, on its way for all who need it. */
interface BlameRun {
  readonly needed: (() => boolean)[];
  /** Whether somebody still does. Once not, it has come to its end. */
  readonly live: () => boolean;
  readonly done: Promise<void>;
}

/** One commit surfaced by an active line trace, with the range it changed. */
export interface LineTraceHit {
  readonly commit: CommitInfo;
  readonly path: string;
  /** New-side coordinates in {@link commit}'s version. */
  readonly range: LineRange;
}

/**
 * Async state of the per-hunk history filter: a line range anchored at one
 * version, followed backwards through the file's history (the moral
 * equivalent of `git log -L`). Only commits whose diff touched the tracked
 * range are collected.
 */
export interface LineTraceState {
  readonly status: 'computing' | 'ready' | 'error';
  readonly path: string;
  /** Commit whose version the range coordinates refer to. */
  readonly anchorSha: string;
  /** 1-based inclusive line range at the anchor version. */
  readonly range: LineRange;
  /** Commits that changed lines inside the tracked range, newest first. */
  readonly commits: readonly CommitInfo[];
  /** Commit/range pairs for navigation and line highlighting. */
  readonly hits: readonly LineTraceHit[];
  /** History steps examined so far — progress feedback while computing. */
  readonly scanned: number;
  /** True when the walk paused at the end of the loaded history pages. */
  readonly truncated: boolean;
  /**
   * Where the walk ended: the commit that introduced the tracked lines and
   * the range in that version's coordinates. Null while computing, after an
   * error and while the trail is truncated.
   */
  readonly origin: { readonly sha: string; readonly range: LineRange } | null;
  readonly message?: string;
}

/** Search space of a hunk-origin search. */
export type HunkOriginScope = 'commit' | 'snapshot';

/** A place the traced lines may have moved from, at the parent commit. */
export interface HunkOriginCandidate {
  readonly path: string;
  /** 1-based line of the best match, in the file at {@link parentSha}. */
  readonly line: number;
  /** 0..1 — how much of the traced block matches there. */
  readonly score: number;
  /**
   * 0..1 — how much of this whole file matches the traced file (shared lines
   * over the larger line count). Tells a coincidental block hit in an
   * unrelated file from a file the traced one was actually split out of.
   */
  readonly fileSimilarity: number;
  /** True when the introducing commit deleted this file. */
  readonly deleted: boolean;
  /** The searched repo state: the introducing commit's first parent. */
  readonly parentSha: string;
}

/**
 * Async state of the hunk-origin search: where did a trace's introduced
 * lines come from? Searches the introducing commit's other files
 * (`'commit'` scope) or the whole snapshot just before it (`'snapshot'`).
 */
export interface HunkOriginState {
  readonly status: 'searching' | 'ready' | 'unavailable' | 'error';
  readonly scope: HunkOriginScope;
  readonly candidates: readonly HunkOriginCandidate[];
  /** Files compared so far / to compare, for progress feedback. */
  readonly scanned: number;
  readonly total: number;
  /** True when the candidate file list was cut at the search cap. */
  readonly capped: boolean;
  readonly message?: string;
}

/**
 * Async state of the per-folder ownership scan: blame is computed for the
 * folder's files (up to {@link FOLDER_OWNERSHIP_CAP}) and their attribution
 * aggregated into one summary, streaming as each file is added.
 */
export interface FolderOwnershipState {
  readonly status: 'computing' | 'ready' | 'error';
  /** Folder path scanned; '' for the repository root. */
  readonly path: string;
  /** Aggregated authorship of the files scanned so far. */
  readonly summary: OwnershipSummary;
  /** Files scanned so far, ranked by knowledge-loss risk (orphaned lines). */
  readonly riskFiles?: readonly FileRisk[];
  /** Files to scan (after the cap) and how many are done. */
  readonly filesTotal: number;
  readonly filesScanned: number;
  /** Files under the folder before any cap (what "scan all" would cover). */
  readonly matchedTotal: number;
  /** True when the folder held more files than the cap. */
  readonly capped: boolean;
  /** Paths included in this scan, for the "files scanned" tooltip. */
  readonly files: readonly string[];
  /**
   * True when folded from blame already in cache rather than an explicit scan
   * — the chart is then "free" data the panel shows without an opt-in, and
   * there is nothing to clear.
   */
  readonly fromCache?: boolean;
  readonly message?: string;
}

/** A folder scan as it runs: the files blamed so far, not yet summarized. */
interface FolderScan extends Omit<FolderOwnershipState, 'summary' | 'riskFiles'> {
  readonly blames: readonly (FileBlame & { readonly lines: readonly BlameOwner[] })[];
}

/**
 * Async state of the co-change analysis: recent commits are walked (one
 * request per commit for its file list), and their file-sets folded into
 * temporal coupling, published as it streams in.
 */
export interface CoChangeState extends AggregateResult {
  readonly status: 'computing' | 'ready' | 'error';
  /**
   * The commits read so far and what they cover (its `scope`, including the
   * file whose own history was read, if any). All analyses are computed from
   * these commits, and so is whatever a view adds to them.
   */
  readonly history: HistoryDataset;
  readonly message?: string;
  /**
   * Set when the walk was cut short (e.g. the provider blocked further API
   * access) but had already gathered results: carries the reason, and the
   * partial metrics are still published so the panel stays explorable.
   */
  readonly incomplete?: string;
}

/**
 * Async state of the code-survival analysis: the whole history is walked
 * forward (oldest → newest), every commit's changed files diffed against the
 * running snapshot so each line's birth and death is recorded, and the cohort
 * stack / authorship share / Kaplan–Meier curve folded from those lifetimes.
 * Because a snapshot of survivors alone can't reveal deaths, this needs the
 * full walk — request-heavy on hosted providers, cheap on local repositories.
 */
export interface SurvivalState {
  readonly status: 'reading' | 'computing' | 'ready' | 'error';
  /** Commits walked so far. */
  readonly scanned: number;
  /** Commits to walk (0 until the history has been counted): the mainline. */
  readonly total: number;
  /**
   * Commits in the whole history. More than {@link total} when branches were
   * merged: their commits arrive on the mainline as one merge each.
   */
  readonly read: number;
  /** Everything the Age tab renders, recomputed as the walk streams. */
  readonly report: SurvivalReport;
  readonly message?: string;
}

/**
 * Single source of truth for the repository currently shown in the viewer:
 * load lifecycle, tree, expansion state, selection, per-file content cache,
 * per-file commit history, the "viewing at commit" time-travel state and
 * per-commit file diffs.
 *
 * All async flows are guarded by a load sequence number so responses that
 * arrive after the user has already navigated elsewhere are dropped.
 */
@Injectable({ providedIn: 'root' })
export class RepoStore {
  private readonly registry = inject(ProviderRegistry);
  private readonly recents = inject(RecentRepos);
  private readonly analysis = inject(AnalysisRunner);

  private loadSeq = 0;
  /** What the repository at hand was read from (see {@link GitProvider.sourceOf}). */
  private source: object | null | undefined;
  /**
   * A self-hosted instance host that failed validation and was stripped from the
   * stored slug, kept so {@link retry} can re-submit (and re-reject) it instead
   * of silently loading the public repository for the same owner/repo.
   */
  private rejectedHost: string | null = null;
  /**
   * The requested ref of the tree currently in {@link _entries} (the last load
   * that reached `ready`). When a reload of the same repository fails and the
   * user explores anyway, the ref is restored to this so the kept tree, the ref
   * label, and history/links all refer to the same revision.
   */
  private lastLoadedRef: string | null = null;
  /** In-flight file fetches keyed like {@link fileKey}, to dedupe callers. */
  private readonly inflight = new Map<string, Promise<FileState>>();

  private readonly _phase = signal<RepoLoadPhase>('idle');
  private readonly _error = signal<RepoProviderError | null>(null);
  private readonly _slug = signal<RepoSlug | null>(null);
  private readonly _requestedRef = signal<string | null>(null);
  private readonly _metadata = signal<RepoMetadata | null>(null);
  /** Branch list for the selector; null until requested (it loads lazily). */
  private readonly _branches = signal<BranchesState | null>(null);
  /** Bumped when the branch list is dropped, to cancel a stale fetch. */
  private branchesRun = 0;
  private readonly _entries = signal<readonly TreeEntry[]>([]);
  private readonly _truncated = signal(false);
  /**
   * True when the user chose to explore a repository whose load did not finish
   * (the provider blocked further API access), so what's shown is whatever was
   * already loaded — see {@link exploreAnyway}.
   */
  private readonly _incomplete = signal(false);
  private readonly _selectedPath = signal<string | null>(null);
  /** Commit sha the selected file is viewed at; null = the loaded snapshot. */
  private readonly _viewAt = signal<string | null>(null);
  /** File contents keyed by `<sha|tip>::<path>` (see {@link fileKey}). */
  private readonly _files = signal<ReadonlyMap<string, FileState>>(new Map());
  private readonly _expanded = signal<ReadonlySet<string>>(new Set());
  /** Every commit seen so far (history pages, single lookups), by sha. */
  private readonly _commitsBySha = signal<ReadonlyMap<string, CommitInfo>>(new Map());
  /** The repository's `.mailmap`; empty until it is read, and when there is none. */
  private readonly _mailmap = signal<Mailmap>(EMPTY_MAILMAP);
  /** The read of what tells people apart for this load, shared by everyone who needs it. */
  private peopleRead: Promise<void> | null = null;
  /** Diff states keyed by {@link diffStateKey} (`<sha>::<path>`, plus base). */
  private readonly _diffs = signal<ReadonlyMap<string, DiffState>>(new Map());
  /** Predecessor path the changes view diffs against, or null for the commit's own changes. */
  private readonly _compareBase = signal<string | null>(null);
  /** Blame states keyed by `<sha|tip>::<path>`. */
  private readonly _blames = signal<ReadonlyMap<string, BlameState>>(new Map());
  /** Blame computations currently running, by the same key. */
  private readonly blameRuns = new Map<string, BlameRun>();
  /** For each path, how many commits blame may go back on a host, if more than a page. */
  private readonly blameReach = new Map<string, number>();
  /** The commits that touched a path, for every path whose history was needed. */
  private readonly histories = new HistoryLoader(
    HISTORY_PAGE_SIZE,
    (path, page) => {
      const slug = this._slug()!;
      const options = {
        ref: this.ref() ?? undefined,
        path,
        perPage: HISTORY_PAGE_SIZE,
        ...(page > 1 ? { page } : {}),
      };
      return this.ask(slug, (provider) => provider.listCommits(slug, options));
    },
    (path, commits) => {
      this.cacheCommits(commits);
      this.recordMetric(path);
    },
  );
  /** Full trees by commit sha, for rename-candidate searches. */
  private readonly treeCache = new Map<string, Promise<readonly TreeEntry[]>>();
  /** Rename-candidate search states keyed by path. */
  private readonly _renames = signal<ReadonlyMap<string, RenameState>>(new Map());
  /**
   * Recency-weighted change metrics keyed by path, for every file whose
   * history has been loaded — the data behind hotspot badges in the file tree.
   */
  private readonly _fileMetrics = signal<ReadonlyMap<string, FileMetric>>(new Map());

  /** The Branch Explorer's commit graph, when opened. */
  private readonly _branchGraph = signal<BranchGraphState | null>(null);
  /** Bumped to cancel a superseded or cleared graph load. */
  private graphRun = 0;
  /** Graph paging per loaded branch: last fetched page + whether more exist. */
  private readonly graphPages = new Map<string, { page: number; hasMore: boolean }>();
  /** Graph commits by sha, in discovery order (the layout dedupes anyway). */
  private readonly graphCommits = new Map<string, CommitInfo>();
  /** Loaded branch tips in load order (the viewed ref first). */
  private readonly graphHeads = new Map<string, string>();
  /** The ref whose listing first brought each graph commit in (sha → ref). */
  private readonly graphCommitSource = new Map<string, string>();
  /**
   * Sticky per-graph memory that the provider's bulk listing omits parents
   * (Azure DevOps). Once seen, "Connect commits" stays offered while any
   * commit remains unresolved — a partial resolution must not hide it.
   */
  private graphOmitsParents = false;
  /** Commits confirmed as true roots by a single-commit read (still no parents). */
  private readonly graphConfirmedRoots = new Set<string>();
  /** Per-commit change sizes for the graph's fill levels, when requested. */
  private readonly _graphSizes = signal<GraphSizesState | null>(null);
  /** Bumped to cancel a superseded or cleared sizing run. */
  private graphSizesRun = 0;
  /** The repository's tags for the graph's chips, when loaded. */
  private readonly _graphTags = signal<GraphTagsState | null>(null);
  /** Bumped to cancel a stale tag fetch — only on repository/ref switches. */
  private graphTagsRun = 0;
  /** Changed-file lists of commits selected in the graph, keyed by sha. */
  private readonly _graphFiles = signal<ReadonlyMap<string, CommitFilesState>>(new Map());

  /** The active per-hunk history filter, if any (one at a time). */
  private readonly _lineTrace = signal<LineTraceState | null>(null);
  /** Bumped to cancel a superseded or cleared trace walk. */
  private traceRun = 0;
  /** Where a truncated trace walk continues once more history is loaded. */
  private traceResume: { index: number; range: LineRange } | null = null;
  /** Origin search of the active trace, if started. */
  private readonly _traceOrigins = signal<HunkOriginState | null>(null);
  /** Bumped to cancel a superseded or cleared origin search. */
  private originRun = 0;
  /** Per-folder ownership scan, when started. */
  private readonly _folderScan = signal<FolderScan | null>(null);
  /** Bumped to cancel a superseded or cleared folder scan. */
  private folderRun = 0;
  /** Repo-wide co-change analysis (hotspots + coupling), when started. */
  private readonly _coChange = signal<CoChangeState | null>(null);
  /** Bumped to cancel a superseded or cleared repo-wide walk. */
  private coChangeRun = 0;
  /** The active "filter coupling by file" — that file's full-history coupling. */
  private readonly _coupleFocus = signal<CoChangeState | null>(null);
  /** Bumped to cancel a superseded or cleared focus walk. */
  private focusRun = 0;
  /**
   * Aggregates a finished co-change walk again when more has become known about
   * who its authors are; see {@link renewPeople}.
   */
  private readonly renewWalk = new Map<'overview' | 'focus', () => void>();
  /** Changed files (with line stats) per commit sha, shared by the co-change walks. */
  private readonly commitFilesCache = new Map<string, Promise<readonly CommitFileChange[]>>();
  /** Results of {@link lastTouch} by {@link fileKey}. */
  private readonly versionCommits = new Map<string, Promise<CommitInfo | null>>();

  /** What {@link resolveCommit} has asked for, also what turned out not to exist. */
  private readonly commitLookups = new Map<string, Promise<CommitInfo>>();
  /**
   * Where the file last left each path for (null: deleted), out of the file
   * lists that the Insights walks have read.
   */
  private readonly departures = new Map<
    string,
    { readonly to: string | null; readonly at: number }
  >();
  /** Which paths are generated or vendored; each decision runs a battery of patterns. */
  private readonly generatedPaths = new Map<string, boolean>();
  /** Repo-wide code-survival analysis (cohorts + Kaplan–Meier), when started. */
  private readonly _survival = signal<SurvivalState | null>(null);
  /** Cohort-stack granularity for the Age tab (week / month / year). */
  private readonly _cohortBucket = signal<CohortBucket>('year');
  /**
   * The finished walk's lifetimes + tip time, retained so the cohort granularity
   * can be changed without re-walking history — only the cohort stack is rebuilt
   * (O(lines)). Null until a survival run completes (or while one is in flight).
   */
  private survivalLifetimes: readonly LineLifetime[] | null = null;
  private survivalNow = 0;
  /** The identities the author shares in the current survival report rest on. */
  private survivalAuthors: AuthorIndex | null = null;
  /** The identities the author counts in {@link fileMetrics} rest on. */
  private metricAuthors: AuthorIndex | null = null;
  /** Bumped to cancel a superseded or cleared survival walk. */
  private survivalRun = 0;

  readonly phase = this._phase.asReadonly();
  readonly error = this._error.asReadonly();
  readonly slug = this._slug.asReadonly();
  /** Display name of the repository's host ("GitHub", "GitLab", …), for links and messages. */
  readonly providerLabel = computed(() => {
    const slug = this._slug();
    return slug ? this.registry.byId(slug.provider).label : null;
  });
  readonly metadata = this._metadata.asReadonly();
  /** Branch list for the selector; null until {@link loadBranches} runs. */
  readonly branches = this._branches.asReadonly();
  readonly truncated = this._truncated.asReadonly();
  /** True while showing a repository whose load was cut short (see {@link exploreAnyway}). */
  readonly incomplete = this._incomplete.asReadonly();
  /**
   * Whether a failed load left enough behind to explore anyway — a tree from a
   * previous successful load of the same repository survives a failed reload, so
   * the error screen can offer to drop into it instead of dead-ending.
   */
  readonly canExplorePartial = computed(
    () => this._phase() === 'error' && this._entries().length > 0,
  );
  readonly selectedPath = this._selectedPath.asReadonly();
  readonly viewAt = this._viewAt.asReadonly();
  readonly expandedDirs = this._expanded.asReadonly();

  private readonly shownHistory = computed(() => this.histories.of(this._selectedPath()));
  readonly history = computed(() => this.shownHistory().commits);
  readonly historyStatus = computed(() => this.shownHistory().status);
  readonly historyError = computed(() => this.shownHistory().error);
  readonly historyHasMore = computed(() => this.shownHistory().hasMore);
  /** Branch Explorer graph; null until {@link loadBranchGraph} runs. */
  readonly branchGraph = this._branchGraph.asReadonly();
  /** Per-commit change sizes; null until {@link loadGraphSizes} runs. */
  readonly graphSizes = this._graphSizes.asReadonly();
  /** Tag chips for the graph; null until {@link loadGraphTags} runs. */
  readonly graphTags = this._graphTags.asReadonly();
  /** Changed-file lists of graph-selected commits, keyed by sha. */
  readonly graphCommitFiles = this._graphFiles.asReadonly();
  readonly lineTrace = this._lineTrace.asReadonly();
  readonly traceOrigins = this._traceOrigins.asReadonly();
  readonly folderOwnership = computed<FolderOwnershipState | null>(() => {
    const scan = this._folderScan();
    return scan && this.summarizeScan(scan);
  });
  readonly coChange = this._coChange.asReadonly();
  readonly coupleFocus = this._coupleFocus.asReadonly();
  readonly survival = this._survival.asReadonly();
  /** Cohort-stack granularity for the Age tab (week / month / year). */
  readonly cohortBucket = this._cohortBucket.asReadonly();
  readonly fileMetrics = this._fileMetrics.asReadonly();

  /** Files coupled to the selected one (empty until co-change has been run). */
  readonly selectedRelated = computed<RelatedFile[]>(() => {
    const state = this._coupleFocus() ?? this._coChange();
    const path = this._selectedPath();
    if (!state || !path) return [];
    return relatedFiles(state.result, path);
  });

  /** Ref shown in the viewer: the requested one, or the default branch. */
  readonly ref = computed(() => this._requestedRef() ?? this._metadata()?.defaultBranch ?? null);

  /** The branch, tag or commit that was asked for; null for the default branch. */
  readonly requestedRef = this._requestedRef.asReadonly();

  /**
   * True when the active provider reads the whole repository from a local
   * object database (the local folder reader) rather than a paged remote API.
   * Bulk passes like the folder-ownership scan then cost no network requests,
   * so callers can run them eagerly instead of behind an opt-in. Detected via
   * the optional {@link GitProvider.primeHistories} capability, which only such
   * providers implement.
   */
  readonly hasLocalData = computed(() => {
    const slug = this._slug();
    return slug != null && this.registry.byId(slug.provider).primeHistories != null;
  });

  readonly tree = computed(() => buildTree(this._entries()));

  readonly fileCount = computed(() => this._entries().filter((e) => e.kind === 'file').length);
  readonly dirCount = computed(() => this._entries().filter((e) => e.kind === 'dir').length);

  /** Flat, path-sorted list of file entries — the corpus the file finder ranks. */
  readonly files = computed(() =>
    this._entries()
      .filter((e) => e.kind === 'file')
      .sort((a, b) => a.path.localeCompare(b.path)),
  );

  /**
   * Who is who among the authors of every commit seen so far. All figures about
   * people go through this one index, so they agree on it. It keeps its
   * reference while more commits do not change anyone's identity.
   */
  private readonly authors = computed<AuthorIndex>(
    () => resolveAuthors(this._commitsBySha().values(), this._mailmap()),
    { equal: (a, b) => a.equals(b) },
  );

  /** Size in bytes of every file in the tree (0 when the provider reports none). */
  private readonly fileSizes = computed(
    () => new Map(this.files().map((entry) => [entry.path, entry.size ?? 0])),
  );

  private readonly entriesByPath = computed(() => {
    const map = new Map<string, TreeEntry>();
    for (const entry of this._entries()) map.set(entry.path, entry);
    return map;
  });

  /** State of the currently selected file at the current view ref, if any. */
  readonly selectedFile = computed<FileState | null>(() => {
    const path = this._selectedPath();
    return path ? (this._files().get(fileKey(path, this._viewAt())) ?? null) : null;
  });

  /** The commit the file is viewed at, when its metadata is known. */
  readonly viewAtCommit = computed<CommitInfo | null>(() => {
    const at = this._viewAt();
    return at ? (this._commitsBySha().get(at) ?? null) : null;
  });

  /** Diff of the selected file against its parent at the viewed commit. */
  readonly selectedDiff = computed<DiffState | null>(() => {
    const path = this._selectedPath();
    const at = this._viewAt();
    if (!path || !at) return null;
    return this._diffs().get(diffStateKey(path, at, this._compareBase())) ?? null;
  });

  /** Blame of the selected file at the current view ref, if requested. */
  readonly selectedBlame = computed<BlameState | null>(() => {
    const path = this._selectedPath();
    if (!path) return null;
    return this._blames().get(fileKey(path, this._viewAt())) ?? null;
  });

  /** The owners in {@link selectedBlame}, as far as it has got; null without any lines. */
  private readonly selectedOwners = computed(() => {
    const blame = this.selectedBlame();
    return blame && (blame.status === 'ready' || blame.lines.length > 0) ? blame.lines : null;
  });

  /**
   * Authorship of the selected file, folded from its blame — free, reactive,
   * and streaming as blame fills in. Null until blame has begun computing.
   */
  readonly selectedOwnership = computed<OwnershipSummary | null>(() => {
    const lines = this.selectedOwners();
    return lines && summarizeOwnership(lines, this.authors());
  });

  /**
   * Knowledge-loss risk of the selected file, folded from its blame: how many of
   * its lines are owned by contributors who have gone quiet. Null until blame
   * has begun. (Departure is judged from this file's own history; a folder scan
   * widens that view across its files.)
   */
  readonly selectedFileRisk = computed<FileRisk | null>(() => {
    const path = this._selectedPath();
    const lines = this.selectedOwners();
    if (!path || !lines) return null;
    return computeOwnershipRisk([{ path, lines }], this.authors())[0] ?? null;
  });

  /**
   * Blame state of an arbitrary version (signal-backed, reactive in
   * computeds) — the split changes view reads both sides through this.
   */
  blameFor(path: string | null, at: string | null): BlameState | null {
    if (!path) return null;
    return this._blames().get(fileKey(path, at)) ?? null;
  }

  /** Rename-candidate search state for the selected file, if started. */
  readonly selectedRenames = computed<RenameState | null>(() => {
    const path = this._selectedPath();
    return path ? (this._renames().get(path) ?? null) : null;
  });

  /** Recency-weighted change metric for the selected file, once loaded. */
  readonly selectedFileMetric = computed<FileMetric | null>(() => {
    const path = this._selectedPath();
    return path ? (this._fileMetrics().get(path) ?? null) : null;
  });

  /**
   * Loads a repository (metadata, then full tree). No-ops when the same
   * repo+ref is already loading or loaded, unless `force` is set.
   */
  async loadRepo(
    slug: RepoSlug,
    requestedRef?: string,
    options?: { force?: boolean },
  ): Promise<void> {
    const ref = requestedRef ?? null;

    // The instance host arrives from a user-controlled query param and survives
    // in shareable deep links, so it is validated here — the one gate every load
    // passes through — before it can reach a fetch() or be rendered into a link.
    // Only public http(s) origins are allowed; a javascript:/data:/file: URL or a
    // local, private-network or metadata address is dropped and surfaced as a
    // load error instead of probing the visitor's own network from their browser.
    let invalidHost = false;
    if (slug.host !== undefined) {
      const safeHost = normalizeInstanceHost(slug.host);
      if (safeHost) {
        slug = { ...slug, host: safeHost };
        this.rejectedHost = null;
      } else {
        this.rejectedHost = slug.host;
        slug = { provider: slug.provider, owner: slug.owner, repo: slug.repo };
        invalidHost = true;
      }
    } else {
      this.rejectedHost = null;
    }

    if (
      !invalidHost &&
      !options?.force &&
      this.isSameRepo(slug) &&
      (this._requestedRef() ?? null) === ref &&
      this._phase() !== 'error'
    ) {
      return;
    }

    const seq = ++this.loadSeq;
    const sameRepo = this.isSameRepo(slug);
    this._slug.set(slug);
    this._requestedRef.set(ref);
    // Switching to a different repository clears its predecessor's tree/metadata
    // up front. Reloading the *same* repository (a ref change or retry) keeps the
    // already-loaded tree in place, so if this load fails the user can still fall
    // back to exploring what was loaded (see exploreAnyway) instead of losing it.
    if (!sameRepo) {
      this._metadata.set(null);
      this._entries.set([]);
      this._truncated.set(false);
      this.treeCache.clear();
      // Branches belong to the repository, not the ref — a branch switch keeps
      // the already-loaded list instead of refetching it.
      this.branchesRun++;
      this._branches.set(null);
    }
    this._incomplete.set(false);
    this._selectedPath.set(null);
    this._viewAt.set(null);
    this._files.set(new Map());
    this._expanded.set(new Set());
    this._commitsBySha.set(new Map());
    this._mailmap.set(EMPTY_MAILMAP);
    this.peopleRead = null;
    this._diffs.set(new Map());
    this._compareBase.set(null);
    this._blames.set(new Map());
    this._renames.set(new Map());
    this._fileMetrics.set(new Map());
    this.blameRuns.clear();
    this.histories.clear();
    this.blameReach.clear();
    this.commitFilesCache.clear();
    this.versionCommits.clear();
    this.commitLookups.clear();
    this.departures.clear();
    this.generatedPaths.clear();
    this.inflight.clear();
    this._error.set(null);
    this.clearLineTrace();
    this.clearFolderOwnership();
    this.clearCoChange();
    this.clearSurvival();
    this.clearBranchGraph();
    this._phase.set('metadata');

    try {
      if (invalidHost) {
        throw new RepoProviderError(
          'That self-hosted instance URL is not allowed — only public http(s) addresses can be opened, not local, private-network or metadata addresses.',
          'unknown',
        );
      }
      const provider = this.registry.byId(slug.provider);
      this.source = provider.sourceOf?.(slug);
      const metadata = await provider.getMetadata(slug);
      if (seq !== this.loadSeq) return;
      this._metadata.set(metadata);
      this._phase.set('tree');

      const tree = await provider.getTree(slug, ref ?? metadata.defaultBranch);
      if (seq !== this.loadSeq) return;
      this._entries.set(tree.entries);
      this._truncated.set(tree.truncated);
      this.lastLoadedRef = ref;
      this._phase.set('ready');

      this.recents.record({
        owner: metadata.owner,
        repo: metadata.name,
        description: metadata.description,
        provider: slug.provider,
        ...(slug.host ? { host: slug.host } : {}),
      });
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this._error.set(toRepoProviderError(error));
      this._phase.set('error');
    }
  }

  /**
   * Loads the repository's branch names for the branch selector. Lazy — the
   * selector calls it when first opened, so browsing costs no extra request.
   * Cached per repository (branches are ref-independent): a branch switch
   * reuses the list; only loading another repository clears it. A failed
   * load can be retried by calling again.
   */
  async loadBranches(): Promise<void> {
    const slug = this._slug();
    if (!slug) return;
    const existing = this._branches();
    if (existing && existing.status !== 'error') return;

    const run = this.branchesRun;
    this._branches.set({ status: 'loading' });
    try {
      const list = await this.registry.byId(slug.provider).listBranches(slug);
      if (run !== this.branchesRun) return;
      const names = [...list.names].sort((a, b) => a.localeCompare(b));
      this._branches.set({ status: 'ready', names, truncated: list.truncated });
    } catch (error) {
      if (run !== this.branchesRun) return;
      this._branches.set({ status: 'error', message: toRepoProviderError(error).message });
    }
  }

  /** Re-runs the last requested load after an error. */
  retry(): void {
    const slug = this._slug();
    if (!slug) return;
    // A rejected self-hosted host was stripped from the stored slug; restore it
    // so the retry re-validates (and re-rejects) it rather than silently loading
    // the public repository for the same owner/repo.
    const host = this.rejectedHost;
    void this.loadRepo(host ? { ...slug, host } : slug, this._requestedRef() ?? undefined, {
      force: true,
    });
  }

  /**
   * Dismisses a load error and drops into whatever was already loaded — used when
   * the provider blocked further API access mid-load but a previous load of the
   * same repository left a usable tree behind. Marks the repository
   * {@link incomplete} so the viewer can warn that it isn't fully loaded; the
   * original error message is kept for that warning. A no-op when there is
   * nothing to explore.
   */
  exploreAnyway(): void {
    if (this._phase() !== 'error' || this._entries().length === 0) return;
    // The kept tree belongs to the last load that succeeded; restore its ref so
    // the ref label, file links and history all match what's actually shown
    // (the failed reload may have been for a different ref).
    this._requestedRef.set(this.lastLoadedRef);
    this._incomplete.set(true);
    this._phase.set('ready');
  }

  /**
   * Selects a file (optionally at a historical commit sha), reveals it in the
   * tree and fetches its content. Content is cached per path+ref for the
   * lifetime of the loaded snapshot.
   */
  async openFile(path: string, at?: string | null): Promise<void> {
    const atRef = at ?? null;
    // The hunk filter belongs to one file's timeline; switching files ends it.
    const trace = this._lineTrace();
    if (trace && trace.path !== path) this.clearLineTrace();
    this._selectedPath.set(path);
    this._viewAt.set(atRef);
    this.revealPath(path);
    await this.ensureFile(path, atRef);
  }

  /**
   * Sets (or clears with null) the predecessor path the changes view diffs
   * against, instead of the commit's own first-parent diff. Driven by the
   * `base` query param; the diff itself is computed by {@link loadDiff}.
   */
  setCompareBase(base: string | null): void {
    this._compareBase.set(base);
  }

  /**
   * Computes what the commit `at` changed in `path`: the file at the commit
   * diffed against its first parent. A file the commit renamed *away* keeps
   * its new path on the head side; a file the commit *introduced* (absent at
   * the parent under this path) is shown as added rather than diffed against
   * the file it was renamed from — that predecessor is reached through the
   * history panel's "Continue past the rename?" step, so the oldest commit of
   * a path's recorded history reads as the file's creation. Pass `base` to
   * diff against a chosen predecessor instead: that path at the parent becomes
   * the old side (used by "Diff" on a rename candidate). Cached per
   * `<commit, path, base>`; reuses file-content caches.
   */
  async loadDiff(path: string, at: string, base: string | null = null): Promise<void> {
    const key = diffStateKey(path, at, base);
    const existing = this._diffs().get(key);
    if (existing && existing.status !== 'error') return;
    const slug = this._slug();
    if (!slug) return;

    const seq = this.loadSeq;
    this.setDiffState(key, { status: 'loading' });
    try {
      const commit = await this.resolveCommit(slug, at);
      if (seq !== this.loadSeq) return;
      const baseSha = commit.parentShas[0] ?? null;

      // The base side defaults to this same path at the parent; `base`
      // overrides it to diff against a chosen predecessor candidate there.
      const baseFetchPath = base ?? path;
      let currentState: FileState | null;
      let baseState: FileState | null;
      [currentState, baseState] = await Promise.all([
        this.ensureFile(path, at),
        baseSha ? this.pastFile(baseFetchPath, baseSha) : Promise.resolve(null),
      ]);
      if (seq !== this.loadSeq) return;

      let headPath: string | null = currentState.status === 'ready' ? path : null;
      if (baseSha && currentState.status === 'error' && currentState.kind === 'not-found') {
        const changes = await this.changedFiles(slug, at);
        if (seq !== this.loadSeq) return;
        const movedTo = changes.find((c) => c.previousPath === path);
        if (movedTo) {
          currentState = await this.ensureFile(movedTo.path, at);
          if (seq !== this.loadSeq) return;
          headPath = currentState.status === 'ready' ? movedTo.path : null;
        } else if (changes.some((c) => c.path === path && c.status === 'removed')) {
          currentState = null;
        }
      }

      let currentText = '';
      if (currentState) {
        if (currentState.status !== 'ready') {
          this.setDiffState(key, {
            status: 'error',
            message:
              currentState.status === 'error'
                ? currentState.message
                : 'The file content could not be loaded.',
          });
          return;
        }
        if (currentState.file.kind !== 'text') {
          this.setDiffState(key, {
            status: 'unavailable',
            reason:
              currentState.file.kind === 'binary'
                ? 'Binary file — no text diff.'
                : 'The file is too large to diff here.',
          });
          return;
        }
        currentText = currentState.file.text;
      } else {
        headPath = null;
      }

      // With no `base`, a file absent at the parent under this path was
      // introduced by this commit and is shown as added (issue #8) — never
      // auto-diffed against the file it was renamed from; the history panel's
      // "Continue past the rename?" step explores that predecessor instead.
      const basePath: string | null = baseState?.status === 'ready' ? baseFetchPath : null;

      let baseText = '';
      if (baseState) {
        if (baseState.status === 'error') {
          if (baseState.kind !== 'not-found') {
            this.setDiffState(key, { status: 'error', message: baseState.message });
            return;
          }
          // Path absent at the parent: the commit added the file; diff vs empty.
        } else if (baseState.status !== 'ready') {
          this.setDiffState(key, {
            status: 'error',
            message: 'The previous version could not be loaded.',
          });
          return;
        } else if (baseState.file.kind !== 'text') {
          this.setDiffState(key, {
            status: 'unavailable',
            reason: 'The previous version is binary or too large to diff.',
          });
          return;
        } else {
          baseText = baseState.file.text;
        }
      }

      const diff = computeFileDiff(baseText, currentText);
      this.setDiffState(key, { status: 'ready', diff, commit, baseSha, basePath, headPath });
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.setDiffState(key, { status: 'error', message: toRepoProviderError(error).message });
    }
  }

  /** Loads the diff on screen again after an error, with the base it was asked for. */
  retryDiff(): void {
    const path = this._selectedPath();
    const at = this._viewAt();
    if (!path || !at) return;
    void this.loadDiff(path, at, this._compareBase());
    void this.loadHistory(path, at); // it may have failed along with it
  }

  /**
   * Attributes every line of `path` (at `at`, or the snapshot tip) to the
   * commit that introduced it, by walking the file's history pairwise with
   * the minimal line diff: lines added in `diff(version@older, version@newer)`
   * belong to `newer`; surviving lines are traced further back.
   *
   * Progressive: attribution lands newest-commits-first and is published
   * after every step. Costs one (cached) request per history step, so the
   * walk stops early once every line is attributed, where
   * {@link historyToBlame} ends, and when nobody who asked for it says that it
   * is `needed` any more. Lines from further back are marked `'older'`
   * and resolved incrementally when there is more to go by.
   */
  loadBlame(path: string, at: string | null = null, needed = (): boolean => true): Promise<void> {
    const key = fileKey(path, at);
    // A run already in flight is shared: a caller that reads the finished
    // blame afterwards (the folder ownership scan) must wait for it rather
    // than pick up the half-walked state.
    const running = this.blameRuns.get(key);
    if (running?.live()) {
      running.needed.push(needed);
      return running.done;
    }

    const existing = this._blames().get(key);
    if (existing) {
      if (existing.status === 'unavailable') return Promise.resolve();
      if (existing.status === 'ready' && !this.canExtendBlame(path, existing)) {
        return Promise.resolve();
      }
      // error / interrupted-computing / extendable: recompute (caches make
      // already-walked steps free).
    }
    if (!this._slug() || this._phase() !== 'ready') return Promise.resolve();
    if (existing?.status === 'error') {
      this.setBlameState(key, { ...existing, status: 'computing', message: undefined });
    }
    void this.loadPeople(); // for the owners derived from this blame

    const seq = this.loadSeq;
    const everyone = [needed];
    let isLive = true;
    const live = (): boolean =>
      (isLive &&= seq === this.loadSeq && everyone.some((stillNeeded) => stillNeeded()));
    const done = (async () => {
      // Re-walk until the blame has consumed all it may go by. That can grow
      // while we compute (e.g. "Load all" paging in parallel); a truncated
      // result should pick it up instead of staying stale.
      let state: BlameState | undefined;
      do {
        await this.runBlame(key, path, at, live);
        state = this._blames().get(key);
      } while (live() && state?.status === 'ready' && this.canExtendBlame(path, state));
    })().finally(() => {
      // Never drop the entry of a newer run.
      if (this.blameRuns.get(key)?.done === done) this.blameRuns.delete(key);
    });
    this.blameRuns.set(key, { needed: everyone, live, done });
    return done;
  }

  /**
   * Lets blame go one page further back from the version of `path` at `at` than it has
   * gone, and loads the history as far as that takes, while it is `wanted`. No effect
   * while blame is still on its way: an impatient reader has clicked twice. Rejects when
   * the history could not be loaded. Blame may use whatever has arrived in any case.
   */
  async blameFurther(path: string, at: string | null, wanted: () => boolean): Promise<void> {
    const blame = this.blameFor(path, at);
    if (blame?.status !== 'ready' || !blame.truncated) return;
    const gone = blame.place === -1 ? 0 : blame.processed - blame.place;
    const reach = gone + HISTORY_PAGE_SIZE;
    this.blameReach.set(path, Math.max(reach, this.blameReach.get(path) ?? 0));
    await this.historyTo(path, at, wanted, { reach });
  }

  /**
   * What blame goes by for a version made at `place`: on a host, where every step is a
   * request, only one page from there on, until the reader asks for more. A link to an
   * old commit has loaded far more commits than that.
   */
  private historyToBlame(path: string, place: number): PathHistory {
    const history = this.histories.of(path);
    const end = place + (this.blameReach.get(path) ?? HISTORY_PAGE_SIZE);
    if (this.hasLocalData() || place === -1 || history.commits.length <= end) return history;
    return { ...history, commits: history.commits.slice(0, end), hasMore: true };
  }

  /** Whether there is more to go by now than when `blame` came to its end. */
  private canExtendBlame(path: string, blame: BlameState): boolean {
    if (!blame.truncated) return false;
    const { commits, hasMore } = this.historyToBlame(path, blame.place);
    return commits.length > blame.processed || !hasMore;
  }

  private async runBlame(
    key: string,
    path: string,
    at: string | null,
    live: () => boolean,
  ): Promise<void> {
    const fail = (status: 'unavailable' | 'error', message: string): void => {
      // What is attributed stays right when the way further back is blocked.
      const found = status === 'error' ? (this._blames().get(key)?.lines ?? []) : [];
      const lines = found.some((owner) => owner !== null) ? found : [];
      const nowhere = { truncated: false, place: -1, processed: 0 };
      this.setBlameState(key, { status, lines, ...nowhere, message });
    };

    let anchor: number;
    try {
      anchor = (await this.historyTo(path, at, live, { limit: this.searchLimit() })).place;
    } catch (error) {
      if (!live()) return;
      const { kind, message } = toRepoProviderError(error);
      fail(kind === 'not-found' ? 'unavailable' : 'error', message);
      return;
    }
    const historyState = this.historyToBlame(path, anchor);
    const history = historyState.commits;

    const v0 = await this.ensureFile(path, at);
    if (!live()) return;
    if (v0.status !== 'ready') {
      // A commit that has not got the file never will have it. Nor will the loaded tree.
      const listed = at === null && this.entriesByPath().get(path)?.kind === 'file';
      const absent = v0.status === 'error' && v0.kind === 'not-found' && !listed;
      const message = v0.status === 'error' ? v0.message : 'The file content could not be loaded.';
      fail(absent ? 'unavailable' : 'error', message);
      return;
    }
    if (v0.file.kind !== 'text') {
      fail('unavailable', 'Blame is only available for text files.');
      return;
    }

    const blamedLines = splitLines(v0.file.text);
    const owners: BlameOwner[] = new Array<BlameOwner>(blamedLines.length).fill(null);
    // What an earlier walk has left on screen stays there until this one gets there.
    const known = this._blames().get(key);
    const publish = (status: 'computing' | 'ready', truncated: boolean, message?: string): void => {
      const before = status === 'computing' ? known : undefined;
      this.setBlameState(key, {
        status,
        lines: owners.map((owner, j) => owner ?? before?.lines[j] ?? null),
        truncated: truncated || before?.truncated === true,
        place: anchor,
        processed: history.length,
        message,
      });
    };

    if (anchor === -1) {
      owners.fill('older'); // than the pages loaded so far
      publish('ready', true);
      return;
    }

    const slug = this._slug();
    if (slug && needsParentWalk(slug, history)) {
      await this.runParentBlame(path, live, historyState, anchor, blamedLines, {
        owners,
        publish,
        fail: (message) => fail('error', message),
      });
      return;
    }

    /** Position of each blamed line in the version currently examined; -1 = done. */
    const images = blamedLines.map((_, index) => index);
    let pending = blamedLines.length;

    publish('computing', false);
    let newerLines = blamedLines;

    for (let i = anchor; pending > 0; i++) {
      if ((i - anchor) % WALK_YIELD_EVERY === WALK_YIELD_EVERY - 1) {
        await yieldToBrowser();
        if (!live()) return;
      }
      const newer = history[i];
      const older = history[i + 1];

      if (!older) {
        if (historyState.hasMore) {
          // The trail goes on further back.
          for (let j = 0; j < owners.length; j++) if (owners[j] === null) owners[j] = 'older';
          publish('ready', true);
          return;
        }
        // Complete history: the oldest commit created the file.
        for (let j = 0; j < owners.length; j++) {
          if (owners[j] === null) owners[j] = { commit: newer, line: images[j] + 1 };
        }
        publish('ready', false);
        return;
      }

      const olderState = await this.pastFile(path, older.sha);
      if (!live()) return;
      if (olderState.status === 'error' && olderState.kind === 'not-found') {
        // The file is absent at `older` — it was deleted there and re-added
        // since (`older` is in the path's history because that deletion touched
        // it). So `newer` (re)introduced everything still pending; attribute it
        // and stop, exactly like reaching the file's creation, instead of
        // failing the whole blame with a "does not exist" error.
        for (let j = 0; j < owners.length; j++) {
          if (owners[j] === null) owners[j] = { commit: newer, line: images[j] + 1 };
        }
        publish('ready', false);
        return;
      }
      if (olderState.status !== 'ready') {
        fail(
          'error',
          olderState.status === 'error'
            ? olderState.message
            : 'A previous version could not be loaded.',
        );
        return;
      }
      if (olderState.file.kind === 'too-large') return publish('ready', false, TOO_LARGE);
      if (olderState.file.kind !== 'text') {
        // The file was binary before this point; everything left was
        // (re)introduced as text at `newer`.
        for (let j = 0; j < owners.length; j++) {
          if (owners[j] === null) owners[j] = { commit: newer, line: images[j] + 1 };
        }
        publish('ready', false);
        return;
      }

      const olderLines = splitLines(olderState.file.text);
      const newToOld = lineOrigins(olderLines, newerLines);

      for (let j = 0; j < blamedLines.length; j++) {
        const position = images[j];
        if (position < 0) continue;
        const origin = newToOld.get(position);
        if (origin === undefined) {
          // Added by `newer` (a moved line maps to its old position instead).
          owners[j] = { commit: newer, line: position + 1 };
          images[j] = -1;
          pending--;
        } else {
          images[j] = origin;
        }
      }

      newerLines = olderLines;
      publish('computing', false);
    }

    publish('ready', false);
  }

  /**
   * Blame for a history that holds parallel lines of development (see
   * {@link needsParentWalk}). Each listed commit hands the lines it has to
   * explain to its real parents, and a line belongs to the commit only when
   * no parent has it — git's own blame rule. Pairing neighbours of the
   * date-ordered listing instead would credit one branch's lines to a commit
   * of the other branch, or to the merge that joined them.
   *
   * The version a parent has is explained by the listed commit that made it
   * (see {@link placeOfChange}). Reading a parent the listing skipped costs
   * extra requests, which is why histories without merges keep the cheaper
   * pairwise walk.
   */
  private async runParentBlame(
    path: string,
    live: () => boolean,
    historyState: PathHistory,
    anchor: number,
    blamedLines: readonly string[],
    blame: {
      readonly owners: BlameOwner[];
      publish(status: 'computing' | 'ready', truncated: boolean, message?: string): void;
      fail(message: string): void;
    },
  ): Promise<void> {
    /** Blamed line index → 0-based position of that line in some version. */
    type Positions = Map<number, number>;

    const { commits: history, hasMore } = historyState;
    const { owners } = blame;
    let truncated = false;
    let message: string | undefined;
    /**
     * Versions with lines to explain, by the place of the commit that made them, each
     * with the places `seen` on the way there.
     */
    const waiting = new Map<
      number,
      { lines: readonly string[]; pending: Positions; seen: Set<number> }
    >();
    waiting.set(anchor, {
      lines: blamedLines,
      pending: new Map(blamedLines.map((_, j) => [j, j])),
      seen: new Set(),
    });

    blame.publish('computing', false);
    for (let step = 1; waiting.size > 0; step++) {
      if (step % WALK_YIELD_EVERY === 0) {
        await yieldToBrowser();
        if (!live()) return;
      }
      // Newest first, so that a commit several branches lead to is examined
      // once, with the lines of all of them.
      const place = Math.min(...waiting.keys());
      const { lines, pending, seen } = waiting.get(place)!;
      waiting.delete(place);
      seen.add(place);
      const commit = history[place];

      const parents: { sha: string; lines: readonly string[] }[] = [];
      let unread = false;
      for (const parentSha of this.versionsBefore(history, place)) {
        const version = await this.versionText(path, parentSha);
        if (!live()) return;
        if (version.kind === 'error') return blame.fail(version.message);
        unread ||= version.kind === 'too-large';
        // An absent or binary parent version has none of these text lines.
        if (version.kind === 'text') {
          parents.push({ sha: parentSha, lines: splitLines(version.text) });
        }
      }
      const origins = parents.map((parent) => lineOrigins(parent.lines, lines));
      const handed = parents.map((): Positions => new Map());
      for (const [j, position] of pending) {
        const k = origins.findIndex((origin) => origin.has(position));
        if (k !== -1) handed[k].set(j, origins[k].get(position)!);
        else if (unread) message = TOO_LARGE;
        else owners[j] = { commit, line: position + 1 };
      }
      blame.publish('computing', false);

      for (const [k, parent] of parents.entries()) {
        if (handed[k].size === 0) continue;
        const source = await this.placeOfChange(path, parent.sha, history, seen);
        if (!live()) return;
        if (source.kind === 'error') return blame.fail(source.message);
        const version = waiting.get(source.place);
        if (version) {
          for (const [j, position] of handed[k]) version.pending.set(j, position);
        } else if (source.place !== -1) {
          const next = { lines: parent.lines, pending: handed[k], seen: new Set(seen) };
          waiting.set(source.place, next);
        } else {
          // Further back, or, should a complete listing not name the commit,
          // closest to the one that has the lines from there.
          truncated ||= hasMore;
          for (const j of handed[k].keys()) {
            owners[j] = hasMore ? 'older' : { commit, line: pending.get(j)! + 1 };
          }
        }
      }
    }
    blame.publish('ready', truncated, message);
  }

  /**
   * Where to find what `history[place]` has changed as it was before: at its parents.
   * Up to its first merge, though, a host's listing is a single chain (see
   * {@link needsParentWalk}). There, the next commit has the same version, is known to
   * have made it, and has often been read before the merge was loaded.
   */
  private versionsBefore(history: readonly CommitInfo[], place: number): readonly string[] {
    const isHost = this._slug()?.provider !== 'local';
    const isChain = isHost && !history.slice(0, place + 1).some(isMerge);
    return isChain ? [history[place + 1].sha] : history[place].parentShas;
  }

  /**
   * The history of `path`, loaded as far back as the version it has at `at` (null:
   * the current one), and the place there of the commit that made this version. At
   * least `reach` commits from that one on are loaded, if there are so many. The place
   * is -1 when it is not among the first `limit` commits. Rejects when something it
   * takes could not be loaded, when it is not `wanted` any more, and with `not-found`
   * when the version is no part of the history.
   */
  private async historyTo(
    path: string,
    at: string | null,
    wanted: () => boolean,
    { reach = 0, limit = Infinity } = {},
  ): Promise<{ history: PathHistory; place: number }> {
    const seq = this.loadSeq;
    const live = (): boolean => seq === this.loadSeq && wanted();
    let history = await this.histories.load(path);
    const failure = (): RepoProviderError =>
      new RepoProviderError(history.error ?? 'The file history could not be loaded.', 'unknown');
    if (history.pages === 0 || !live()) throw failure();
    if (history.commits.length === 0) {
      const message = 'No commit history found for this file on this branch.';
      throw new RepoProviderError(message, 'not-found');
    }

    const maker = await this.lastTouch(path, at ?? this.ref() ?? 'HEAD');
    if (!live()) throw failure();
    if (maker === null) throw notInHistory();
    history = this.histories.of(path); // others may have loaded pages meanwhile
    const placeIn = (commits: readonly CommitInfo[]): number =>
      commits.findIndex(({ sha }) => sha === maker.sha);
    const isShort = (commits: readonly CommitInfo[]): boolean => {
      const place = placeIn(commits);
      return commits.length < (place === -1 ? limit : place + reach);
    };
    if (isShort(history.commits)) {
      history = await this.histories.loadWhile(path, (commits) => live() && isShort(commits));
      if (!live() || (history.error !== null && isShort(history.commits))) throw failure();
    }
    const place = placeIn(history.commits);
    if (place === -1 && !history.hasMore) throw notInHistory();
    return { history, place };
  }

  /** How many commits a version on screen is looked for in, unless the reader asks for more. */
  private searchLimit(): number {
    return this.hasLocalData() ? Infinity : SEARCHED_COMMITS;
  }

  /**
   * The place in `history`, the loaded listing of `path`, of the commit that made
   * the version a parent has, at `ref`; -1 when it is not (yet) listed. It can be
   * before the parent's child when a clock was wrong, but no walk comes to a place that
   * it has `seen`, unless a host names the wrong commit. That would never end: -1.
   */
  private async placeOfChange(
    path: string,
    ref: string,
    history: readonly CommitInfo[],
    seen: ReadonlySet<number>,
  ): Promise<{ kind: 'place'; place: number } | { kind: 'error'; message: string }> {
    try {
      const maker = await this.lastTouch(path, ref);
      const place = history.findIndex(({ sha }) => sha === maker?.sha);
      return { kind: 'place', place: seen.has(place) ? -1 : place };
    } catch (error) {
      return { kind: 'error', message: toRepoProviderError(error).message };
    }
  }

  /**
   * The commit that made the version `path` has at `ref`: `ref` itself if it is
   * listed, else found by descent (see {@link GitProvider.lastChange}). Neither the
   * next entry of the path's listing nor the next with the same content will do: with
   * parallel branches it can be another branch's, which `ref` does not have in its
   * history. Null when there is none; rejects when it could not be looked up.
   */
  lastTouch(path: string, ref: string): Promise<CommitInfo | null> {
    const slug = this._slug();
    if (!slug) return Promise.resolve(null);
    const key = fileKey(path, ref);
    const cached = this.versionCommits.get(key);
    if (cached) return cached;
    const { commits } = this.histories.of(path);
    const listed = commits.find(({ sha }) => sha === ref);
    if (listed) return Promise.resolve(listed);
    const provider = this.registry.byId(slug.provider);
    const newest = ref === this.ref() ? commits[0] : undefined;
    let found: Promise<CommitInfo | null>;
    if (provider.lastChange) found = provider.lastChange(slug, path, ref);
    else if (newest) found = Promise.resolve(newest);
    else {
      const options = { ref, path, perPage: 1 };
      found = this.ask(slug, () => provider.listCommits(slug, options)).then(
        ([last]) => last ?? null,
      );
    }
    this.versionCommits.set(key, found);
    const isKept = (): boolean => this.versionCommits.get(key) === found;
    found.then(
      (maker) => {
        if (maker === null || !isKept()) return;
        // Whoever goes there next does not have to ask: it made its own version, too.
        this.versionCommits.set(fileKey(path, maker.sha), found);
        if (!this._commitsBySha().has(maker.sha)) this.cacheCommits([maker]);
      },
      () => isKept() && this.versionCommits.delete(key),
    );
    return found;
  }

  /**
   * `path` at `ref` for the history walks: its text, `absent` when the file
   * does not exist there, `binary` or `too-large` for a version that has none to
   * show, or an error.
   */
  private async versionText(
    path: string,
    ref: string,
  ): Promise<
    | { kind: 'text'; text: string }
    | { kind: 'absent' | 'binary' | 'too-large' }
    | { kind: 'error'; message: string }
  > {
    const state = await this.pastFile(path, ref);
    if (state.status === 'ready') {
      const { file } = state;
      return file.kind === 'text' ? { kind: 'text', text: file.text } : { kind: file.kind };
    }
    if (state.status === 'error' && state.kind === 'not-found') return { kind: 'absent' };
    return {
      kind: 'error',
      message: state.status === 'error' ? state.message : 'A previous version could not be loaded.',
    };
  }

  /**
   * The text of `path` at `ref`, to compare it with another file. Null when there
   * is none; rejects when it could not be read, which says nothing about it.
   */
  private async textAt(path: string, ref: string): Promise<string | null> {
    const version = await this.versionText(path, ref);
    if (version.kind === 'error') throw new RepoProviderError(version.message, 'unknown');
    return version.kind === 'text' ? version.text : null;
  }

  /**
   * Loads the commit history of `path`, if need be: the commits reachable from the
   * snapshot ref that touched the path, in pages. The first one will do unless the
   * version at `at` is further back; the search for it ends when it leaves the screen.
   * Like `git log -- <path>`, the listing does not follow renames, see
   * {@link loadRenameCandidates}.
   */
  async loadHistory(path: string, at: string | null = null): Promise<void> {
    if (!this._slug() || this._phase() !== 'ready') return;
    // Whatever goes wrong, the pages that have arrived have to do.
    const isShown = (): boolean => this._selectedPath() === path && this._viewAt() === at;
    await this.historyTo(path, at, isShown, { limit: this.searchLimit() }).catch(() => {});
  }

  /**
   * The commit before the version of `path` at `at` (null: the current one) in the
   * history of the path, null when there is none. For a version that is not listed, it
   * asks for the past of that version alone, however far back that is and on whatever
   * branch. Rejects when it could not be looked up.
   */
  async olderCommit(path: string, at: string | null): Promise<CommitInfo | null> {
    const seq = this.loadSeq;
    const history = await this.histories.load(path);
    if (seq !== this.loadSeq) return null; // nobody waits for it any more
    const maker = await this.lastTouch(path, at ?? this.ref() ?? 'HEAD');
    if (seq !== this.loadSeq) return null;
    if (maker === null) throw notInHistory();
    if (maker.sha !== at) return maker; // of the current version, or `at` left the file alone
    const next = history.commits.findIndex(({ sha }) => sha === at) + 1;
    if (next === 0) {
      // Blame of the changes needs to know who made the version of the parent, too.
      const { parentShas } = maker;
      if (parentShas.length === 1) return this.lastTouch(path, parentShas[0]);
      const slug = this._slug()!;
      const options = { ref: at, path, perPage: 2 };
      const past = await this.ask(slug, (provider) => provider.listCommits(slug, options));
      return past.find(({ sha }) => sha !== at) ?? null;
    }

    const { commits, error } =
      next === history.commits.length && history.hasMore
        ? await this.histories.loadMore(path)
        : history;
    if (next >= commits.length && error !== null) throw new RepoProviderError(error, 'unknown');
    return commits[next] ?? null;
  }

  /**
   * The commit after that version, null when only the current one is newer. The pages
   * up to there are loaded, as long as they are `wanted`.
   */
  async newerCommit(path: string, at: string, wanted: () => boolean): Promise<CommitInfo | null> {
    const { history, place } = await this.historyTo(path, at, wanted);
    return history.commits[place - 1] ?? null;
  }

  /**
   * Loads the next page of the open file's history. Blame may go one page further back,
   * too, if it is `blamed`, but not once more when that page has to be tried again.
   */
  async loadMoreHistory(blamed = false): Promise<void> {
    const path = this._selectedPath();
    if (path === null) return;
    const { pages, status } = this.histories.of(path);
    if (pages === 0) return this.loadHistory(path, this._viewAt());
    if (blamed && status === 'ready') {
      const reach = this.blameReach.get(path) ?? HISTORY_PAGE_SIZE;
      this.blameReach.set(path, reach + HISTORY_PAGE_SIZE);
    }
    await this.histories.loadMore(path);
  }

  /**
   * Loads every remaining page of the open file's history, for as long as it is open.
   * Blame may go all the way, too, if it is `blamed`.
   */
  async loadAllHistory(blamed = false): Promise<void> {
    const path = this._selectedPath();
    if (path === null) return;
    if (blamed) this.blameReach.set(path, Infinity);
    await this.histories.loadWhile(path, () => this._selectedPath() === path);
  }

  /**
   * Loads the first window of the viewed ref's history for the Branch
   * Explorer — a single request. No-ops when a graph is already loaded or
   * loading; calling again after an error retries from scratch.
   */
  async loadBranchGraph(): Promise<void> {
    const slug = this._slug();
    const ref = this.ref();
    if (!slug || !ref || this._phase() !== 'ready') return;
    const existing = this._branchGraph();
    if (existing && existing.status !== 'error') return;

    const run = ++this.graphRun;
    this.graphPages.clear();
    this.graphCommits.clear();
    this.graphHeads.clear();
    this.graphCommitSource.clear();
    this._branchGraph.set({ status: 'loading' });
    try {
      const options = { ref, perPage: GRAPH_PAGE_SIZE };
      const commits = await this.ask(slug, (provider) => provider.listCommits(slug, options));
      if (run !== this.graphRun) return;
      this.mergeGraphPage(ref, commits, 1);
      this.publishGraph('ready');
    } catch (error) {
      if (run !== this.graphRun) return;
      this._branchGraph.set({ status: 'error', message: toRepoProviderError(error).message });
    }
  }

  /**
   * Adds more branches' recent histories to the Branch Explorer graph in one
   * load cycle (one request per branch, already-loaded names skipped). Where
   * a branch shares commits with what is already loaded, the histories join
   * into one DAG; the first failure stops the run, keeps whatever merged and
   * surfaces the message on the graph.
   */
  async addGraphBranches(names: readonly string[]): Promise<void> {
    const slug = this._slug();
    const pending = names.filter((name) => !this.graphHeads.has(name));
    if (!slug || this._branchGraph()?.status !== 'ready' || pending.length === 0) return;

    const run = this.graphRun;
    this.publishGraph('loading-more');
    let failure: string | undefined;
    for (const name of pending) {
      try {
        const options = { ref: name, perPage: GRAPH_PAGE_SIZE };
        const commits = await this.ask(slug, (provider) => provider.listCommits(slug, options));
        if (run !== this.graphRun) return;
        this.mergeGraphPage(name, commits, 1);
      } catch (error) {
        if (run !== this.graphRun) return;
        failure = `${name}: ${toRepoProviderError(error).message}`;
        break;
      }
    }
    this.publishGraph('ready', failure);
  }

  /**
   * Pages one more window of older commits into every loaded graph branch
   * that has more — one request per such branch. A mid-way failure keeps
   * whatever merged and surfaces the message on the graph.
   */
  async loadMoreBranchGraph(): Promise<void> {
    const slug = this._slug();
    if (!slug || this._branchGraph()?.status !== 'ready') return;
    const pending = [...this.graphPages.entries()].filter(([, paging]) => paging.hasMore);
    if (pending.length === 0) return;

    const run = this.graphRun;
    this.publishGraph('loading-more');
    let failure: string | undefined;
    for (const [branch, paging] of pending) {
      try {
        const options = { ref: branch, perPage: GRAPH_PAGE_SIZE, page: paging.page + 1 };
        const commits = await this.ask(slug, (provider) => provider.listCommits(slug, options));
        if (run !== this.graphRun) return;
        this.mergeGraphPage(branch, commits, paging.page + 1);
      } catch (error) {
        if (run !== this.graphRun) return;
        failure = `${branch}: ${toRepoProviderError(error).message}`;
        break;
      }
    }
    this.publishGraph('ready', failure);
  }

  /**
   * Loads per-commit change sizes for the Branch Explorer's fill levels: for
   * every commit in the graph, the lines it changed (files touched where the
   * provider reports no line stats). One request per commit not already in
   * the shared per-sha cache, capped at {@link GRAPH_SIZE_CAP} per run and
   * streamed as fetches land — so the fills appear progressively. Merges are
   * sized too — their diff against the first parent spans the whole merged
   * branch, so the UI normalises them against other merges only, never
   * against regular commits (which they would dwarf).
   *
   * Calling again after more commits were paged in sizes only what is still
   * missing; already-fetched sizes are kept. A failure stops the run (no
   * point burning a rate limit on requests that will keep failing) and is
   * surfaced on the state while everything fetched so far stays usable.
   */
  async loadGraphSizes(): Promise<void> {
    const slug = this._slug();
    const graph = this._branchGraph();
    if (!slug || !graph || graph.status === 'loading' || graph.status === 'error') return;
    if (this._graphSizes()?.status === 'sizing') return;

    const have = this._graphSizes()?.sizes ?? new Map<string, CommitSizeStats>();
    // Newest first — the commits in view (the graph anchors right) fill first.
    const eligible = graph.commits
      .filter((commit) => !have.has(commit.sha))
      .sort((a, b) => Date.parse(b.authoredAt) - Date.parse(a.authoredAt));
    const batch = eligible.slice(0, GRAPH_SIZE_CAP);
    const capped = eligible.length > batch.length;

    const run = ++this.graphSizesRun;
    const sizes = new Map(have);
    let scanned = 0;
    let message: string | undefined;
    const publish = (status: 'sizing' | 'ready'): void => {
      this._graphSizes.set({
        status,
        sizes: new Map(sizes),
        scanned,
        total: batch.length,
        capped,
        ...(message ? { message } : {}),
      });
    };
    if (batch.length === 0) {
      publish('ready');
      return;
    }
    publish('sizing');

    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < batch.length && run === this.graphSizesRun && message === undefined) {
        const commit = batch[index++];
        try {
          const files = await this.changedFiles(slug, commit.sha);
          if (run !== this.graphSizesRun) return;
          let additions = 0;
          let deletions = 0;
          for (const file of files) {
            additions += file.additions ?? 0;
            deletions += file.deletions ?? 0;
          }
          sizes.set(commit.sha, { additions, deletions, files: files.length });
          scanned++;
          publish('sizing');
        } catch (error) {
          if (run !== this.graphSizesRun) return;
          message = toRepoProviderError(error).message;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CO_CHANGE_PREFETCH, batch.length) }, () => worker()),
    );
    if (run !== this.graphSizesRun) return;
    publish('ready');
  }

  /**
   * Loads the repository's tags for the Branch Explorer's tag chips — one
   * request on hosted providers. No-ops when already loaded/loading or when
   * the provider has no tag listing (the chips simply stay absent); calling
   * again after an error retries.
   *
   * Tags are repository-scoped, so the fetch runs under its own counter:
   * a *graph* retry (which bumps {@link graphRun}) must not strand an
   * in-flight tag load at 'loading' — only {@link clearBranchGraph} (a
   * repository/ref switch) cancels it.
   */
  async loadGraphTags(): Promise<void> {
    const slug = this._slug();
    if (!slug || this._phase() !== 'ready') return;
    const existing = this._graphTags();
    if (existing && existing.status !== 'error') return;
    const provider = this.registry.byId(slug.provider);
    if (!provider.listTags) return;

    const run = this.graphTagsRun;
    this._graphTags.set({ status: 'loading' });
    try {
      const list = await provider.listTags(slug);
      if (run !== this.graphTagsRun) return;
      const bySha = new Map<string, string[]>();
      for (const tag of list.tags) {
        const names = bySha.get(tag.sha);
        if (names) names.push(tag.name);
        else bySha.set(tag.sha, [tag.name]);
      }
      this._graphTags.set({ status: 'ready', bySha, truncated: list.truncated });
    } catch (error) {
      if (run !== this.graphTagsRun) return;
      this._graphTags.set({ status: 'error', message: toRepoProviderError(error).message });
    }
  }

  /**
   * Loads the changed-file list of one graph-selected commit for the detail
   * bar — served from the shared per-sha cache when the commit was already
   * sized or walked (then it costs nothing), one request otherwise.
   */
  async loadGraphCommitFiles(sha: string): Promise<void> {
    const slug = this._slug();
    if (!slug || this._phase() !== 'ready') return;
    const existing = this._graphFiles().get(sha);
    if (existing && existing.status !== 'error') return;

    const run = this.graphRun;
    const set = (state: CommitFilesState): void => {
      this._graphFiles.update((map) => new Map(map).set(sha, state));
    };
    set({ status: 'loading' });
    try {
      const files = await this.changedFiles(slug, sha);
      if (run !== this.graphRun) return;
      set({ status: 'ready', files });
    } catch (error) {
      if (run !== this.graphRun) return;
      set({ status: 'error', message: toRepoProviderError(error).message });
    }
  }

  /**
   * The ref whose listing first brought a graph commit in — the viewed ref
   * for the initially loaded graph, the branch name for commits that only
   * arrived via "+ Add branch". Navigation that leaves the graph uses it to
   * keep the commit reachable: an added branch's commits may not exist under
   * the viewed ref at all.
   */
  graphCommitRef(sha: string): string | null {
    return this.graphCommitSource.get(sha) ?? null;
  }

  /**
   * One commit's changed-file entry for a path, from the shared per-sha
   * cache (one request when cold); null when the commit left the path alone.
   * Used to re-derive a rename origin at a specific commit — a merge's
   * aggregate file list can report a rename that no individual commit of the
   * merged branch carries. Rejects when the files could not be listed.
   */
  async commitFileChange(path: string, sha: string): Promise<CommitFileChange | null> {
    const slug = this._slug();
    if (!slug) return null;
    const files = await this.changedFiles(slug, sha);
    return files.find((file) => file.path === path) ?? null;
  }

  /** Drops the Branch Explorer graph and cancels any load in flight. */
  clearBranchGraph(): void {
    this.graphRun++;
    this.graphSizesRun++;
    this.graphTagsRun++;
    this._branchGraph.set(null);
    this._graphSizes.set(null);
    this._graphTags.set(null);
    this._graphFiles.set(new Map());
    this.graphPages.clear();
    this.graphCommits.clear();
    this.graphHeads.clear();
    this.graphCommitSource.clear();
    this.graphOmitsParents = false;
    this.graphConfirmedRoots.clear();
  }

  /** Folds one fetched page into the graph's DAG and paging bookkeeping. */
  private mergeGraphPage(branch: string, commits: readonly CommitInfo[], page: number): void {
    for (const commit of commits) {
      if (!this.graphCommits.has(commit.sha)) {
        this.graphCommits.set(commit.sha, commit);
        this.graphCommitSource.set(commit.sha, branch);
      }
    }
    this.cacheCommits(commits);
    // The first page's first commit is the branch tip (providers list newest first).
    if (page === 1 && commits.length > 0) this.graphHeads.set(branch, commits[0].sha);
    this.graphPages.set(branch, { page, hasMore: commits.length === GRAPH_PAGE_SIZE });
  }

  private publishGraph(status: 'ready' | 'loading-more', message?: string): void {
    const commits = [...this.graphCommits.values()];
    // A bulk listing that reports no parents (Azure DevOps) leaves most commits
    // parentless — a real history has roughly one root. Well above that share,
    // the data is missing rather than the repository being all roots. The
    // verdict is sticky: resolving one batch drops the share below the
    // threshold, but the remaining parentless commits are still unresolved
    // listings (not roots), so the graph keeps offering "Connect commits"
    // until every one is resolved or confirmed to be a genuine root.
    const parentless = commits.reduce((n, c) => n + (c.parentShas.length === 0 ? 1 : 0), 0);
    if (commits.length > 1 && parentless * 2 > commits.length) this.graphOmitsParents = true;
    const parentsMissing =
      this.graphOmitsParents &&
      commits.some((c) => c.parentShas.length === 0 && !this.graphConfirmedRoots.has(c.sha));
    this._branchGraph.set({
      status,
      commits,
      heads: new Map(this.graphHeads),
      hasMore: [...this.graphPages.values()].some((paging) => paging.hasMore),
      ...(parentsMissing ? { parentsMissing } : {}),
      ...(message ? { message } : {}),
    });
  }

  /**
   * Fills in the parents of graph commits the bulk listing left parentless
   * (Azure DevOps reports parents only on single-commit reads) — one request
   * per commit, newest first, capped at {@link GRAPH_PAGE_SIZE} per run, so
   * the connections appear without this being an automatic request storm.
   * A failure stops the run and is surfaced on the graph; everything resolved
   * so far keeps its edges.
   */
  async resolveGraphParents(): Promise<void> {
    const slug = this._slug();
    if (!slug || this._branchGraph()?.status !== 'ready') return;
    const targets = [...this.graphCommits.values()]
      .filter(
        (commit) => commit.parentShas.length === 0 && !this.graphConfirmedRoots.has(commit.sha),
      )
      .sort((a, b) => Date.parse(b.authoredAt) - Date.parse(a.authoredAt))
      .slice(0, GRAPH_PAGE_SIZE);
    if (targets.length === 0) return;

    const run = this.graphRun;
    this.publishGraph('loading-more');
    let failure: string | undefined;
    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < targets.length && run === this.graphRun && failure === undefined) {
        const target = targets[index++];
        try {
          const full = await this.ask(slug, (provider) => provider.getCommit(slug, target.sha));
          if (run !== this.graphRun) return;
          // Still no parents on a single-commit read: a genuine root, never
          // re-fetched and no reason to keep offering resolution for it.
          if (full.parentShas.length === 0) this.graphConfirmedRoots.add(full.sha);
          this.graphCommits.set(target.sha, full);
          this.cacheCommits([full]);
        } catch (error) {
          if (run !== this.graphRun) return;
          failure = toRepoProviderError(error).message;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(CO_CHANGE_PREFETCH, targets.length) }, () => worker()),
    );
    if (run !== this.graphRun) return;
    this.publishGraph('ready', failure);
  }

  /**
   * Filters the history panel to the commits that changed a line range:
   * starting at `anchorSha` (whose version the range refers to), the file's
   * history is walked pairwise with the minimal diff — `git log -L` in
   * spirit. A commit is kept when its step touched the tracked range; the
   * range is then remapped onto the older version and followed further.
   * The walk ends where the range was introduced, or pauses at the end of
   * the loaded history pages ({@link extendLineTrace} continues it).
   */
  async startLineTrace(path: string, anchorSha: string, range: LineRange): Promise<void> {
    if (!this._slug() || this._phase() !== 'ready') return;
    const active = this._lineTrace();
    if (
      active &&
      active.status !== 'error' &&
      active.path === path &&
      active.anchorSha === anchorSha &&
      active.range.start === range.start &&
      active.range.end === range.end
    ) {
      return;
    }

    const run = ++this.traceRun;
    this.traceResume = null;
    this.originRun++;
    this._traceOrigins.set(null);
    this._lineTrace.set({
      status: 'computing',
      path,
      anchorSha,
      range,
      commits: [],
      hits: [],
      scanned: 0,
      truncated: false,
      origin: null,
    });
    const fail = (message: string): void =>
      this._lineTrace.set({ ...this._lineTrace()!, status: 'error', message });

    const seq = this.loadSeq;
    const live = (): boolean => seq === this.loadSeq && run === this.traceRun;
    let place: number;
    try {
      ({ place } = await this.historyTo(path, anchorSha, live));
    } catch (error) {
      if (live()) fail(toRepoProviderError(error).message);
      return;
    }
    if (live()) await this.walkLineTrace(run, path, place, range);
  }

  /** Continues a trace that paused at the end of the loaded history pages. */
  async extendLineTrace(): Promise<void> {
    const state = this._lineTrace();
    const resume = this.traceResume;
    if (!state || state.status !== 'ready' || !state.truncated || !resume) return;

    const run = ++this.traceRun;
    this._lineTrace.set({
      ...state,
      status: 'computing',
      truncated: false,
      message: undefined,
    });
    const seq = this.loadSeq;
    const { error } = await this.histories.loadMore(state.path);
    if (seq !== this.loadSeq || run !== this.traceRun || !this._lineTrace()) return;
    if (error !== null) {
      this._lineTrace.set({ ...state, message: error }); // as it was, to be tried again
      return;
    }
    await this.walkLineTrace(run, state.path, resume.index, resume.range);
  }

  /** Drops the per-hunk history filter and any walk still running. */
  clearLineTrace(): void {
    this.traceRun++;
    this.traceResume = null;
    this._lineTrace.set(null);
    this.originRun++;
    this._traceOrigins.set(null);
  }

  /** Drops any per-folder ownership result and cancels a scan in progress. */
  clearFolderOwnership(): void {
    this.folderRun++;
    this._folderScan.set(null);
  }

  /** Folds the files a folder scan has blamed into its ownership figures. */
  private summarizeScan({ blames, ...scan }: FolderScan): FolderOwnershipState {
    const authors = this.authors();
    return {
      ...scan,
      summary: summarizeOwnership(
        blames.flatMap((blame) => blame.lines),
        authors,
      ),
      riskFiles: computeOwnershipRisk(blames, authors),
    };
  }

  /**
   * Folds a folder ownership summary from blame **already in cache** — no
   * history walk, no requests. Returns a ready result only when every file the
   * scan would cover (the capped, largest-first selection under `folderPath`)
   * is already blamed, so the "Folder · …" chart can be shown for free instead
   * of the opt-in "Scan this folder" prompt — for networked providers too.
   * Returns null while any of those files is still unblamed, so the prompt
   * stays until a scan (or enough browsing) has produced the data. Pure read of
   * the entry/blame signals, so it stays reactive inside a computed.
   */
  folderOwnershipFromCache(folderPath: string): FolderOwnershipState | null {
    const { files, capped, total } = selectOwnershipFiles(
      this._entries(),
      folderPath,
      FOLDER_OWNERSHIP_CAP,
    );
    if (files.length === 0) return null;
    const cached = this._blames();
    const blames: FolderScan['blames'][number][] = [];
    for (const { path } of files) {
      const blame = cached.get(fileKey(path, null));
      if (blame?.status !== 'ready') return null;
      blames.push({ path, lines: blame.lines });
    }
    return this.summarizeScan({
      status: 'ready',
      path: folderPath,
      blames,
      filesTotal: files.length,
      filesScanned: files.length,
      matchedTotal: total,
      capped,
      files: files.map((f) => f.path),
      fromCache: true,
    });
  }

  /**
   * Blames every file under `folderPath` (capped — this is request-heavy) and
   * folds their attribution into one authorship summary, publishing after each
   * file so the panel fills in progressively. Reuses the per-file blame cache,
   * so files already annotated are free, and is cancelled by navigation or a
   * superseding scan via the run/sequence guards.
   */
  async computeFolderOwnership(folderPath: string, options?: { all?: boolean }): Promise<void> {
    if (this._phase() !== 'ready') return;
    const cap = options?.all ? Number.POSITIVE_INFINITY : FOLDER_OWNERSHIP_CAP;
    const { files, capped, total } = selectOwnershipFiles(this._entries(), folderPath, cap);
    const paths = files.map((f) => f.path);

    const run = ++this.folderRun;
    const seq = this.loadSeq;
    const live = (): boolean => seq === this.loadSeq && run === this.folderRun;

    const blames: FolderScan['blames'][number][] = [];
    let scanned = 0;
    const publish = (status: FolderScan['status'], message?: string): void =>
      this._folderScan.set({
        status,
        path: folderPath,
        blames: [...blames],
        filesTotal: files.length,
        filesScanned: scanned,
        matchedTotal: total,
        capped,
        files: paths,
        message,
      });

    if (files.length === 0) {
      publish('ready', 'No files in this folder.');
      return;
    }

    publish('computing');

    // Blaming each file first needs that file's history. Providers that read a
    // full local database can precompute every path's history in one walk —
    // far cheaper than the per-file history requests this loop would otherwise
    // fire (one whole-history walk per file). Done under the 'computing' state
    // so the panel shows progress meanwhile. Best-effort: networked providers
    // don't implement it, and a failure just falls back to per-file loading.
    const slug = this._slug();
    if (slug) {
      const provider = this.registry.byId(slug.provider);
      if (provider.primeHistories) {
        try {
          await provider.primeHistories(slug, this.ref() ?? 'HEAD');
        } catch {
          // Ignore — blame will load each file's history the slower way.
        }
        if (!live()) return;
      }
    }

    // Blame the files with bounded concurrency: each file's blame is independent,
    // so overlapping a handful turns N sequential history+blob walks into roughly
    // N / limit. The summary and risk list aggregate and re-sort their inputs, so
    // the published result is identical regardless of which file finishes first.
    // A failure (a request limit, a lost folder) would meet the other files, too.
    let next = 0;
    let failure: string | undefined;
    const worker = async (): Promise<void> => {
      while (live() && failure === undefined && next < files.length) {
        const entry = files[next++];
        // Waits for a blame of this file that is already running (e.g. the
        // open file's own), so only finished attributions are aggregated.
        await this.loadBlame(entry.path, null, live);
        if (!live()) return;
        const key = fileKey(entry.path, null);
        const blame = this._blames().get(key);
        const file = this._files().get(key);
        // Some hosts list a submodule like a file, and then there is nothing to read.
        const absent = file?.status === 'error' && file.kind === 'not-found';
        if (blame?.status === 'error' && !absent) {
          failure ??= blame.message;
          return;
        }
        if (blame?.status === 'ready') blames.push({ path: entry.path, lines: blame.lines });
        scanned++;
        publish('computing');
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(FOLDER_OWNERSHIP_CONCURRENCY, files.length) }, () => worker()),
    );
    if (!live()) return;
    publish(failure === undefined ? 'ready' : 'error', failure);
  }

  /** Drops both co-change results (repo-wide + filter) and cancels their walks. */
  clearCoChange(): void {
    this.coChangeRun++;
    this.focusRun++;
    this.renewWalk.clear();
    this._coChange.set(null);
    this._coupleFocus.set(null);
  }

  /** Removes the coupling file filter, keeping the repo-wide analysis intact. */
  clearCoupleFocus(): void {
    this.focusRun++;
    this.renewWalk.delete('focus');
    this._coupleFocus.set(null);
  }

  /** Drops the survival analysis and cancels its walk. */
  clearSurvival(): void {
    this.survivalRun++;
    this._survival.set(null);
    this.survivalLifetimes = null;
  }

  /**
   * Re-bucket the Age cohort stack (week / month / year) without re-walking
   * history: only the cohort stack of the last report is rebuilt from the retained
   * lifetimes (O(lines)), also while a walk is in flight. A no-op when nothing has
   * been analysed yet.
   */
  setCohortBucket(bucket: CohortBucket): void {
    if (this._cohortBucket() === bucket) return;
    this._cohortBucket.set(bucket);
    const state = this._survival();
    const lines = this.survivalLifetimes;
    if (!state || !lines) return;
    // Only the cohort stack depends on the grain — keep the (unchanged) curve,
    // author shares and counts so a slider move stays O(lines), never a full
    // Kaplan–Meier re-sort that could freeze the tab on a large repo.
    const cohorts = cohortStackFor(lines, this.survivalNow, bucket);
    this._survival.set({ ...state, report: { ...state.report, cohorts } });
  }

  /**
   * Repo-wide co-change: walks recent commits (up to
   * {@link CO_CHANGE_COMMIT_CAP}, or the whole history with `all`) and surfaces
   * hotspots plus the strongest coupling overall.
   *
   * Merge commits are passed over, like `git log --no-merges`: a merge's file
   * list is its diff against the first parent, i.e. everything the merged
   * branch changed, so counting it would count each of the branch's changes a
   * second time and credit them to whoever merged. (Listings without parents,
   * Azure DevOps, cannot tell merges apart.)
   */
  computeCoChange(options?: { all?: boolean }): Promise<void> {
    return this.walkCoChange({
      cap: options?.all ? Number.POSITIVE_INFINITY : CO_CHANGE_COMMIT_CAP,
      target: 'overview',
    });
  }

  /**
   * Filters coupling by a file: walks `path`'s **full** history, across renames
   * (one file, so usually far fewer commits than the repo) for the complete list
   * of what changes together with it. Published separately, so the repo-wide
   * overview survives and the filter can be cleared.
   */
  computeCoChangeFor(path: string): Promise<void> {
    return this.walkCoChange({
      focus: path,
      cap: FILE_COCHANGE_COMMIT_CAP,
      minSupport: 1,
      target: 'focus',
    });
  }

  /**
   * The shared co-change walk: pages commits (those of `focus` only, if given),
   * fetches each one's changed files (cached per sha — request-heavy) and turns
   * them into the one dataset all analyses run on, publishing as it streams to
   * the overview or filter signal. Cancelled by navigation or a superseding run
   * via the guards.
   */
  private async walkCoChange(options: {
    readonly cap: number;
    readonly target: 'overview' | 'focus';
    readonly focus?: string;
    readonly minSupport?: number;
  }): Promise<void> {
    const slug = this._slug();
    if (!slug || this._phase() !== 'ready') return;

    const { cap, target, focus, minSupport } = options;
    const sink = target === 'focus' ? this._coupleFocus : this._coChange;
    const seq = this.loadSeq;
    const run = target === 'focus' ? ++this.focusRun : ++this.coChangeRun;
    const live = (): boolean =>
      seq === this.loadSeq && run === (target === 'focus' ? this.focusRun : this.coChangeRun);
    this.renewWalk.delete(target);

    const commits: WalkedCommit[] = [];
    let mergesSkipped = 0;
    // Set once the beginning of the history is reached, so a walk that ends
    // exactly at the cap is reported complete rather than partial.
    let complete = false;
    const walk = (): HistoryWalk => ({
      commits,
      focus,
      limit: Number.isFinite(cap) ? cap : null,
      complete,
      mergesSkipped,
    });

    // The heavy aggregation runs off the main thread (a Web Worker, when
    // available) without queueing: a request while one is in flight just
    // supersedes the previous, and the terminal 'ready'/'error' run is awaited
    // so the published state always reflects every commit walked. Stale runs
    // from a superseded walk are dropped by the `live()` guard.
    type Frame = Pick<CoChangeState, 'status' | 'message' | 'incomplete'>;
    let running: Promise<void> | null = null;
    let queued: Frame | null = null;
    let authors: AuthorIndex | null = null;
    const publish = (frame: Frame): Promise<void> => {
      queued = frame;
      running ??= (async () => {
        try {
          while (queued && live()) {
            const next: Frame = queued;
            queued = null;
            const context = this.historyContext();
            authors = context.authors;
            const history = buildHistory(walk(), context);
            try {
              const analyses = await this.analysis.run({
                history,
                sizes: this.fileSizes(),
                truncated: this._truncated(),
                minSupport,
              });
              if (!live()) return;
              sink.set({ ...next, history, ...analyses });
            } catch (error) {
              // Evaluating the same commits again would fail the same way, so
              // say so here instead of leaving the view on "computing".
              if (!live()) return;
              const reason = error instanceof Error ? error.message : String(error);
              const message = `The analysis failed: ${reason}`;
              sink.set({ status: 'error', message, history, ...EMPTY_AGGREGATE });
            }
          }
        } finally {
          running = null;
        }
      })();
      return running;
    };
    const finish = (frame: Frame): Promise<void> => {
      this.renewWalk.set(target, () => {
        if (this.authors() !== authors) void publish(frame);
      });
      return publish(frame);
    };

    // A synchronous first frame so the view shows progress immediately; the
    // heavy aggregation streams in off-thread.
    const previous = sink();
    sink.set({
      status: 'computing',
      history: buildHistory(walk(), this.historyContext()),
      ...EMPTY_AGGREGATE,
    });
    try {
      await this.loadPeople();
      if (!live()) return;

      // A single file's history goes on under its previous name, from the commit
      // before the rename, like `git log --follow`.
      let ref = this.ref() ?? undefined;
      let path = focus;
      for (let page = 1; !complete && commits.length < cap; ) {
        const options = { ref, path, perPage: WALK_PAGE_SIZE, page };
        const listed = await this.ask(slug, (provider) => provider.listCommits(slug, options));
        if (!live()) return;
        this.cacheCommits(listed);
        // Merges are passed over; see computeCoChange.
        const own = listed.filter((commit) => commit.parentShas.length <= 1);
        // Bounded by the remaining cap, so no file list is fetched in vain —
        // that would be wasted provider quota on hosted repos.
        const batch = own.slice(0, cap - commits.length);

        const before = commits.length;
        let previousName: string | null = null;
        for await (const [commit, changes] of prefetched(batch, CO_CHANGE_PREFETCH, ({ sha }) =>
          this.walkedFiles(slug, sha),
        )) {
          if (!live()) return;
          commits.push({ commit, changes });
          if (commits.length % 5 === 0) void publish({ status: 'computing' });
          const arrival = path && changes.find((change) => change.path === path);
          previousName = arrival ? renamedFrom(arrival) : null;
          if (previousName) break;
        }

        const wholePage = !previousName && batch.length === own.length;
        const end = wholePage
          ? listed.length
          : listed.indexOf(commits[commits.length - 1].commit) + 1;
        mergesSkipped += end - (commits.length - before);

        if (previousName) {
          const renamedIn = commits[commits.length - 1].commit.sha;
          const [parent] = (await this.resolveCommit(slug, renamedIn)).parentShas;
          if (!live()) return;
          if (parent === undefined) break; // nothing says where the history goes on
          [ref, path, page] = [parent, previousName, 1];
        } else {
          // A short page is the end of the history, provided it was read whole.
          complete = wholePage && listed.length < WALK_PAGE_SIZE;
          page++;
        }
      }
      await this.findMissingFiles(slug, walk, live);
      if (!live()) return;
      const empty = focus ? 'No history found for this file.' : 'No commit history found.';
      await finish({ status: 'ready', message: commits.length === 0 ? empty : undefined });
    } catch (error) {
      if (!live()) return; // a cleared/superseded walk must not resurrect state
      const message = toRepoProviderError(error).message;
      // "Load all" that got nowhere leaves the overview it was meant to extend.
      if (
        commits.length === 0 &&
        previous?.status === 'ready' &&
        previous.history.scope.focus === focus
      ) {
        sink.set({ ...previous, incomplete: message });
        return;
      }
      // Blocked mid-walk but results were already gathered: publish them as a
      // partial (ready) state with the reason, so the panel stays explorable
      // instead of replacing every collected metric with a blocking error.
      await finish(
        commits.length === 0
          ? { status: 'error', message }
          : { status: 'ready', incomplete: message },
      );
    }
  }

  /**
   * Looks up where the files went that are gone today although the walk does not
   * show why. A single file's walk misses the renames of the files that changed
   * with it whenever it had no part in them; a walk over recent commits misses
   * one that is older than what a parallel branch did to the old path. The rename
   * is the last commit that touched that path, such branches aside. Best effort,
   * most frequent files first: what is not found keeps its old name.
   */
  private async findMissingFiles(
    slug: RepoSlug,
    walk: () => HistoryWalk,
    live: () => boolean,
  ): Promise<void> {
    const provider = this.registry.byId(slug.provider);
    const ref = this.ref() ?? undefined;
    const lookedUp = new Set<string>();
    try {
      for (let requests = 0; requests < MISSING_FILE_REQUESTS; requests++) {
        // Asked again each time: one directory move explains many files, and a
        // file may have been renamed more than once.
        const path = missingFiles(walk(), this.historyContext()).find((p) => !lookedUp.has(p));
        if (path === undefined) return;
        lookedUp.add(path);
        const last = await provider.listCommits(slug, { ref, path, perPage: MISSING_FILE_COMMITS });
        if (!live()) return;
        this.cacheCommits(last);
        for (const { sha } of last) {
          requests++;
          const changes = await this.walkedFiles(slug, sha); // takes note of departures
          if (!live()) return;
          const gone = (change: CommitFileChange): boolean =>
            renamedFrom(change) === path || (change.path === path && isRemoval(change));
          if (changes.some(gone)) break;
        }
      }
    } catch {
      // Out of requests or offline; the walk itself is complete.
    }
  }

  /** What a dataset needs to know beyond its own walk. */
  private historyContext(): HistoryContext {
    const entries = this.entriesByPath();
    const truncated = this._truncated();
    return {
      authors: this.authors(),
      // A file missing from a truncated listing may well be there.
      exists: (path) => truncated || entries.has(path),
      isGenerated: (path) => {
        let generated = this.generatedPaths.get(path);
        if (generated === undefined) {
          generated = isGeneratedFile(path);
          this.generatedPaths.set(path, generated);
        }
        return generated;
      },
      renamedTo: (path) => this.departures.get(path)?.to,
    };
  }

  /**
   * Code survival & age cohorts ("Git of Theseus"): walks the **whole** history
   * forward, keeping a cohort tag per live line of every file. Each commit's
   * changed files are re-fetched and diffed against the running snapshot — added
   * lines are born, removed lines die (recording their lifetime), survivors at
   * the tip are right-censored — and the lifetimes folded into the cohort stack,
   * the authorship share and a Kaplan–Meier survival curve. One content request
   * per changed file per commit, so it is heavy on hosted providers (add a token)
   * and cheap on local repositories. Streams as it goes; cancelled by navigation
   * or a superseding run.
   */
  async computeSurvival(): Promise<void> {
    const slug = this._slug();
    if (!slug || this._phase() !== 'ready') return;
    const provider = this.registry.byId(slug.provider);
    const ref = this.ref() ?? undefined;

    const run = ++this.survivalRun;
    const seq = this.loadSeq;
    const live = (): boolean => seq === this.loadSeq && run === this.survivalRun;

    /** A cohort tag shared by every line one commit introduces. */
    interface Tag {
      readonly bornAt: number;
      readonly author: CommitInfo;
    }
    /** The running snapshot of one file: its current lines and their owning tags. */
    interface Tracked {
      lines: string[];
      tags: Tag[];
    }

    const dead: LineLifetime[] = [];
    const files = new Map<string, Tracked>();
    let scanned = 0;
    let total = 0;
    let read = 0;

    // Lifetimes = recorded deaths + every still-live tag (censored at the tip).
    const lifetimes = (): LineLifetime[] => {
      const all = dead.slice();
      for (const tracked of files.values()) {
        for (const tag of tracked.tags) {
          all.push({ bornAt: tag.bornAt, author: tag.author, diedAt: null });
        }
      }
      return all;
    };

    // Survivors are right-censored at the tip commit's time, not wall-clock now,
    // so an archived or old ref is not read as if its code survived until today.
    let now = Date.now();
    // Retain the lifetimes + tip time so the cohort granularity can be changed
    // at any time (setCohortBucket) without re-walking — only the report's cohort
    // stack is rebuilt.
    const reportFrom = (): SurvivalReport => {
      const lines = lifetimes();
      this.survivalLifetimes = lines;
      this.survivalNow = now;
      this.survivalAuthors = this.authors();
      return summarizeSurvival(lines, this.survivalAuthors, {
        now,
        bucket: this._cohortBucket(),
      });
    };
    /** Shows how far the walk is, with the last report unless there is a new one. */
    const publish = (
      status: SurvivalState['status'],
      message?: string,
      report = this._survival()!.report,
    ): void => this._survival.set({ status, scanned, total, read, report, message });

    publish('reading', 'Reading history…', reportFrom());
    try {
      await this.loadPeople();
      if (!live()) return;

      // 1. Page the whole history (cheap metadata), then walk it oldest-first.
      const commits: CommitInfo[] = [];
      for (let page = 1; ; page++) {
        const batch = await provider.listCommits(slug, { ref, perPage: WALK_PAGE_SIZE, page });
        if (!live()) return;
        if (batch.length === 0) break;
        this.cacheCommits(batch);
        commits.push(...batch);
        read = commits.length;
        publish('reading', `Reading history… ${plural(commits.length, 'commit')}`);
        if (batch.length < WALK_PAGE_SIZE) break;
      }
      if (commits.length === 0) {
        publish('ready', 'No commit history found.');
        return;
      }

      // Walk the **first-parent chain** (a clean linear sequence of tree states),
      // so side-branch commits fold into the merge that brings them to the
      // mainline instead of being applied to the snapshot out of order. Some
      // providers omit parents in their commit lists (e.g. Azure DevOps); resolve
      // them on demand so the chain stays real rather than collapsing to a guess.
      const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
      const chain: CommitInfo[] = [];
      const seen = new Set<string>();
      let cursor: CommitInfo | undefined = commits[0]; // newest reachable = the tip
      while (cursor && !seen.has(cursor.sha)) {
        seen.add(cursor.sha);
        chain.push(cursor);
        let parents: readonly string[] = cursor.parentShas;
        if (parents.length === 0) {
          parents = (await this.resolveCommit(slug, cursor.sha)).parentShas;
          if (!live()) return;
        }
        const parent: string | undefined = parents[0];
        cursor = parent ? bySha.get(parent) : undefined;
      }
      const walk = chain.reverse(); // oldest → newest along the mainline
      total = walk.length;
      const tipTime = Date.parse(commits[0].authoredAt);
      if (!Number.isNaN(tipTime)) now = tipTime;

      // 2. Forward walk. The per-commit changed-file lists (carrying GitHub's
      // inline patches) are prefetched with bounded concurrency so the requests
      // overlap instead of running one at a time, and each file's new content is
      // rebuilt from its patch — so the common path makes no per-file blob
      // request at all (one request per commit instead of one per changed file).
      const fileLists: (Promise<readonly CommitFileChange[]> | undefined)[] = new Array(
        walk.length,
      );
      let started = 0;
      const prefetch = (limit: number): void => {
        while (started < walk.length && started < limit) {
          const promise = provider.getCommitFiles(slug, walk[started].sha);
          void promise.catch(() => {}); // mark handled; the in-order await still surfaces the error
          fileLists[started++] = promise;
        }
      };
      prefetch(SURVIVAL_PREFETCH);

      let walkClock = Number.NEGATIVE_INFINITY;
      let nextPublish = Date.now() + SURVIVAL_PUBLISH_MS;
      let nextReport = 0;
      for (let index = 0; index < walk.length; index++) {
        const commit = walk[index];
        // A provider failure (rate limit, network) must surface as an error, not
        // be swallowed into an empty change set that silently corrupts the report.
        const changes = await fileLists[index]!;
        fileLists[index] = undefined; // release the buffered result
        if (!live()) return;
        prefetch(index + 1 + SURVIVAL_PREFETCH); // keep the request window full

        const authored = Date.parse(commit.authoredAt);
        // Clamp commit times to be monotonically non-decreasing along the chain,
        // so a rebased / cherry-picked / backdated commit can never record a death
        // before the line's birth (diedAt < bornAt → negative cohort counts). An
        // undated commit still applies (keeping the snapshot in sync) — it borrows
        // the running clock rather than being skipped.
        if (!Number.isNaN(authored)) walkClock = Math.max(walkClock, authored);
        const commitTime = Number.isFinite(walkClock) ? walkClock : 0;
        now = commitTime; // censor survivors at the latest observed commit, not wall-clock now
        const tag: Tag = { bornAt: commitTime, author: commit };

        // Resolve each change against the **pre-commit** snapshot (we don't mutate
        // `files` until the whole commit is computed). New content comes from the
        // inline patch when present, else a blob fetch.
        // A tracked file can leave the analyzed set *without dying* — when it is
        // renamed into a generated/ignored path (e.g. `git mv src/app.ts
        // dist/app.js`). Those lines are **censored** (observed alive until now,
        // then unobservable), never counted as deaths and never left tracked on
        // the vacated source path.
        const movedIntoIgnored: string[] = []; // source paths vacated into an ignored path
        const ignoredAdds: CommitFileChange[] = []; // generated adds — possible move sinks
        const linesEqual = (a: readonly string[], b: readonly string[]): boolean =>
          a.length === b.length && a.every((line, i) => line === b[i]);
        const censorIntoIgnored = (tags: readonly Tag[], sourcePath: string): void => {
          for (const owner of tags) {
            if (owner) {
              dead.push({
                bornAt: owner.bornAt,
                author: owner.author,
                diedAt: null,
                censoredAt: commitTime,
              });
            }
          }
          movedIntoIgnored.push(sourcePath);
        };

        const resolved: {
          change: CommitFileChange;
          movedFrom: string | null;
          oldLines: readonly string[];
          oldTags: Tag[];
          newLines: readonly string[] | null; // null = binary / too large
          skip: boolean;
        }[] = [];
        for (const change of changes) {
          // Hold generated/vendored files (lockfiles, dist/, minified bundles …)
          // out of the lifetimes, exactly as the rest of Insights does, so they
          // don't dominate the cohort, half-life and authorship charts.
          if (isGeneratedFile(change.path)) {
            // A tracked file renamed straight into an ignored path: censor its
            // lines and vacate the old path rather than record false deaths.
            // Normally this is one rename (previousPath set); where the provider
            // did not spot it, it is this ignored add plus a separate removal we
            // reconcile by content below. Plain generated adds/edits never enter
            // the lifetimes at all.
            const src =
              change.previousPath && change.previousPath !== change.path
                ? change.previousPath
                : null;
            const tracked = src ? files.get(src) : undefined;
            if (tracked) censorIntoIgnored(tracked.tags, src!);
            else if (!change.previousPath && /^add|copy/i.test(change.status))
              ignoredAdds.push(change);
            continue;
          }
          // Only a **rename** carries the source's tracked snapshot; a **copy** or
          // a freshly **added** file starts from empty.
          const isCopy = /copy|copied/i.test(change.status);
          const movedFrom =
            !isCopy && change.previousPath && change.previousPath !== change.path
              ? change.previousPath
              : null;
          const isAdd = !change.previousPath && /^add/i.test(change.status);
          const previous = isAdd ? undefined : files.get(movedFrom ?? change.path);
          const oldLines = previous?.lines ?? [];
          const oldTags = previous?.tags ?? [];
          const newLines = await this.resolveNewLines(change, oldLines, commit.sha);
          if (!live()) return;
          resolved.push({ change, movedFrom, oldLines, oldTags, newLines, skip: false });
        }

        // Detect renames the provider didn't flag with a `previousPath`: a file
        // moved over an existing one, or a commit that moves too many files for
        // the local provider to compare them all. Pairing carries the lines'
        // age/author across the move instead of recording deaths and rebirths
        // (which would reset code age on the repos we advertise as the cheap path).
        type Resolved = (typeof resolved)[number];
        const isRemovedSource = (r: Resolved): boolean =>
          !r.movedFrom &&
          r.oldLines.length > 0 &&
          r.newLines !== null &&
          r.newLines.length === 0 &&
          /remov|delet/i.test(r.change.status);
        // A rename target the provider didn't flag: a freshly **added** file, or a
        // **modified** file that a `git mv -f old existing` overwrote with the
        // source's content (its own pre-commit lines are then retired).
        const isAddedTarget = (r: Resolved): boolean =>
          !r.change.previousPath &&
          /^add/i.test(r.change.status) &&
          r.newLines !== null &&
          r.newLines.length > 0;
        const isOverwriteTarget = (r: Resolved): boolean =>
          !r.change.previousPath &&
          /modif|chang/i.test(r.change.status) &&
          r.newLines !== null &&
          r.newLines.length > 0 &&
          // The content must really have changed. A mode-only / no-op "modified"
          // entry still holds its own lines, so pairing a deleted duplicate into
          // it would wrongly retire that file's lines and swap its age/author for
          // the deletion's.
          !linesEqual(r.oldLines, r.newLines);
        const pairRename = (target: Resolved, source: Resolved): void => {
          // An overwritten (modified) target's own pre-commit lines die here; an
          // added target has none. The target then carries the source's snapshot,
          // so its content keeps the moved lines' age and author.
          for (const owner of target.oldTags) {
            if (owner) {
              dead.push({ bornAt: owner.bornAt, author: owner.author, diedAt: commitTime });
            }
          }
          target.movedFrom = source.change.path; // the source path is vacated by the rename
          target.oldLines = source.oldLines;
          target.oldTags = source.oldTags;
          source.skip = true; // its removal *is* the rename, not a deletion
        };

        // An unflagged move of a tracked file into an ignored path arrives as a
        // removal plus the ignored add collected above (no previousPath linking
        // them). Match the add's content to an unpaired removed source and censor
        // it — those lines left the analyzed set, they did not die. Runs before
        // the rename passes so a censored source can't also be paired as a normal
        // move, and only when such a move is possible, so ordinary lockfile/dist
        // churn (no coincident removal) still costs nothing.
        if (ignoredAdds.length > 0) {
          const removedSources = resolved.filter((r) => isRemovedSource(r) && !r.skip);
          if (
            removedSources.length > 0 &&
            ignoredAdds.length * removedSources.length <= SURVIVAL_RENAME_PAIR_LIMIT
          ) {
            const byContent = new Map<string, Resolved[]>();
            for (const r of removedSources) {
              const key = r.oldLines.join('\n');
              const queue = byContent.get(key);
              if (queue) queue.push(r);
              else byContent.set(key, [r]);
            }
            for (const add of ignoredAdds) {
              const lines = await this.resolveNewLines(add, [], commit.sha);
              if (!live()) return;
              if (lines === null || lines.length === 0) continue;
              const source = byContent.get(lines.join('\n'))?.shift();
              if (source) {
                source.skip = true; // its removal *is* the move into the ignored path
                censorIntoIgnored(source.oldTags, source.change.path);
              }
            }
          }
        }

        // 1) Exact content (a pure `git mv`, incl. mass moves of identical files
        // and overwrite targets) — cheap, matched through a per-content **queue**
        // so several identical sources each pair with their own target.
        const removedByContent = new Map<string, Resolved[]>();
        for (const item of resolved) {
          if (!isRemovedSource(item) || item.skip) continue; // a source censored into an ignored path is spent
          const key = item.oldLines.join('\n');
          const queue = removedByContent.get(key);
          if (queue) queue.push(item);
          else removedByContent.set(key, [item]);
        }
        if (removedByContent.size > 0) {
          for (const item of resolved) {
            if (item.movedFrom || (!isAddedTarget(item) && !isOverwriteTarget(item))) continue;
            const queue = removedByContent.get(item.newLines!.join('\n'));
            if (!queue) continue;
            let source: Resolved | undefined;
            while (queue.length > 0) {
              const candidate = queue.shift()!;
              if (!candidate.skip && candidate !== item) {
                source = candidate;
                break;
              }
            }
            if (source) pairRename(item, source);
          }
        }

        // 2) Similarity (a rename that also edited the file) — bounded greedy
        // best-match above a threshold, like git's own rename detection. Only
        // **added** targets, so a routine edit isn't mistaken for a move-overwrite.
        const looseRemoved = resolved.filter((r) => isRemovedSource(r) && !r.skip);
        const looseAdded = resolved.filter((r) => isAddedTarget(r) && !r.movedFrom);
        if (
          looseRemoved.length > 0 &&
          looseAdded.length > 0 &&
          looseRemoved.length * looseAdded.length <= SURVIVAL_RENAME_PAIR_LIMIT
        ) {
          const candidates: { added: Resolved; source: Resolved; score: number }[] = [];
          const sourceTexts = looseRemoved.map((source) => source.oldLines.join('\n'));
          for (const added of looseAdded) {
            const newCount = added.newLines!.length;
            const newText = added.newLines!.join('\n');
            for (let i = 0; i < looseRemoved.length; i++) {
              const source = looseRemoved[i];
              // lineSimilarity is bounded by the line-count ratio (shared lines
              // can't outnumber the shorter file), so a pair whose sizes are too
              // far apart can never reach the threshold — skip it without paying
              // for a full Myers diff of two large, unrelated files.
              const shorter = Math.min(source.oldLines.length, newCount);
              const longer = Math.max(source.oldLines.length, newCount);
              if (shorter < longer * SURVIVAL_RENAME_SIMILARITY) continue;
              const score = lineSimilarity(sourceTexts[i], newText);
              if (score >= SURVIVAL_RENAME_SIMILARITY) candidates.push({ added, source, score });
            }
          }
          candidates.sort((a, b) => b.score - a.score);
          for (const { added, source } of candidates) {
            if (added.movedFrom || source.skip) continue; // each side pairs at most once
            pairRename(added, source);
          }
        }

        // Apply (staged): deletes before sets, so a path a rename vacated but
        // another change re-created in the same commit keeps the new file.
        const sets: [string, Tracked][] = [];
        const deletes: string[] = [...movedIntoIgnored]; // paths vacated by a move into an ignored path
        for (const { change, movedFrom, oldLines, oldTags, newLines, skip } of resolved) {
          if (skip) continue;
          if (newLines === null) {
            // Binary or past the size guard: the blob can't be read, but nothing
            // was deleted. Right-**censor** its tracked lines at this commit
            // (observed alive until now, then unobservable) instead of inventing
            // deaths or dropping them silently, then stop following the file.
            for (const owner of oldTags) {
              if (owner) {
                dead.push({
                  bornAt: owner.bornAt,
                  author: owner.author,
                  diedAt: null,
                  censoredAt: commitTime,
                });
              }
            }
            if (movedFrom) deletes.push(movedFrom);
            deletes.push(change.path);
            continue;
          }

          const ops = diffLines(oldLines, newLines);
          // A block moved within the file surfaces as remove+add; carry its tag
          // (no death, no rebirth) as blame does, so a refactor keeps its age.
          const moved = movedLinePairs(ops);
          const movedOld = new Set(moved.values());
          const newTags: Tag[] = [];
          for (const op of ops) {
            if (op.kind === 'equal') {
              newTags.push(oldTags[op.oldLine - 1]);
            } else if (op.kind === 'remove') {
              if (movedOld.has(op.oldLine)) continue; // moved within the file, not dead
              const owner = oldTags[op.oldLine - 1];
              if (owner) {
                dead.push({ bornAt: owner.bornAt, author: owner.author, diedAt: commitTime });
              }
            } else {
              const fromOld = moved.get(op.newLine);
              newTags.push(fromOld !== undefined ? oldTags[fromOld - 1] : tag);
            }
          }

          if (movedFrom) deletes.push(movedFrom); // a rename empties the old path
          if (newLines.length === 0) deletes.push(change.path);
          else sets.push([change.path, { lines: [...newLines], tags: newTags }]);
        }
        for (const path of deletes) files.delete(path);
        for (const [path, tracked] of sets) files.set(path, tracked);

        scanned++;
        const time = Date.now();
        if (time < nextPublish) continue;
        let report: SurvivalReport | undefined; // The count always goes on, a report has to be due.
        if (time >= nextReport) {
          report = reportFrom();
          const done = Date.now();
          nextReport = done + (done - time) * SURVIVAL_REPORT_PAUSE;
        }
        publish('computing', undefined, report);
        nextPublish = Date.now() + SURVIVAL_PUBLISH_MS;
      }

      const report = reportFrom();
      publish(
        'ready',
        report.trackedLines === 0 ? 'No text lines found in this history.' : undefined,
        report,
      );
    } catch (error) {
      if (!live()) return; // a cleared/superseded walk must not resurrect state
      publish('error', toRepoProviderError(error).message, reportFrom());
    }
  }

  /**
   * A changed file's lines just after a commit, for the survival walk — derived
   * **without a network request** whenever possible:
   *
   * - a removal → `[]`; a no-content-change (pure rename / mode edit) → the old
   *   lines unchanged;
   * - otherwise the provider's inline `patch` is applied to `oldLines` (the fast
   *   path: GitHub ships the diff with the commit, so no blob is fetched) — but
   *   only when its hunks apply cleanly **and** the added/removed line totals
   *   match the provider's per-file stats, so a patch truncated between hunks
   *   (a valid prefix of a larger diff) can't be mistaken for the whole thing;
   * - failing that it falls back to {@link survivalNewLines} (a blob fetch).
   *   `null` means a binary / oversized blob that can't be followed.
   */
  private async resolveNewLines(
    change: CommitFileChange,
    oldLines: readonly string[],
    sha: string,
  ): Promise<readonly string[] | null> {
    if (/remov|delet/i.test(change.status)) return [];
    // "No content change" carries the old lines — but a **copy** has no tracked
    // old side (its `oldLines` is the empty target), so it must still fetch the
    // copied content to record those lines as new births.
    const isCopy = /copy|copied/i.test(change.status);
    if (!isCopy && change.additions === 0 && change.deletions === 0) return oldLines;
    if (change.patch !== undefined) {
      const hunks = parsePatch(change.patch);
      const applied = applyPatch(oldLines, hunks);
      if (applied && patchStatsMatch(hunks, change)) return applied; // whole diff, in hand
    }
    return this.survivalNewLines(change, sha);
  }

  /**
   * The text lines of a changed file just after a commit, fetched from the blob:
   * `[]` when the file was removed (or is genuinely absent at that commit), or
   * `null` when it is binary / too large and should stop being tracked. Fetches
   * the blob directly (bypassing the UI file cache) so a full-history walk does
   * not flood it. **Only** an expected `not-found` maps to empty — any other
   * provider failure (rate limit, network) is re-thrown so the walk fails loudly
   * instead of recording the file's lines as falsely deleted.
   */
  private async survivalNewLines(change: CommitFileChange, sha: string): Promise<string[] | null> {
    if (/remov|delet/i.test(change.status)) return [];
    const slug = this._slug();
    if (!slug) return null;
    try {
      const file = await this.registry.byId(slug.provider).getFileAtRef(slug, change.path, sha);
      return file.kind === 'text' ? splitLines(file.text) : null; // null = binary / too large
    } catch (error) {
      if (toRepoProviderError(error).kind === 'not-found') return []; // expected absence
      throw error; // rate limit / network / unknown → surface, don't corrupt the report
    }
  }

  /** Changed files of a commit (with line stats), cached per sha for all who need them. */
  private changedFiles(slug: RepoSlug, sha: string): Promise<readonly CommitFileChange[]> {
    const cached = this.commitFilesCache.get(sha);
    if (cached) return cached;
    const promise = this.ask(slug, (provider) => provider.getCommitFiles(slug, sha));
    this.commitFilesCache.set(sha, promise);
    promise.catch(() => this.commitFilesCache.delete(sha));
    return promise;
  }

  /**
   * {@link changedFiles} for the walks behind the Insights: these also learn from
   * them where files went. A commit that is only looked at must not teach them
   * that, or the results would depend on what has been opened before.
   */
  private async walkedFiles(slug: RepoSlug, sha: string): Promise<readonly CommitFileChange[]> {
    const seq = this.loadSeq;
    const changes = await this.changedFiles(slug, sha);
    if (seq === this.loadSeq) this.noteDepartures(sha, changes);
    return changes;
  }

  /** Remembers where files went, so a path in an old commit can be followed. */
  private noteDepartures(sha: string, changes: readonly CommitFileChange[]): void {
    const at = Date.parse(this._commitsBySha().get(sha)?.authoredAt ?? '') || 0;
    const left = new Map<string, string | null>();
    for (const change of changes) if (isRemoval(change)) left.set(change.path, null);
    // Second, as some providers list a rename's old path as a removal as well.
    for (const change of changes) {
      const source = renamedFrom(change);
      if (source) left.set(source, change.path);
    }
    for (const [path, to] of left) {
      const known = this.departures.get(path);
      if (!known || known.at < at) this.departures.set(path, { to, at });
    }
  }

  /**
   * The trace walk itself: examines pairs `(history[i], history[i+1])` from
   * `index` on, collecting touching commits and publishing after every step
   * so matches appear as they are found. One (cached) file request per step,
   * shared with blame and the diff views.
   */
  private async walkLineTrace(
    run: number,
    path: string,
    index: number,
    range: LineRange,
  ): Promise<void> {
    const seq = this.loadSeq;
    const live = (): boolean =>
      seq === this.loadSeq && run === this.traceRun && this._lineTrace() !== null;

    const slug = this._slug();
    const state = this._lineTrace()!;
    const commits = [...state.commits];
    const hits = [...state.hits];
    let scanned = state.scanned;
    const publish = (patch: Partial<LineTraceState>): void =>
      this._lineTrace.set({
        ...this._lineTrace()!,
        commits: [...commits],
        hits: [...hits],
        scanned,
        ...patch,
      });
    const finish = (origin: LineTraceState['origin']): void => {
      this.traceResume = null;
      publish({ status: 'ready', truncated: false, origin });
    };
    const recordHit = (commit: CommitInfo, hitRange: LineRange): void => {
      commits.push(commit);
      hits.push({ commit, path, range: hitRange });
    };

    let newerLines: readonly string[] | null = null;
    let r = range;
    for (let i = index; ; i++) {
      if ((i - index) % WALK_YIELD_EVERY === WALK_YIELD_EVERY - 1) {
        await yieldToBrowser();
        if (!live()) return;
      }
      const { commits: history, hasMore } = this.histories.of(path);
      // Asked at every step: more pages can arrive on the way.
      if (slug && needsParentWalk(slug, history)) return this.walkParentTrace(run, path, i, r);
      const newer = history[i];
      const older = history[i + 1];

      if (!older) {
        if (hasMore) {
          this.traceResume = { index: i, range: r };
          publish({ status: 'ready', truncated: true });
          return;
        }
        // Complete history: the oldest commit introduced the tracked lines.
        recordHit(newer, r);
        finish({ sha: newer.sha, range: r });
        return;
      }

      if (newerLines === null) {
        const newerFile = await this.ensureFile(path, newer.sha);
        if (!live()) return;
        if (newerFile.status !== 'ready') {
          publish({
            status: 'error',
            message:
              newerFile.status === 'error'
                ? newerFile.message
                : 'The file content could not be loaded.',
          });
          return;
        }
        if (newerFile.file.kind !== 'text') {
          publish({ status: 'error', message: 'Tracing is only available for text files.' });
          return;
        }
        newerLines = splitLines(newerFile.file.text);
      }

      const olderFile = await this.pastFile(path, older.sha);
      if (!live()) return;
      if (olderFile.status === 'error' && olderFile.kind === 'not-found') {
        // The file is absent at `older` (deleted there and re-added since), so
        // `newer` (re)introduced the tracked lines — the trail ends with it,
        // just as at the file's creation, rather than erroring out.
        recordHit(newer, r);
        scanned++;
        finish({ sha: newer.sha, range: r });
        return;
      }
      if (olderFile.status !== 'ready') {
        publish({
          status: 'error',
          message:
            olderFile.status === 'error'
              ? olderFile.message
              : 'A previous version could not be loaded.',
        });
        return;
      }
      if (olderFile.file.kind === 'too-large') {
        publish({ status: 'error', message: TOO_LARGE });
        return;
      }
      if (olderFile.file.kind !== 'text') {
        // The file was binary before this point; `newer` (re)introduced the
        // text lines, so the trail ends with it.
        recordHit(newer, r);
        scanned++;
        finish({ sha: newer.sha, range: r });
        return;
      }

      const olderLines = splitLines(olderFile.file.text);
      const ops = diffLines(olderLines, newerLines);
      const regions = changeRegions(ops);
      if (regions.some((region) => regionTouchesRange(region, r))) recordHit(newer, r);
      scanned++;

      const mapped = followRange(ops, r);
      if (!mapped) {
        // The whole range was introduced by `newer` — nothing older to follow.
        finish({ sha: newer.sha, range: r });
        return;
      }
      r = mapped;
      newerLines = olderLines;
      publish({ status: 'computing' });
    }
  }

  /**
   * {@link walkLineTrace} for a history with parallel lines of development
   * (see {@link needsParentWalk}): each commit's range is compared with its
   * real parents. A commit is a hit when the range differs from every parent;
   * the walk follows a parent where the range is unchanged when there is one
   * (that side carries the lines as they are), else the first parent the
   * range maps into. The walk goes on at the commit that made the followed
   * version (see {@link placeOfChange}).
   */
  private async walkParentTrace(
    run: number,
    path: string,
    index: number,
    range: LineRange,
  ): Promise<void> {
    const seq = this.loadSeq;
    const live = (): boolean =>
      seq === this.loadSeq && run === this.traceRun && this._lineTrace() !== null;

    const state = this._lineTrace()!;
    const commits = [...state.commits];
    const hits = [...state.hits];
    let scanned = state.scanned;
    const publish = (patch: Partial<LineTraceState>): void =>
      this._lineTrace.set({
        ...this._lineTrace()!,
        commits: [...commits],
        hits: [...hits],
        scanned,
        ...patch,
      });
    const finish = (origin: LineTraceState['origin']): void => {
      this.traceResume = null;
      publish({ status: 'ready', truncated: false, origin });
    };
    const recordHit = (commit: CommitInfo, hitRange: LineRange): void => {
      commits.push(commit);
      hits.push({ commit, path, range: hitRange });
    };
    const versionError = (message: string): void => publish({ status: 'error', message });

    let i = index;
    let r = range;
    let text: string | null = null;
    const seen = new Set<number>();
    for (let step = 0; ; step++) {
      if (step % WALK_YIELD_EVERY === WALK_YIELD_EVERY - 1) {
        await yieldToBrowser();
        if (!live()) return;
      }
      const { commits: history, hasMore } = this.histories.of(path);
      const commit = history[i];
      if (text === null) {
        const version = await this.versionText(path, commit.sha);
        if (!live()) return;
        if (version.kind === 'error') return versionError(version.message);
        if (version.kind !== 'text') {
          return versionError(
            version.kind === 'absent'
              ? 'The file content could not be loaded.'
              : 'Tracing is only available for text files.',
          );
        }
        text = version.text;
      }
      const lines = splitLines(text);

      let follow: { sha: string; text: string; range: LineRange } | null = null;
      let changed = true;
      let unread = false;
      for (const parentSha of this.versionsBefore(history, i)) {
        const version = await this.versionText(path, parentSha);
        if (!live()) return;
        if (version.kind === 'error') return versionError(version.message);
        unread ||= version.kind === 'too-large';
        if (version.kind !== 'text') continue;
        const ops = diffLines(splitLines(version.text), lines);
        const mapped = followRange(ops, r);
        if (!mapped) continue;
        const candidate = { sha: parentSha, text: version.text, range: mapped };
        if (!changeRegions(ops).some((region) => regionTouchesRange(region, r))) {
          follow = candidate;
          changed = false;
          break;
        }
        follow ??= candidate;
      }

      if (!follow && unread) return versionError(TOO_LARGE);
      if (!follow) {
        // No parent has the lines (or this is the root): they start here.
        recordHit(commit, r);
        scanned++;
        finish({ sha: commit.sha, range: r });
        return;
      }

      const source = await this.placeOfChange(path, follow.sha, history, seen.add(i));
      if (!live()) return;
      if (source.kind === 'error') return versionError(source.message);
      if (source.place === -1) {
        if (hasMore) {
          // Resume re-examines this commit once more history is loaded.
          this.traceResume = { index: i, range: r };
          publish({ status: 'ready', truncated: true });
          return;
        }
        // Complete history, yet it does not name who made the followed version.
        recordHit(commit, r);
        scanned++;
        finish({ sha: commit.sha, range: r });
        return;
      }

      if (changed) recordHit(commit, r);
      scanned++;
      i = source.place;
      r = follow.range;
      text = follow.text;
      publish({ status: 'computing' });
    }
  }

  /**
   * Searches for where a finished trace's lines came from: the block the
   * introducing commit added is located inside other files *as they were
   * just before that commit* (its first parent), with a line-level local
   * alignment. `'commit'` scope compares only the files the introducing
   * commit touched — a moved block's source shrank or vanished right there,
   * so deleted files are prime suspects. `'snapshot'` scope widens to the
   * whole parent tree: the files of the commit first, then those with the same
   * extension, capped.
   */
  async searchTraceOrigins(scope: HunkOriginScope): Promise<void> {
    const slug = this._slug();
    const trace = this._lineTrace();
    if (!slug || this._phase() !== 'ready') return;
    if (!trace || trace.status !== 'ready' || !trace.origin) return;
    const origin = trace.origin;

    const run = ++this.originRun;
    const seq = this.loadSeq;
    const live = (): boolean => seq === this.loadSeq && run === this.originRun;
    const base: HunkOriginState = {
      status: 'searching',
      scope,
      candidates: [],
      scanned: 0,
      total: 0,
      capped: false,
    };
    this._traceOrigins.set(base);
    const fail = (status: 'unavailable' | 'error', message: string): void =>
      this._traceOrigins.update((found) => ({ ...(found ?? base), status, message }));

    try {
      const commit = await this.resolveCommit(slug, origin.sha);
      if (!live()) return;
      const parentSha = commit.parentShas[0] ?? null;
      if (!parentSha) {
        fail(
          'unavailable',
          "These lines arrived with the repository's first commit — there is nothing earlier to search.",
        );
        return;
      }

      const blockState = await this.ensureFile(trace.path, origin.sha);
      if (!live()) return;
      if (blockState.status !== 'ready' || blockState.file.kind !== 'text') {
        fail('error', 'The traced lines could not be loaded.');
        return;
      }
      const block = splitLines(blockState.file.text).slice(
        origin.range.start - 1,
        origin.range.end,
      );
      if (block.length === 0) {
        fail('unavailable', 'The traced range is empty at its introducing commit.');
        return;
      }

      const changes = await this.changedFiles(slug, commit.sha);
      if (!live()) return;
      const deleted = new Set(
        changes.filter((c) => c.status === 'removed').map((change) => change.path),
      );

      // Renamed entries live under their previous path at the parent.
      const touched = new Set(
        changes
          .filter((c) => c.status !== 'added')
          .map((c) => (c.status === 'renamed' && c.previousPath ? c.previousPath : c.path))
          .filter((p) => p !== trace.path),
      );
      let paths = [...touched].slice(0, ORIGIN_COMMIT_CAP);
      let capped = touched.size > ORIGIN_COMMIT_CAP;
      if (scope === 'snapshot') {
        const entries = await this.treeAt(slug, parentSha);
        if (!live()) return;
        const ext = extensionOf(trace.path);
        const others = entries
          .filter((entry) => entry.kind === 'file' && entry.path !== trace.path)
          .filter((entry) => !paths.includes(entry.path))
          .sort((a, b) => {
            const extDelta =
              Number(extensionOf(b.path) === ext) - Number(extensionOf(a.path) === ext);
            return extDelta !== 0 ? extDelta : a.path.localeCompare(b.path);
          })
          .map((entry) => entry.path);
        capped = others.length > ORIGIN_SNAPSHOT_CAP;
        paths = [...paths, ...others.slice(0, ORIGIN_SNAPSHOT_CAP)];
      }

      const tracedText = blockState.file.text;
      const candidates: HunkOriginCandidate[] = [];
      let scanned = 0;
      const publish = (status: 'searching' | 'ready'): void => {
        // Block match first; among equally-good hits, the file most similar to
        // the traced one is the likelier source, so it surfaces on top.
        const top = [...candidates]
          .sort((a, b) => b.score - a.score || b.fileSimilarity - a.fileSimilarity)
          .slice(0, ORIGIN_RESULT_CAP);
        this._traceOrigins.set({
          status,
          scope,
          candidates: top,
          scanned,
          total: paths.length,
          capped,
        });
      };
      publish('searching');
      for (const path of paths) {
        const text = await this.textAt(path, parentSha);
        if (!live()) return;
        scanned++;
        const match = text === null ? null : findBlockOrigin(block, splitLines(text));
        if (text !== null && match) {
          candidates.push({
            path,
            line: match.line,
            score: match.score,
            fileSimilarity: lineSimilarity(text, tracedText),
            deleted: deleted.has(path),
            parentSha,
          });
        }
        publish('searching');
      }
      publish('ready');
    } catch (error) {
      if (!live()) return;
      fail('error', toRepoProviderError(error).message);
    }
  }

  /**
   * Searches for predecessor files where `path`'s recorded history ends:
   * the provider's own rename detection at the creating commit, files the
   * creating commit *deleted* (prime rename sources, content-compared one
   * by one), identical blobs in the parent commit's tree, and heuristically
   * similar files refined by actual content similarity (top three, one
   * request each). Content comparisons use the line-structured fuzzy score,
   * so a rename that also edited lines still ranks high. Requires the
   * complete history of the path to be loaded.
   */
  async loadRenameCandidates(path: string): Promise<void> {
    const existing = this._renames().get(path);
    if (existing && existing.status !== 'error') return;
    const slug = this._slug();
    if (!slug || this._phase() !== 'ready') return;
    const { commits: history, hasMore } = this.histories.of(path);
    if (hasMore || history.length === 0) return;
    const endCommit = history[history.length - 1];

    const seq = this.loadSeq;
    this.setRenameState(path, { status: 'loading' });
    try {
      // History listings can omit parents (Azure DevOps commit lists), so an
      // empty list there is not proof of a root commit: resolve the full
      // commit, which re-fetches only when the listed parents are missing.
      const parentSha = (await this.resolveCommit(slug, endCommit.sha)).parentShas[0] ?? null;
      if (seq !== this.loadSeq) return;
      if (!parentSha) {
        this.setRenameState(path, {
          status: 'unavailable',
          reason:
            "This file was created in the repository's first commit — there is nothing earlier.",
        });
        return;
      }

      // 1. Provider-side rename detection at the creating commit.
      const changes = await this.changedFiles(slug, endCommit.sha);
      if (seq !== this.loadSeq) return;
      const renamedFrom =
        changes.find((c) => c.path === path && c.previousPath)?.previousPath ?? null;

      // 2. The file's own content at its creation, for sha/content matching.
      const v0Text = await this.textAt(path, endCommit.sha);
      const v0 = await this.ensureFile(path, endCommit.sha);
      if (seq !== this.loadSeq) return;
      const v0Sha = v0.status === 'ready' ? v0.file.sha : null;
      const v0Size = v0.status === 'ready' ? v0.file.size : null;

      // 3. Everything that existed just before the path appeared.
      const parentEntries = await this.treeAt(slug, parentSha);
      if (seq !== this.loadSeq) return;
      const files = parentEntries.filter((e) => e.kind === 'file' && e.path !== path);

      const byPath = new Map<string, RenameCandidate>();
      const add = (candidate: RenameCandidate): void => {
        const prior = byPath.get(candidate.path);
        if (!prior) {
          byPath.set(candidate.path, candidate);
          return;
        }
        byPath.set(candidate.path, {
          ...prior,
          confidence: Math.max(prior.confidence, candidate.confidence),
          reasons: [...new Set([...prior.reasons, ...candidate.reasons])],
        });
      };

      if (renamedFrom) {
        const entry = files.find((e) => e.path === renamedFrom);
        add({
          path: renamedFrom,
          sha: entry?.sha ?? '',
          ...(entry?.size !== undefined ? { size: entry.size } : {}),
          confidence: 0.99,
          reasons: ['github-rename'],
        });
      }
      if (v0Sha) {
        for (const entry of files) {
          if (entry.sha === v0Sha) {
            add({
              path: entry.path,
              sha: entry.sha,
              ...(entry.size !== undefined ? { size: entry.size } : {}),
              confidence: 1,
              reasons: ['identical-content'],
            });
          }
        }
      }

      // 3.5 Files the creating commit deleted: when a rename happens without
      // the provider noticing, the old path disappears in this very commit —
      // compare each deleted file's content directly.
      const deletedPaths = changes
        .filter((c) => c.status === 'removed' && c.path !== path)
        .map((c) => c.path)
        .slice(0, RENAME_DELETED_CAP);
      for (const deletedPath of deletedPaths) {
        const entry = files.find((e) => e.path === deletedPath);
        let similarity = 0;
        if (v0Text !== null) {
          const text = await this.textAt(deletedPath, parentSha);
          if (seq !== this.loadSeq) return;
          if (text !== null) similarity = fuzzyLineSimilarity(text, v0Text);
        }
        const reasons: ('deleted-in-commit' | 'similar-content')[] =
          similarity >= 0.5 ? ['deleted-in-commit', 'similar-content'] : ['deleted-in-commit'];
        add({
          path: deletedPath,
          sha: entry?.sha ?? '',
          ...(entry?.size !== undefined ? { size: entry.size } : {}),
          confidence: Math.min(0.98, 0.15 + similarity * 0.85),
          reasons,
        });
      }

      // 4. Heuristic candidates, refined by content similarity for the top few.
      const name = path.slice(path.lastIndexOf('/') + 1);
      const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
      const dirSegments = path.split('/').slice(0, -1);
      const scored = files
        .filter((e) => !byPath.has(e.path))
        .map((entry) => {
          const entryExt = entry.name.includes('.')
            ? entry.name.slice(entry.name.lastIndexOf('.'))
            : '';
          let score = 0;
          if (entry.name === name) score += 0.45;
          else if (ext && entryExt === ext) score += 0.1;
          if (v0Size !== null && entry.size !== undefined) {
            const max = Math.max(v0Size, entry.size, 1);
            score += 0.2 * (1 - Math.abs(v0Size - entry.size) / max);
          }
          const entrySegments = entry.path.split('/').slice(0, -1);
          const shared = sharedPrefixLength(dirSegments, entrySegments);
          const maxSegments = Math.max(dirSegments.length, entrySegments.length);
          score += 0.25 * (maxSegments === 0 ? 1 : shared / maxSegments);
          return { entry, score };
        })
        .filter((c) => c.score >= 0.3)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5);

      for (const [index, { entry, score }] of scored.entries()) {
        let confidence = Math.min(score, 0.75);
        const reasons: ('similar-content' | 'heuristic')[] = ['heuristic'];
        if (index < 3 && v0Text !== null) {
          const text = await this.textAt(entry.path, parentSha);
          if (seq !== this.loadSeq) return;
          if (text !== null) {
            const similarity = fuzzyLineSimilarity(text, v0Text);
            confidence = Math.max(confidence, similarity);
            if (similarity >= 0.5) reasons.unshift('similar-content');
          }
        }
        add({
          path: entry.path,
          sha: entry.sha,
          ...(entry.size !== undefined ? { size: entry.size } : {}),
          confidence,
          reasons,
        });
      }

      const candidates = [...byPath.values()]
        .sort((a, b) => b.confidence - a.confidence)
        .slice(0, 8);
      this.setRenameState(path, { status: 'ready', candidates, parentSha, endCommit });
    } catch (error) {
      if (seq !== this.loadSeq) return;
      this.setRenameState(path, {
        status: 'error',
        message: toRepoProviderError(error).message,
      });
    }
  }

  /** Full tree entries at a commit, cached per sha (shared across searches). */
  private treeAt(slug: RepoSlug, sha: string): Promise<readonly TreeEntry[]> {
    const cached = this.treeCache.get(sha);
    if (cached) return cached;
    const promise = this.registry
      .byId(slug.provider)
      .getTree(slug, sha)
      .then((tree) => tree.entries);
    this.treeCache.set(sha, promise);
    promise.catch(() => this.treeCache.delete(sha));
    return promise;
  }

  clearSelection(): void {
    this.leaveFile();
    this.clearLineTrace();
  }

  /** The open file is off the screen: what is on its way for it can stop. */
  leaveFile(): void {
    this._selectedPath.set(null);
    this._viewAt.set(null);
    this._compareBase.set(null);
  }

  toggleDir(path: string): void {
    const next = new Set(this._expanded());
    if (next.has(path)) {
      next.delete(path);
    } else {
      next.add(path);
    }
    this._expanded.set(next);
  }

  /** Expands all ancestor directories so `path` is visible in the tree. */
  revealPath(path: string): void {
    const ancestors = ancestorsOf(path);
    if (ancestors.every((a) => this._expanded().has(a))) return;
    this._expanded.set(new Set([...this._expanded(), ...ancestors]));
  }

  /**
   * Outbound links for the loaded repo or one of its files, optionally at a
   * historical commit instead of the snapshot ref.
   */
  linksFor(path?: string, at?: string | null): RepoWebLinks | null {
    const slug = this._slug();
    const ref = at ?? this.ref();
    if (!slug || !ref) return null;
    return this.registry.byId(slug.provider).webLinks(slug, ref, path);
  }

  /**
   * Returns the (cached) content state of `path` at `at`, fetching it if
   * needed. Resolves with an error state instead of rejecting; concurrent
   * callers share one request.
   */
  private ensureFile(path: string, at: string | null): Promise<FileState> {
    const key = fileKey(path, at);
    const existing = this._files().get(key);
    if (existing && existing.status === 'ready') return Promise.resolve(existing);
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const promise = this.fetchFile(path, at, key);
    this.inflight.set(key, promise);
    void promise.finally(() => this.inflight.delete(key));
    return promise;
  }

  /** {@link ensureFile} for a walk through the past: what a commit has not got, it never will. */
  private pastFile(path: string, sha: string): Promise<FileState> {
    const known = this._files().get(fileKey(path, sha));
    const isAbsent = known?.status === 'error' && known.kind === 'not-found';
    return isAbsent ? Promise.resolve(known) : this.ensureFile(path, sha);
  }

  private async fetchFile(path: string, at: string | null, key: string): Promise<FileState> {
    const slug = this._slug();
    if (!slug) {
      return { status: 'error', path, message: 'No repository is loaded.', kind: 'unknown' };
    }
    const provider = this.registry.byId(slug.provider);

    // A file missing from a truncated listing may well be there.
    const entry = this.entriesByPath().get(path);
    const ref = at ?? (!entry && this._truncated() ? this.ref() : null);
    let fetcher: () => Promise<RepoFile>;
    if (ref) {
      fetcher = () => provider.getFileAtRef(slug, path, ref);
    } else {
      if (!entry || entry.kind !== 'file') {
        const state: FileState = {
          status: 'error',
          path,
          message: 'This file does not exist at the current ref.',
          kind: 'not-found',
        };
        this.setFileState(key, state);
        return state;
      }
      fetcher = () => provider.getFile(slug, entry);
    }

    const seq = this.loadSeq;
    this.setFileState(key, { status: 'loading', path });
    try {
      const file = await this.ask(slug, fetcher);
      const state: FileState = { status: 'ready', path, file };
      if (seq === this.loadSeq) this.setFileState(key, state);
      return state;
    } catch (error) {
      const err = toRepoProviderError(error);
      const state: FileState = { status: 'error', path, message: err.message, kind: err.kind };
      if (seq === this.loadSeq) this.setFileState(key, state);
      return state;
    }
  }

  /**
   * Asks the provider for a part of the repository. A host that hides the repository,
   * for example because the token is gone, says "not found" to that, and the walks would
   * take it for the beginning of a file. So it only counts while the repository itself
   * is there. (The local provider makes sure of that by itself.)
   */
  private async ask<T>(slug: RepoSlug, part: (provider: GitProvider) => Promise<T>): Promise<T> {
    const provider = this.registry.byId(slug.provider);
    try {
      return await part(provider);
    } catch (error) {
      if (slug.provider === 'local' || toRepoProviderError(error).kind !== 'not-found') throw error;
      try {
        await provider.getMetadata(slug);
      } catch (reason) {
        const { kind, message } = toRepoProviderError(reason);
        if (kind !== 'not-found') throw reason;
        const advice = 'Check the access token on the start page.';
        throw new RepoProviderError(`${message} ${advice}`, 'unauthorized');
      }
      throw error;
    }
  }

  /** The full id of the commit with this, perhaps shortened, id. Rejects when there is none. */
  async fullSha(sha: string): Promise<string> {
    const slug = this._slug();
    return slug ? (await this.resolveCommit(slug, sha)).sha : sha;
  }

  /** Commit metadata by sha, served from cache when already seen. */
  private resolveCommit(slug: RepoSlug, sha: string): Promise<CommitInfo> {
    const cached = this._commitsBySha().get(sha);
    // Some providers (Azure DevOps) omit parents in commit lists; an entry
    // without parents could be a root commit or just unfilled — fetch the
    // full commit once to disambiguate.
    if (cached && cached.parentShas.length > 0) return Promise.resolve(cached);
    const asked = this.commitLookups.get(sha);
    if (asked) return asked;
    const found = this.ask(slug, (provider) => provider.getCommit(slug, sha));
    this.commitLookups.set(sha, found);
    found.then(
      (commit) => this.commitLookups.get(sha) === found && this.cacheCommits([commit]),
      (error) => {
        const { kind } = toRepoProviderError(error);
        const isUnknown = kind === 'not-found' || kind === 'invalid-ref';
        if (!isUnknown) this.commitLookups.delete(sha); // to be asked for again
      },
    );
    return found;
  }

  private cacheCommits(commits: readonly CommitInfo[]): void {
    if (commits.length === 0) return;
    const next = new Map(this._commitsBySha());
    for (const commit of commits) next.set(commit.sha, commit);
    this._commitsBySha.set(next);
    this.renewPeople();
  }

  /**
   * Reads what tells people apart beyond the commits at hand, once per load.
   * Best effort: without it, the commits seen so far have to do until the next
   * analysis asks again.
   */
  private loadPeople(): Promise<void> {
    this.peopleRead ??= Promise.all([this.readMailmap(), this.readLocalAuthors()]).then(() => {});
    return this.peopleRead;
  }

  /** Reads the repository's `.mailmap`, if its tree has one. */
  private async readMailmap(): Promise<void> {
    if (this.entriesByPath().get('.mailmap')?.kind !== 'file') return;
    const seq = this.loadSeq;
    const state = await this.ensureFile('.mailmap', null);
    if (seq !== this.loadSeq) return;
    if (state.status === 'error') this.peopleRead = null;
    if (state.status !== 'ready' || state.file.kind !== 'text') return;
    this._mailmap.set(Mailmap.parse(state.file.text));
    this.renewPeople();
  }

  /**
   * Reads the log of a local repository, so that who is who does not depend on
   * how much of its history is analysed: the commit that ties two names to one
   * address may be years old. On a hosted repository this would take requests.
   */
  private async readLocalAuthors(): Promise<void> {
    const slug = this._slug();
    if (slug?.provider !== 'local') return;
    const seq = this.loadSeq;
    try {
      const commits = await this.registry.byId(slug.provider).listCommits(slug, {
        ref: this.ref() ?? undefined,
        perPage: LOCAL_AUTHOR_COMMITS,
      });
      if (seq === this.loadSeq) this.cacheCommits(commits);
    } catch {
      // Whatever is about to read the history itself reports what is wrong with it.
      if (seq === this.loadSeq) this.peopleRead = null;
    }
  }

  /**
   * Brings finished results up to date with who is who. An older commit can
   * reveal that two names belong to one person, and then every tab has to say
   * so, not only the one whose walk read that commit.
   */
  private renewPeople(): void {
    for (const renew of this.renewWalk.values()) renew();

    if (this._fileMetrics().size > 0 && this.authors() !== this.metricAuthors) {
      this.metricAuthors = this.authors();
      this._fileMetrics.set(
        new Map(this.histories.loaded().map(([path, history]) => [path, this.metricOf(history)])),
      );
    }

    const survival = this._survival();
    const lines = this.survivalLifetimes;
    const finished = survival?.status === 'ready' || survival?.status === 'error';
    if (survival && lines && finished && this.authors() !== this.survivalAuthors) {
      this.survivalAuthors = this.authors();
      const authors = authorShares(lines, this.survivalAuthors);
      this._survival.set({ ...survival, report: { ...survival.report, authors } });
    }
  }

  /**
   * Records the recency-weighted change metric for a file from its loaded
   * history, so the file tree can show a hotspot badge. While there is more to
   * load, the metric is partial (the revision count is then a lower bound).
   */
  private recordMetric(path: string): void {
    this.metricAuthors = this.authors();
    const next = new Map(this._fileMetrics());
    next.set(path, this.metricOf(this.histories.of(path)));
    this._fileMetrics.set(next);
  }

  private metricOf({ commits, hasMore }: PathHistory): FileMetric {
    const authors = this.authors();
    return computeFileMetric(
      commits.map((commit) => ({ authoredAt: commit.authoredAt, author: authors.of(commit) })),
      { partial: hasMore },
    );
  }

  /** Whether `slug` is the repository at hand, still read from the same source. */
  private isSameRepo(slug: RepoSlug): boolean {
    const current = this._slug();
    return (
      !!current &&
      current.provider === slug.provider &&
      sameHost(current.host, slug.host) &&
      current.owner.toLowerCase() === slug.owner.toLowerCase() &&
      current.repo.toLowerCase() === slug.repo.toLowerCase() &&
      this.registry.byId(slug.provider).sourceOf?.(slug) === this.source
    );
  }

  private setFileState(key: string, state: FileState): void {
    const next = new Map(this._files());
    next.set(key, state);
    this._files.set(next);
  }

  private setDiffState(key: string, state: DiffState): void {
    const next = new Map(this._diffs());
    next.set(key, state);
    this._diffs.set(next);
  }

  private setBlameState(key: string, state: BlameState): void {
    const next = new Map(this._blames());
    next.set(key, state);
    this._blames.set(next);
  }

  private setRenameState(path: string, state: RenameState): void {
    const next = new Map(this._renames());
    next.set(path, state);
    this._renames.set(next);
  }
}

function notInHistory(): RepoProviderError {
  const message = 'This version is not part of the history of the file on this branch.';
  return new RepoProviderError(message, 'not-found');
}

/**
 * Whether the blame and trace walks must follow each commit's real parents
 * instead of pairing neighbouring entries of a path's history. Provider
 * listings simplify history like `git log -- <path>`: parallel branches that
 * both touched the path only survive there behind a listed merge, and
 * without one the listing is a single chain. The local provider lists with
 * `--full-history`, where a side branch can show up without its merge, and
 * its extra parent reads cost no API budget. Listings without parents (Azure
 * DevOps) cannot be followed and keep the pairwise walk.
 */
function needsParentWalk(slug: RepoSlug, history: readonly CommitInfo[]): boolean {
  return slug.provider === 'local' || history.some(isMerge);
}

function isMerge(commit: CommitInfo): boolean {
  return commit.parentShas.length > 1;
}

/**
 * For each 0-based line of `newer` that `older` already has — unchanged, or
 * moved as a whole — its 0-based position in `older`. Lines missing from the
 * map were added by the step from `older` to `newer`.
 */
function lineOrigins(older: readonly string[], newer: readonly string[]): Map<number, number> {
  const ops = diffLines(older, newer);
  const moved = movedLinePairs(ops);
  const origins = new Map<number, number>();
  for (const op of ops) {
    if (op.kind === 'equal') origins.set(op.newLine - 1, op.oldLine - 1);
    else if (op.kind === 'add') {
      const oldLine = moved.get(op.newLine);
      if (oldLine !== undefined) origins.set(op.newLine - 1, oldLine - 1);
    }
  }
  return origins;
}

function sharedPrefixLength(a: readonly string[], b: readonly string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * Whether two slugs name the same instance. Hosts are compared with trailing
 * slashes stripped — exactly how every provider builds its API base
 * (`stripTrailingSlash`) — so `https://ghe.example.com` and
 * `https://ghe.example.com/` count as one target. Without this a load already
 * in flight for one form would not match the other, and the duplicate request
 * (to the identical API URL) would slip past the re-entry guard.
 */
function sameHost(a: string | undefined, b: string | undefined): boolean {
  return (a ?? '').replace(/\/+$/, '') === (b ?? '').replace(/\/+$/, '');
}

/** File extension including the dot, or '' when there is none. */
function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

/**
 * Cache key for file content and diffs. The prefix is either `tip` or a
 * commit sha, so paths (which can contain anything) cannot collide across
 * refs.
 */
function fileKey(path: string, at: string | null): string {
  return `${at ?? 'tip'}::${path}`;
}

/**
 * Cache key for a diff state. `base`, when set, diffs `path@at` against that
 * predecessor path at the parent (a chosen rename candidate) rather than the
 * commit's own changes, so the two are cached separately. The NUL separator
 * cannot occur in a git path, keeping the keys unambiguous.
 */
function diffStateKey(path: string, at: string, base: string | null): string {
  return base ? `${fileKey(path, at)}\u0000${base}` : fileKey(path, at);
}
