/**
 * Code survival & age cohorts — "Git of Theseus" for Time Tracer.
 *
 * Every physical line of code is treated as a subject that is **born** when a
 * commit adds it and **dies** when a later commit removes it; lines still
 * present at the analysed tip are **alive** (right-censored — observed up to
 * now, death not yet seen). From that population — a table of {@link LineLifetime}
 * rows produced by the store's forward diff walk — three views are derived:
 *
 * - {@link cohortSeries}: total lines over time, stacked by the year each line
 *   was added (the stack plot you watch grow and erode);
 * - {@link authorShares}: the share of the code alive today by author;
 * - {@link kaplanMeier}: the probability a line survives to age _t_, estimated
 *   with the Kaplan–Meier method used for medical survival analysis, from which
 *   the repository's **code half-life** (median line lifetime) falls out.
 *
 * Pure and deterministic given `now`, so it stays decoupled from the store and
 * is easy to test; the store feeds it the lifetimes it has walked.
 *
 * Modelled on Erik Bernhardsson's git-of-theseus and his 2016 essay
 * "The half-life of code" — see {@link CODE_HALF_LIFE_BENCHMARK}.
 */

import { AuthorIdentity, AuthorIndex, CommitAuthor } from './identity';

const DAY_MS = 86_400_000;
/** Julian year, so a "10 year" age lines up with the calendar regardless of leap years. */
export const DAYS_PER_YEAR = 365.25;

/**
 * One physical line observed across history: born at a commit, and either died
 * at a later commit, became unobservable partway (`censoredAt`), or is still
 * present at the observation tip (`diedAt === null && censoredAt === undefined`,
 * i.e. right-censored at the tip).
 */
export interface LineLifetime {
  /** ms epoch of the commit that added the line. */
  readonly bornAt: number;
  /** ms epoch of the commit that removed it, or null when it did not die. */
  readonly diedAt: number | null;
  /**
   * ms epoch at which the line stopped being observable without dying — e.g. its
   * file turned binary or crossed the size guard. The line is right-censored
   * here (observed alive up to this commit) rather than counted dead or dropped.
   */
  readonly censoredAt?: number;
  /** Author of the adding commit, for the authorship breakdown. */
  readonly author: CommitAuthor;
}

// ───────────────────────────── Kaplan–Meier ─────────────────────────────

/** One step of the survival step-function. */
export interface SurvivalPoint {
  /** Age (in days) at which this step occurs — a death age. */
  readonly ageDays: number;
  /** Estimated probability `S(t)` of surviving to this age, 0..1. */
  readonly survival: number;
  /** Lines "at risk" just before this age (lifetime ≥ ageDays). */
  readonly atRisk: number;
  /** Deaths observed at exactly this age. */
  readonly deaths: number;
}

export interface SurvivalCurve {
  /** Step points, age-ascending, beginning at `{ ageDays: 0, survival: 1 }`. */
  readonly points: readonly SurvivalPoint[];
  /** Lines observed (births) — deaths + censored. */
  readonly totalLines: number;
  /** Lines observed to die. */
  readonly deaths: number;
  /** Lines still alive at the tip (right-censored). */
  readonly censored: number;
  /**
   * The greatest age (days) any line was observed for — the oldest line's age.
   * The curve has no support beyond this, so `S(t)` for larger `t` is
   * extrapolation, not observation (a young repo can't speak to 10-year survival).
   */
  readonly maxObservedAgeDays: number;
  /**
   * The **code half-life**: the smallest age (days) at which `S(t)` first falls
   * to ½ — the median line lifetime. Null when the curve never reaches ½ within
   * the observed history (a very stable, or very young, repository).
   */
  readonly halfLifeDays: number | null;
}

/**
 * Estimates the survival function `S(t)` of lines by the **Kaplan–Meier**
 * product-limit method. Ordering the distinct death ages `t₁ < t₂ < …`, with
 * `dᵢ` deaths at `tᵢ` and `nᵢ` lines still at risk (lifetime ≥ `tᵢ`, censored
 * survivors included):
 *
 * ```
 * S(tᵢ) = S(tᵢ₋₁) · (1 − dᵢ / nᵢ)
 * ```
 *
 * Censored lines (alive at the tip) leave the risk set at their censoring age
 * **without** counting as a death — which is exactly what stops recently-added
 * lines, that simply have not had the chance to die yet, from dragging the
 * curve down. Estimating survival from a snapshot of survivors alone would be
 * survivorship bias; the deaths are what make this honest.
 */
