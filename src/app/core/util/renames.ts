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

/** Files compared by content at most, so that a mass change stays quick. */
const MAX_FILES = 100;
/** The same where there is not much to compare each of them with. */
const MAX_FILES_FEW_PAIRS = 1000;
/** The same for a single file that was added. */
const MAX_FILES_ONE_ADDED = 2000;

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
    maxFiles: number,
    { onlyPairs = false } = {},
  ): Promise<void> => {
    const waiting = groupBy(sources(), (file) => (file.oid === EMPTY_BLOB ? null : key(file)));
    const groups = [...groupBy(targets(), key)].flatMap(([name, arrivals]) => {
      const departures = waiting.get(name);
      if (!departures || (onlyPairs && departures.length + arrivals.length > 2)) return [];
      return [{ departures, arrivals }];
    });
    // Checked before any two are paired up: that takes the square of their number.
    const files = groups.flatMap(({ departures, arrivals }) => [...departures, ...arrivals]);
    if (files.length > maxFiles) return;
    for (const { oid } of files) {
      if (bags.has(oid)) continue;
      const text = await read(oid);
      bags.set(oid, text === null ? null : bagOf(text));
    }
    groups
      .flatMap(({ departures, arrivals }) =>
        arrivals.flatMap((target) =>
          departures.map((source) => ({
            source,
            target,
            score: similarity(bags.get(source.oid), bags.get(target.oid)),
            nameScore: nameOf(source) === nameOf(target) ? 1 : 0,
          })),
        ),
      )
      .filter(({ score }) => score >= minimum)
      .sort((a, b) => b.score - a.score || b.nameScore - a.nameScore)
      .forEach(({ source, target }) => {
        if (!moved.has(source.path) && !renames.has(target.path)) pair(source, target);
      });
  };
  await pairSimilar(nameOf, MIN_SIMILARITY_SAME_NAME, MAX_FILES_FEW_PAIRS, { onlyPairs: true });
  await pairSimilar(() => '', MIN_SIMILARITY, added.length > 1 ? MAX_FILES : MAX_FILES_ONE_ADDED);
  // Where that was too much, the files of a name are at least compared with each other.
  await pairSimilar(nameOf, MIN_SIMILARITY_SAME_NAME, MAX_FILES_FEW_PAIRS);
  await pairSimilar(({ path }) => stemOf(path), MIN_SIMILARITY_SAME_NAME, MAX_FILES_FEW_PAIRS);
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

/**
 * The share of the larger text that both have in common, 0..1. Lines count by
 * their length and wherever they stand, as in git, so braces and blank lines do
 * not make two files alike and a reordered file still is.
 */
function similarity(a: LineBag | null | undefined, b: LineBag | null | undefined): number {
  if (!a || !b) return 0;
  const larger = Math.max(a.size, b.size);
  if (Math.min(a.size, b.size) < larger * MIN_SIMILARITY) return 0;
  let shared = 0;
  for (const [line, count] of a.lines) {
    shared += Math.min(count, b.lines.get(line) ?? 0) * (line.length + 1);
  }
  return shared / larger;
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
