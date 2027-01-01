import { CommitInfo } from '../../core/models';
import { BlameOwner, BlameState } from '../../core/store/repo-store';
import { relativeTime, shortDate, shortSha } from '../../core/util/relative-time';

/** Annotation text colour by commit age: muted old history -> fresher green. */
const AGE_CLASSES = [
  'text-zinc-600',
  'text-slate-500',
  'text-sky-400/90',
  'text-teal-300/90',
  'text-emerald-300/90',
];

/** A line as of the commit that introduced it. */
export interface LineOrigin {
  readonly sha: string;
  readonly path: string;
  readonly line: number;
  /** What the file was called before, if that commit has renamed it as well. */
  readonly previousPath?: string;
}

/** One rendered blame gutter cell. */
export interface AnnotationCell {
  /**
   * Where the line comes from: the introducing commit, and there the path of the file
   * and the line's position. Null while it is not known, or lies further back.
   */
  readonly origin: LineOrigin | null;
  /** `dd.mm.yyyy author`, shown on every line (IDE style); '' while pending. */
  readonly label: string;
  readonly title: string;
  /** Colour by age; continuation lines of a block render slightly dimmed. */
  readonly labelClass: string;
  /** True while the attribution is still being computed. */
  readonly pending: boolean;
}

/** Of a line whose commit is not known. */
const EMPTY_CELL: AnnotationCell = {
  origin: null,
  label: '',
  title: '',
  labelClass: '',
  pending: false,
};

/**
 * Tooltips repeat per line, so an unbounded commit body would be materialized
 * once per annotated line — megabytes of DOM attributes for a verbose history.
 */
const TITLE_MESSAGE_LIMIT = 200;

/**
 * Turns a blame state into per-line gutter cells (`count` of them): every
 * line shows `date author` for the commit that introduced it, age-coloured,
 * with continuation lines of a same-commit block slightly dimmed. Lines
 * without an owner render as pending while the blame is computing.
 */
export function buildAnnotationCells(
  blame: BlameState | null,
  count: number,
): readonly AnnotationCell[] {
  const owners: readonly BlameOwner[] = blame?.lines ?? [];
  const computing = blame?.status === 'computing';

  // Rank unique commit times so annotation colour reflects relative age, then
  // resolve every time to its colour up front. A per-line `indexOf` would make
  // building the cells O(lines × commits); a precomputed map keeps it linear.
  const uniqueTimes = [
    ...new Set(
      owners
        .filter((o): o is Exclude<BlameOwner, 'older' | null> => !!o && o !== 'older')
        .map((o) => Date.parse(o.commit.authoredAt) || 0),
    ),
  ].sort((a, b) => a - b);
  const newest = AGE_CLASSES[AGE_CLASSES.length - 1];
  const colorByTime = new Map<number, string>();
  if (uniqueTimes.length > 1) {
    const span = uniqueTimes.length - 1;
    uniqueTimes.forEach((time, rank) => {
      colorByTime.set(time, AGE_CLASSES[Math.round((rank / span) * (AGE_CLASSES.length - 1))]);
    });
  }
  const colorFor = (time: number): string => colorByTime.get(time) ?? newest;

  // One title string per commit, shared by every line it owns — not one copy
  // per line, which balloons the heap on large files with verbose messages.
  const titleBySha = new Map<string, string>();
  const titleFor = (commit: CommitInfo): string => {
    const cached = titleBySha.get(commit.sha);
    if (cached !== undefined) return cached;
    const message = commit.message.trim() || commit.summary;
    const excerpt =
      message.length > TITLE_MESSAGE_LIMIT ? `${message.slice(0, TITLE_MESSAGE_LIMIT)}…` : message;
    const title = `${excerpt}\n\n${shortSha(commit.sha)} · ${commit.authorName} · ${shortDate(commit.authoredAt)} (${relativeTime(commit.authoredAt)})`;
    titleBySha.set(commit.sha, title);
    return title;
  };

  return Array.from({ length: count }, (_, index) => {
    const owner = owners[index] ?? null;
    const previous = index > 0 ? (owners[index - 1] ?? null) : undefined;
    const blockStart = !(
      owner !== null &&
      previous !== undefined &&
      previous !== null &&
      (owner === 'older'
        ? previous === 'older'
        : previous !== 'older' && owner.commit.sha === previous.commit.sha)
    );

    if (owner === null) {
      return computing ? { ...EMPTY_CELL, pending: true } : EMPTY_CELL;
    }
    if (owner === 'older') {
      return {
        ...EMPTY_CELL,
        label: '· · ·',
        title: 'Comes from a commit further back. Click to look for it.',
        labelClass: 'text-zinc-500',
      };
    }
    const { commit, ...place } = owner;
    const color = colorFor(Date.parse(commit.authoredAt) || 0);
    return {
      origin: { sha: commit.sha, ...place },
      label: `${shortDate(commit.authoredAt)} ${commit.authorName}`,
      title: titleFor(commit),
      labelClass: blockStart ? color : `${color} opacity-60`,
      pending: false,
    };
  });
}
