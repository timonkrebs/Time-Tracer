/**
 * Words for what a set of Insights numbers covers. Headers, hints and exports
 * all describe a {@link HistoryScope} through these, so one and the same walk
 * never reads as two different commit counts.
 */

import { fileSlug } from './data-export';
import { HistoryScope, SWEEP_FILES } from './history-dataset';
import { plural, pluralNoun } from './plural';

/** One statement about a scope, with the reasoning behind it for a tooltip. */
export interface ScopePart {
  readonly text: string;
  readonly title?: string;
}

/** The window in short: `whole history` or `last 75 commits`. */
export function scopeName(scope: HistoryScope): string {
  return scope.complete ? 'whole history' : `last ${plural(scope.commits, 'commit')}`;
}

/** The window for a file name: `whole-history` or `last-75-commits`. */
export function scopeSlug(scope: HistoryScope): string {
  return fileSlug(scopeName(scope));
}

/**
 * What the numbers are based on: the commits read, how many of them the file
 * metrics use when those are fewer, and what was left out. `running` counts up
 * towards the limit instead.
 */
export function describeScope(scope: HistoryScope, running = false): ScopePart[] {
  const { commits, counted, limit, generatedFiles, mergesSkipped } = scope;
  const parts: ScopePart[] = [];
  if (running) {
    const target = limit === null ? '' : `/${limit}`;
    parts.push({ text: `${commits}${target} ${pluralNoun(limit ?? commits, 'commit')}…` });
  } else {
    const total = scope.complete ? ` · ${plural(commits, 'commit')}` : '';
    parts.push({ text: `${scopeName(scope)}${total}` });
    if (counted < commits) {
      parts.push({ text: `${counted} in file metrics`, title: whyFewer(scope) });
    }
  }
  if (generatedFiles > 0) {
    parts.push({
      text: `${generatedFiles} generated hidden`,
      title: `${plural(generatedFiles, 'generated/vendored file')} (lockfiles, build output, minified assets) ${
        generatedFiles === 1 ? 'is' : 'are'
      } excluded from these metrics`,
    });
  }
  if (mergesSkipped > 0) {
    parts.push({
      text: `${plural(mergesSkipped, 'merge')} skipped`,
      title: `${plural(mergesSkipped, 'merge commit')} ${
        mergesSkipped === 1 ? 'is' : 'are'
      } left out, like git log --no-merges: a merge repeats every change of the branch it merges, which would count those changes twice and credit them to whoever merged`,
    });
  }
  return parts;
}

/** Why the file metrics use fewer commits than were read. */
function whyFewer({ commits, counted, sweeps, withoutFiles }: HistoryScope): string {
  const reasons: string[] = [];
  if (sweeps > 0) {
    reasons.push(
      `${sweeps} ${sweeps === 1 ? 'changes' : 'change'} more than ${SWEEP_FILES} files at once and would couple everything to everything`,
    );
  }
  if (withoutFiles > 0) {
    reasons.push(
      `${withoutFiles} ${withoutFiles === 1 ? 'changes' : 'change'} no file that is analysed`,
    );
  }
  return (
    `${counted} of the ${plural(commits, 'commit')} count for hotspots, coupling, knowledge and shared files: ` +
    `${reasons.join(', ')}. Developers, their commit counts and commit times come from all ${commits}.`
  );
}
