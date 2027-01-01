import { CommitInfo } from '../models';
import { diffLines, splitLines } from '../util/diff';
import { LineRange, changeRegions, followRange, regionTouchesRange } from '../util/line-range';
import {
  EarlierVersion,
  FilePast,
  FileVersion,
  NO_MAKER,
  UnknownVersion,
  Way,
  isOnWay,
  newestOf,
  versionKey,
} from './file-past';

/** A commit that has changed the lines of a trace. */
export interface LineTraceHit {
  readonly commit: CommitInfo;
  /** What the file is called there. */
  readonly path: string;
  /** Where the lines are in that version. */
  readonly range: LineRange;
  /** What the file was called before, if that commit has renamed it as well. */
  readonly previousPath?: string;
  /** Whether the lines begin there: no version before has any of them. */
  readonly isOrigin: boolean;
}

/** Where the lines of a trace begin. */
export interface LineTraceOrigin {
  readonly sha: string;
  readonly path: string;
  readonly range: LineRange;
}

/** A version that a trace has come to, with the lines that it follows there. */
interface TracedVersion {
  readonly version: FileVersion;
  readonly range: LineRange;
  readonly way: Way;
}

/**
 * Follows lines of a file back through its past, like `git log -L`: to a version before that
 * has them unchanged, if there is one, else to all those that have some of them.
 */
export class TraceWalk {
  /** The commits that have changed the lines, in the order in which it has come to them. */
  hits: readonly LineTraceHit[] = [];
  /** Where the lines begin; with several beginnings, the one with most of them. */
  origin: LineTraceOrigin | null = null;
  /** How many versions it has examined, and how many it has read for that. */
  scanned = 0;
  read = 1;

  /** What is still to be examined, and which lines were followed where it has been. */
  private open: ReadonlyMap<string, TracedVersion>;
  private readonly examined = new Map<string, LineRange>();

  constructor(
    private readonly past: Pick<FilePast, 'before'>,
    version: FileVersion,
    range: LineRange,
  ) {
    const key = versionKey(version);
    this.open = new Map([[key, { version, range, way: { key, before: null } }]]);
  }

  get isDone(): boolean {
    return this.open.size === 0;
  }

  /**
   * Examines the newest version that is left. Resolves with the reason if it cannot get past
   * that one. Rejects when something it takes could not be read; then nothing has changed, and
   * it can be tried again. The same goes for when nobody waits for it any more.
   */
  async next(wanted: () => boolean): Promise<UnknownVersion | null> {
    const { version, range, way } = newestOf([...this.open.values()]);
    const { path, maker: commit } = version;
    const lines = splitLines(version.text);
    let sides: { readonly earlier: EarlierVersion; readonly range: LineRange }[] = [];
    let isHit = true;
    let previousPath: string | undefined;
    let unknown: UnknownVersion | null = null;
    let read = 0;
    for await (const earlier of this.past.before(version, wanted)) {
      read++;
      if ('unknown' in earlier) {
        unknown = earlier;
        continue;
      }
      if (earlier.isFirst && earlier.path !== path) previousPath = earlier.path;
      const ops = diffLines(splitLines(earlier.text), lines);
      const mapped = followRange(ops, range);
      if (!mapped) continue;
      isHit = changeRegions(ops).some((region) => regionTouchesRange(region, range));
      sides = [...(isHit ? sides : []), { earlier, range: mapped }];
      if (!isHit) break;
    }
    if (!wanted()) return null;
    if (isHit && unknown) return unknown; // it may have the lines as they are

    const open = new Map(this.open);
    open.delete(way.key);
    for (const { earlier, range: mapped } of sides) {
      const maker = await earlier.maker();
      if (!wanted()) return null;
      const next = maker && { path: earlier.path, text: earlier.text, maker };
      const key = next && versionKey(next);
      if (!key || (this.examined.has(key) && isOnWay(way, key))) return NO_MAKER;
      // Another side may have led there before, and with wrong dates it has been examined since.
      const known = open.get(key)?.range ?? this.examined.get(key);
      if (known && !open.has(key) && isSame(union(known, mapped), known)) continue;
      const range = known ? union(known, mapped) : mapped;
      open.set(key, { version: next, range, way: { key, before: way } });
    }

    this.open = open;
    this.examined.set(way.key, range);
    this.scanned++;
    this.read += read;
    const isOrigin = sides.length === 0;
    if (isOrigin && lengthOf(range) >= lengthOf(this.origin?.range)) {
      this.origin = { sha: commit.sha, path, range };
    }
    if (isHit) {
      const others = this.hits.filter((hit) => hit.commit.sha !== commit.sha || hit.path !== path);
      this.hits = [...others, { commit, path, range, previousPath, isOrigin }];
    }
    return null;
  }
}

/** From the first line of both to the last. */
function union(a: LineRange, b: LineRange): LineRange {
  return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
}

function lengthOf(range: LineRange | undefined): number {
  return range ? range.end - range.start + 1 : 0;
}

function isSame(a: LineRange, b: LineRange): boolean {
  return a.start === b.start && a.end === b.end;
}