export function kaplanMeier(lifetimes: Iterable<LineLifetime>, now = Date.now()): SurvivalCurve {
  const observations: { age: number; death: boolean }[] = [];
  let deaths = 0;
  let censored = 0;
  let maxObservedAgeDays = 0;
  for (const line of lifetimes) {
    const end = line.diedAt ?? line.censoredAt ?? now;
    const age = Math.max(0, (end - line.bornAt) / DAY_MS);
    if (age > maxObservedAgeDays) maxObservedAgeDays = age;
    if (line.diedAt !== null) deaths++;
    else censored++; // includes lines censored early (became unobservable)
    observations.push({ age, death: line.diedAt !== null });
  }

  const total = observations.length;
  const points: SurvivalPoint[] = [{ ageDays: 0, survival: 1, atRisk: total, deaths: 0 }];
  if (total === 0) {
    return {
      points,
      totalLines: 0,
      deaths: 0,
      censored: 0,
      maxObservedAgeDays: 0,
      halfLifeDays: null,
    };
  }

  observations.sort((a, b) => a.age - b.age);
  let survival = 1;
  let atRisk = total;
  let halfLifeDays: number | null = null;

  for (let i = 0; i < total; ) {
    const age = observations[i].age;
    let died = 0;
    let left = 0;
    while (i < total && observations[i].age === age) {
      if (observations[i].death) died++;
      else left++;
      i++;
    }
    if (died > 0) {
      survival *= 1 - died / atRisk;
      points.push({ ageDays: age, survival, atRisk, deaths: died });
      if (halfLifeDays === null && survival <= 0.5) halfLifeDays = age;
    }
    atRisk -= died + left; // both deaths and censored leave the risk set
  }

  return { points, totalLines: total, deaths, censored, maxObservedAgeDays, halfLifeDays };
}

/** Survival `S(t)` read off the step function at an arbitrary age (days). */
export function survivalAt(curve: SurvivalCurve, ageDays: number): number {
  let survival = 1;
  for (const point of curve.points) {
    if (point.ageDays > ageDays) break;
    survival = point.survival;
  }
  return survival;
}

// ──────────────────────────── Cohort stack plot ────────────────────────────

export interface CohortStack {
  /** Cohort keys, oldest → newest (e.g. `['≤2019', '2020', …]`). */
  readonly bands: readonly string[];
  /** Sample times (ms epoch), ascending — the x-axis. */
  readonly times: readonly number[];
  /** Per band, the number of its lines alive at each sample time. */
  readonly counts: ReadonlyMap<string, readonly number[]>;
}

/** How birth times are grouped into cohorts: by ISO week, calendar month, or year. */
export type CohortBucket = 'year' | 'month' | 'week';

/** Legend size per granularity — finer buckets keep more recent cohorts distinct. */
const COHORT_MAX_BANDS: Record<CohortBucket, number> = { year: 8, month: 12, week: 16 };

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
// The Monday at/just before the epoch (1969-12-29 UTC), so week ordinals align
// to week starts rather than to the Thursday the epoch falls on.
const WEEK_EPOCH_MS = Date.UTC(1969, 11, 29);

/**
 * Maps a birth time to a sortable cohort **ordinal**, and an ordinal back to a
 * display label, for the chosen granularity. Year → `2024`; month → `2024-03`;
 * week → the week-start (Monday) date `2024-03-04`. All in UTC, so a cohort
 * boundary is stable regardless of the viewer's timezone.
 */
function cohortBucketing(bucket: CohortBucket): {
  ordinalOf: (ms: number) => number;
  labelOf: (ordinal: number) => string;
} {
  if (bucket === 'week') {
    return {
      ordinalOf: (ms) => Math.floor((ms - WEEK_EPOCH_MS) / WEEK_MS),
      labelOf: (o) => {
        const d = new Date(WEEK_EPOCH_MS + o * WEEK_MS);
        const m = String(d.getUTCMonth() + 1).padStart(2, '0');
        const day = String(d.getUTCDate()).padStart(2, '0');
        return `${d.getUTCFullYear()}-${m}-${day}`;
      },
    };
  }
  if (bucket === 'month') {
    return {
      ordinalOf: (ms) => {
        const d = new Date(ms);
        return d.getUTCFullYear() * 12 + d.getUTCMonth();
      },
      labelOf: (o) => `${Math.floor(o / 12)}-${String((o % 12) + 1).padStart(2, '0')}`,
    };
  }
  return { ordinalOf: (ms) => new Date(ms).getUTCFullYear(), labelOf: (o) => String(o) };
}

