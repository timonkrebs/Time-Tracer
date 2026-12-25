/**
 * Formats a count with its correctly pluralized noun, e.g. `1 commit`,
 * `3 commits`. Irregular nouns pass their plural explicitly:
 * `plural(2, 'branch', 'branches')`.
 */
export function plural(count: number, noun: string, pluralForm?: string): string {
  return `${count} ${pluralNoun(count, noun, pluralForm)}`;
}

/** The noun alone, pluralized for the count — for labels that place the number elsewhere. */
export function pluralNoun(count: number, noun: string, pluralForm?: string): string {
  return count === 1 ? noun : (pluralForm ?? `${noun}s`);
}
