/**
 * The repo-wide Insights aggregation, factored out so it can run identically on
 * the main thread or inside the analysis Web Worker (see `analysis.worker.ts`
 * and `core/store/analysis-runner.ts`). Pure — given the same commit window it
 * always produces the same result, and every value it returns survives a
 * structured-clone `postMessage` (plain objects, arrays and `Map`s).
 */

import { CoChangeResult, computeCoChange } from './co-change';
import { Forecast, computeForecast } from './forecast';
import { HistoryDataset } from './history-dataset';
import { Hotspot, computeHotspots } from './hotspots';
import { KnowledgeModel, computeKnowledgeRisk } from './knowledge';
import { EMPTY_TEAM_GRAPH, TeamGraph, computeTeamGraph } from './team-graph';

export interface AggregateInput {
  /** The commits all analyses share, and what they cover. */
  readonly history: HistoryDataset;
  /** Current-tree file sizes (path → bytes). */
  readonly sizes: ReadonlyMap<string, number>;
  /** Whether the listing behind the sizes is cut off, so that it lacks files that exist. */
  readonly truncated?: boolean;
  readonly minSupport?: number;
}

/**
 * What the analyses found. Everything but the coupling describes the whole
 * repository and stays empty for a single file's history.
 */
export interface AggregateResult {
  /** Which files change together. */
  readonly result: CoChangeResult;
  /** Files ranked by recency-weighted churn. */
  readonly hotspots: readonly Hotspot[];
  /** Who works with whom, by the files they share. */
  readonly teamGraph: TeamGraph;
  /** Knowledge-loss / turnover risk per file. */
  readonly knowledge: KnowledgeModel;
  /** Files whose churn is accelerating — likely next hotspots. */
  readonly forecast: Forecast;
}

const EMPTY_SIZES: ReadonlyMap<string, number> = new Map();
const EMPTY_FORECAST: Forecast = { files: [], splitAt: 0, from: 0, to: 0 };

/**
 * Runs every Insights analysis over one dataset. A single file's history (a
 * dataset with a `focus`) only yields coupling; the other metrics are repo-wide.
 */
export function aggregateInsights({
  history,
  sizes,
  truncated = false,
  minSupport,
}: AggregateInput): AggregateResult {
  const { commits, scope } = history;
  const result = computeCoChange(commits, { minSupport });
  if (scope.focus !== undefined) {
    return {
      result,
      hotspots: [],
      teamGraph: EMPTY_TEAM_GRAPH,
      knowledge: computeKnowledgeRisk([], EMPTY_SIZES),
      forecast: EMPTY_FORECAST,
    };
  }

  // Recency (hotspot decay, "gone quiet" authors) is measured from the last
  // activity read, as the team graph and the survival walk do, so a paused
  // project or an old tag is not read as if everyone had left since.
  const now = scope.to === null ? undefined : Date.parse(scope.to);
  const knowledge = computeKnowledgeRisk(commits, sizes, { now });
  // A listing that is cut off lacks files that exist; the history knows some that do not.
  const exists = (path: string): boolean =>
    sizes.has(path) || (truncated && !history.deleted.has(path));
  return {
    result,
    hotspots: computeHotspots(commits, sizes, { now }),
    teamGraph: computeTeamGraph(commits),
    // Knowledge-loss risk only makes sense for files that still exist.
    knowledge: { ...knowledge, files: knowledge.files.filter((file) => exists(file.path)) },
    forecast: computeForecast(commits),
  };
}
