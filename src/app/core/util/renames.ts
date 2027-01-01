/**
 * Rename detection for providers that only know which files a commit removed and
 * which it added. Git does not record renames either: like `git diff -M`, this
 * pairs a removed file with an added one that carries its content on.
 */

/** A file a commit removed or added, with the id of its content (blob oid). */
export interface FileContent {
  readonly path: string;
  readonly oid: string;
}

/** The oid of every empty file. */
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** An edited file still counts as renamed while it keeps this share of its content. */
const MIN_SIMILARITY = 0.5;
/** The same for the only two files of a name, which are checked first (git's figures). */
const MIN_SIMILARITY_SAME_NAME = 0.75;

/** Files compared by content at most, for each of them has to be read. Git stops there as well. */
const MAX_FILES = 2000;
/** The length of all of them together, for they are kept in memory meanwhile. */
const MAX_LENGTH = 100_000_000;

/** The lines of a text with how often each occurs, and its overall length. */
export interface LineBag {
  readonly lines: ReadonlyMap<string, number>;
  readonly size: number;
}

/**
 * Finds the added files that are removed files under a new path; maps the new
 * path to the old one. Each file is part of one rename at most. Identical
 * content decides first, then the most similar one. `read` supplies a content
 * as text, or null when it is not comparable (binary, too large). What was read
 * is put into `bags`, by oid, for whoever looks for more renames among the same files.
 */
export async function findRenames(
  removed: readonly FileContent[],
  added: readonly FileContent[],
  read: (oid: string) => Promise<string | null>,
  bags = new Map<string, LineBag | null>(),
): Promise<ReadonlyMap<string, string>> {
  const renames = new Map<string, string>();
  const moved = new Set<string>();
  const pair = (source: FileContent, target: FileContent): void => {
    renames.set(target.path, source.path);
    moved.add(source.path);
  };
  const sources = (): FileContent[] => removed.filter(({ path }) => !moved.has(path));
  const targets = (): FileContent[] => added.filter(({ path }) => !renames.has(path));

  const pairIdentical = (key: (file: FileContent) => string | null): void => {
    const waiting = groupBy(sources(), key);
    for (const target of targets()) {
      const source = waiting.get(key(target) ?? '')?.shift();
      if (source) pair(source, target);
    }
  };
  pairIdentical((file) => `${file.oid} ${nameOf(file)}`);
  // Two empty files have nothing in common but being empty.
  pairIdentical(({ oid }) => (oid === EMPTY_BLOB ? null : oid));

  const pairSimilar = async (
    key: (file: FileContent) => string,
    minimum: number,
    { onlyPairs = false } = {},
  ): Promise<void> => {
    const waiting = groupBy(sources(), (file) => (file.oid === EMPTY_BLOB ? null : key(file)));
    const groups = [...groupBy(targets(), key)].flatMap(([name, arrivals]) => {
      const departures = waiting.get(name);
      if (!departures || (onlyPairs && departures.length + arrivals.length > 2)) return [];
      return [{ departures, arrivals }];
    });
    const files = groups.flatMap(({ departures, arrivals }) => [...departures, ...arrivals]);
    if (files.length > MAX_FILES) return;
    let length = 0;
    for (const { oid } of files) {
      if (!bags.has(oid)) {
        const text = await read(oid);
        bags.set(oid, text === null ? null : bagOf(text));
      }
      length += bags.get(oid)?.size ?? 0;
      if (length > MAX_LENGTH) return;
    }
    groups
      .flatMap(({ departures, arrivals }) => similarPairs(departures, arrivals, bags, minimum))
      .sort((a, b) => b.score - a.score || b.nameScore - a.nameScore)
      .forEach(({ source, target }) => {
        if (!moved.has(source.path) && !renames.has(target.path)) pair(source, target);
      });
  };
  await pairSimilar(nameOf, MIN_SIMILARITY_SAME_NAME, { onlyPairs: true });
  await pairSimilar(() => '', MIN_SIMILARITY);
  // Where that was too much, the files of a name are at least compared with each other, also
  // if they have got another ending.
  await pairSimilar(({ path }) => stemOf(path), MIN_SIMILARITY_SAME_NAME);
  return renames;
}

/**
 * The name of a file without folders and ending, and without a difference between A and a.
 * That is what stays when, say, all of the .js in a project become .ts.
 */
export function stemOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  return name.replace(/(.)\.[^.]*$/, '$1');
}

interface Candidate {
  readonly source: FileContent;
  readonly target: FileContent;
  /** The share of the larger text that both have in common, 0..1. */
  readonly score: number;
  readonly nameScore: number;
}

/**
 * The pairs that have at least that share in common. Lines count by their length and
 * wherever they stand, as in git, so braces and blank lines do not make two files alike and
 * a reordered file still is. An index tells which of the added files have a line, as most
 * pairs have hardly one in common.
 */
function similarPairs(
  removed: readonly FileContent[],
  added: readonly FileContent[],
  bags: ReadonlyMap<string, LineBag | null>,
  minimum: number,
): Candidate[] {
  const places = new Map<string, { readonly target: number; readonly count: number }[]>();
  added.forEach(({ oid }, target) => {
    for (const [line, count] of bags.get(oid)?.lines ?? []) {
      const known = places.get(line);
      if (known) known.push({ target, count });
      else places.set(line, [{ target, count }]);
    }
  });
  const pairs = added.map((): Candidate[] => []);
  for (const source of removed) {
    const bag = bags.get(source.oid);
    if (!bag) continue;
    const shared = new Float64Array(added.length);
    for (const [line, count] of bag.lines) {
      for (const place of places.get(line) ?? []) {
        shared[place.target] += Math.min(count, place.count) * (line.length + 1);
      }
    }
    added.forEach((target, i) => {
      const score = shared[i] / Math.max(bag.size, bags.get(target.oid)?.size ?? 0);
      if (score < minimum) return;
      pairs[i].push({
        source,
        target,
        score,
        nameScore: nameOf(source) === nameOf(target) ? 1 : 0,
      });
    });
  }
  return pairs.flat();
}

function bagOf(text: string): LineBag {
  const lines = new Map<string, number>();
  let size = 0;
  for (const line of text.split(/\r?\n/)) {
    lines.set(line, (lines.get(line) ?? 0) + 1);
    size += line.length + 1;
  }
  return { lines, size };
}

/** Groups files by key, in order; a null key leaves a file out. */
function groupBy(
  files: readonly FileContent[],
  key: (file: FileContent) => string | null,
): Map<string, FileContent[]> {
  const groups = new Map<string, FileContent[]>();
  for (const file of files) {
    const k = key(file);
    if (k === null) continue;
    const group = groups.get(k);
    if (group) group.push(file);
    else groups.set(k, [file]);
  }
  return groups;
}

/** The name of a file without its folders. */
function nameOf({ path }: FileContent): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