/** Index of the first sample `≥ t`, or `times.length` when `t` is past the end. */
function firstAtOrAfter(times: readonly number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Builds the stacked time series of surviving lines per **birth-year cohort**:
 * for each sample time `t`, how many lines from each cohort are alive (born
 * `≤ t`, not yet dead at `t`). When the history spans more than `maxBands`
 * years, the oldest are folded into a single `≤YYYY` band so the legend stays
 * readable. Computed in one pass with per-band birth/death deltas, then a prefix
 * sum — not a blame at every sample.
 */
export function cohortSeries(
  lifetimes: Iterable<LineLifetime>,
  options: { now?: number; samples?: number; maxBands?: number; bucket?: CohortBucket } = {},
): CohortStack {
  const now = options.now ?? Date.now();
  const samples = Math.max(2, options.samples ?? 48);
  const maxBands = Math.max(1, options.maxBands ?? 8);
  const list = [...lifetimes];
  if (list.length === 0) return { bands: [], times: [], counts: new Map() };

  let minBorn = Infinity;
  for (const line of list) if (line.bornAt < minBorn) minBorn = line.bornAt;
  const start = minBorn;
  const end = Math.max(now, start + 1);
  const times: number[] = [];
  for (let i = 0; i < samples; i++) times.push(start + ((end - start) * i) / (samples - 1));

  const { ordinalOf, labelOf } = cohortBucketing(options.bucket ?? 'year');
  const ordinals = [...new Set(list.map((line) => ordinalOf(line.bornAt)))].sort((a, b) => a - b);
  // Keep the newest `maxBands - 1` buckets on their own; fold the rest into one band.
  const foldBelow =
    ordinals.length > maxBands ? ordinals[ordinals.length - maxBands + 1] : -Infinity;
  const foldLabel = Number.isFinite(foldBelow) ? `≤${labelOf(foldBelow - 1)}` : null;
  const bandKey = (ms: number): string => {
    const ord = ordinalOf(ms);
    return foldLabel && ord < foldBelow ? foldLabel : labelOf(ord);
  };
  const bands = foldLabel
    ? [foldLabel, ...ordinals.filter((o) => o >= foldBelow).map(labelOf)]
    : ordinals.map(labelOf);

  const deltas = new Map<string, Float64Array>();
  for (const band of bands) deltas.set(band, new Float64Array(samples));
  for (const line of list) {
    const delta = deltas.get(bandKey(line.bornAt))!;
    const bornIdx = firstAtOrAfter(times, line.bornAt);
    if (bornIdx < samples) delta[bornIdx] += 1;
    // A line stops contributing when it dies or becomes unobservable (censored
    // early); a line still present at the tip contributes through the last sample.
    const end = line.diedAt ?? line.censoredAt ?? null;
    if (end !== null) {
      const endIdx = firstAtOrAfter(times, end);
      if (endIdx < samples) delta[endIdx] -= 1;
    }
  }

  const counts = new Map<string, number[]>();
  for (const band of bands) {
    const delta = deltas.get(band)!;
    const series = new Array<number>(samples);
    let running = 0;
    for (let i = 0; i < samples; i++) {
      running += delta[i];
      series[i] = running;
    }
    counts.set(band, series);
  }
  return { bands, times, counts };
}

/**
 * The cohort stack at one granularity, with that grain's legend cap applied —
 * the only part of a {@link SurvivalReport} that depends on the bucket. Lets the
 * store re-bucket a finished report (swapping just `cohorts`) without redoing
 * the Kaplan–Meier curve or author shares.
 */
export function cohortStackFor(
  lifetimes: Iterable<LineLifetime>,
  now: number,
  bucket: CohortBucket,
): CohortStack {
  return cohortSeries(lifetimes, { now, bucket, maxBands: COHORT_MAX_BANDS[bucket] });
}

// ───────────────────────────── Authorship share ─────────────────────────────

/** One author's stake in the code alive today. */
export interface AuthorCohort {
  /** Identity of the author (see `AuthorIdentity`), null for the folded tail. */
  readonly id: string | null;
  readonly name: string;
  /** Surviving (alive) lines attributed to this author. */
  readonly lines: number;
  /** Fraction of the surviving lines, 0..1. */
  readonly share: number;
}

/**
 * Share of the code **alive at the tip** by author — the "% of code by author"
 * breakdown, most lines first.
 */
export function authorShares(
  lifetimes: Iterable<LineLifetime>,
  authors: AuthorIndex,
): AuthorCohort[] {
  // All lines of a commit share one author object, so few of them need a lookup.
  const identities = new Map<CommitAuthor, AuthorIdentity>();
  const byAuthor = new Map<string, { name: string; lines: number }>();
  let total = 0;
  for (const line of lifetimes) {
    if (line.diedAt !== null || line.censoredAt !== undefined) continue; // only code present at the tip
    total++;
    let identity = identities.get(line.author);
    if (!identity) identities.set(line.author, (identity = authors.of(line.author)));
    const entry = byAuthor.get(identity.id);
    if (entry) entry.lines++;
    else byAuthor.set(identity.id, { name: identity.name, lines: 1 });
  }

  return [...byAuthor]
    .map(([id, { name, lines }]) => ({ id, name, lines, share: lines / total }))
    .sort((a, b) => b.lines - a.lines || a.name.localeCompare(b.name));
}

/**
 * Folds everyone past the first `limit - 1` authors into a single "Others"
 * entry, so a chart legend stays bounded.
 */
export function foldTail(authors: readonly AuthorCohort[], limit: number): AuthorCohort[] {
  if (authors.length <= limit) return [...authors];
  const tail = authors.slice(limit - 1);
  return [
    ...authors.slice(0, limit - 1),
    {
      id: null,
      name: 'Others',
      lines: tail.reduce((sum, author) => sum + author.lines, 0),
      share: tail.reduce((sum, author) => sum + author.share, 0),
    },
  ];
}

// ──────────────────────────────── Benchmark ────────────────────────────────

/**
 * Reference points from Erik Bernhardsson's "The half-life of code" (2016): a
 * code half-life of roughly **6 years**, with about **40% of lines still
 * present even after 10 years**. Plotted as a dashed reference so a repository's
 * own survival curve can be read against "the half-life of code".
 */
export const CODE_HALF_LIFE_BENCHMARK = {
  halfLifeYears: 6,
  survivalAtTenYears: 0.4,
  /** Age (years) → surviving fraction anchors for the reference line. */
  points: [
    { years: 0, survival: 1 },
    { years: 6, survival: 0.5 },
    { years: 10, survival: 0.4 },
  ],
} as const;

// ─────────────────────────────── Roll-up ───────────────────────────────

/** Everything the Insights "Age" tab renders, from one lifetime table. */
export interface SurvivalReport {
  readonly curve: SurvivalCurve;
  readonly cohorts: CohortStack;
  readonly authors: readonly AuthorCohort[];
  /** Lines alive at the tip (the size of "the code"). */
  readonly aliveLines: number;
  /** All lines ever observed across the walked history (alive + dead). */
  readonly trackedLines: number;
}

/** Runs the three analyses over one lifetime table — the store's publish payload. */
export function summarizeSurvival(
  lifetimes: Iterable<LineLifetime>,
  authors: AuthorIndex,
  options: {
    now?: number;
    samples?: number;
    maxBands?: number;
    bucket?: CohortBucket;
  } = {},
): SurvivalReport {
  const list = [...lifetimes];
  const now = options.now ?? Date.now();
  const bucket = options.bucket ?? 'year';
  let alive = 0;
  for (const line of list) if (line.diedAt === null && line.censoredAt === undefined) alive++;
  return {
    curve: kaplanMeier(list, now),
    cohorts: cohortSeries(list, {
      now,
      samples: options.samples,
      maxBands: options.maxBands ?? COHORT_MAX_BANDS[bucket],
      bucket,
    }),
    authors: authorShares(list, authors),
    aliveLines: alive,
    trackedLines: list.length,
  };
}
