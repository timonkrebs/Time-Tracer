/**
 * Tech-debt forecast — files whose churn is *accelerating*, flagged as likely
 * next hotspots. Where {@link ./hotspots} answers "what's hot now", this answers
 * "what's heating up": split the analysed history in half and compare how often
 * each file changed recently versus before. Files changing more now than they
 * used to are the rising risks — a rough weather forecast for where the next
 * bugs may land. Pure and deterministic.
 */

import { HistoryCommit } from './history-dataset';

/** A commit reduced to its moment and the files it counts for. */
export type ForecastCommit = Pick<HistoryCommit, 'authoredAt' | 'files'>;

/** One file's recent-versus-prior churn. */
export interface ForecastFile {
  readonly path: string;
  /** Commits touching the file in the recent half of the window. */
  readonly recent: number;
  /** Commits touching it in the older half. */
  readonly prior: number;
  /** `recent − prior`: how much its change rate has risen. */
  readonly acceleration: number;
}

export interface Forecast {
  /** Rising files (positive acceleration, enough recent activity), hottest first. */
  readonly files: readonly ForecastFile[];
  /** Epoch (ms) dividing the prior and recent halves. */
  readonly splitAt: number;
  /** Oldest and newest commit times observed (ms epoch). */
  readonly from: number;
  readonly to: number;
}

const DEFAULT_MIN_RECENT = 2;

const EMPTY: Forecast = { files: [], splitAt: 0, from: 0, to: 0 };

/**
 * Ranks files by churn acceleration across a window of commits. The window
 * [oldest…newest] is split at its midpoint; a file's `acceleration` is its
 * recent-half change count minus its older-half count. Only files with at least
 * `minRecent` recent commits and positive acceleration are returned (the rising
 * ones), hottest first. Only commits with files that count span the window.
 */
export function computeForecast(
  commits: Iterable<ForecastCommit>,
  options: { minRecent?: number } = {},
): Forecast {
  const minRecent = options.minRecent ?? DEFAULT_MIN_RECENT;

  const times = new Map<string, number[]>();
  let from = Infinity;
  let to = -Infinity;
  for (const commit of commits) {
    const time = Date.parse(commit.authoredAt);
    if (Number.isNaN(time) || commit.files.length === 0) continue;
    if (time < from) from = time;
    if (time > to) to = time;
    for (const file of commit.files) {
      let arr = times.get(file);
      if (!arr) times.set(file, (arr = []));
      arr.push(time);
    }
  }
  if (!Number.isFinite(from)) return EMPTY;

  const splitAt = to - (to - from) / 2;
  const files: ForecastFile[] = [];
  for (const [path, stamps] of times) {
    let recent = 0;
    let prior = 0;
    for (const time of stamps) time >= splitAt ? recent++ : prior++;
    const acceleration = recent - prior;
    if (recent >= minRecent && acceleration > 0) {
      files.push({ path, recent, prior, acceleration });
    }
  }
  files.sort(
    (a, b) =>
      b.acceleration - a.acceleration || b.recent - a.recent || a.path.localeCompare(b.path),
  );
  return { files, splitAt, from, to };
}
