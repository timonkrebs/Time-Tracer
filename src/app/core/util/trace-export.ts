import { CommitInfo } from '../models';
import { formatRangeLabel } from './line-range';
import { shortDate, shortSha } from './relative-time';

/**
 * Minimal shape of a line trace this exporter needs — structurally satisfied
 * by the store's `LineTraceState`, so it stays decoupled from it.
 */
export interface TraceForExport {
  readonly path: string;
  /** The version in which the lines are at `range`. */
  readonly anchorSha: string;
  readonly range: { readonly start: number; readonly end: number };
  /** Where the lines begin; null as long as nobody has searched that far. */
  readonly origin: object | null;
  /** At least one. */
  readonly hits: readonly {
    /** The path of the file in that commit. */
    readonly path: string;
    readonly commit: Pick<CommitInfo, 'sha' | 'summary' | 'authorName' | 'authoredAt' | 'htmlUrl'>;
  }[];
}

/** Renders a line trace as a shareable Markdown summary. */
export function traceToMarkdown(trace: TraceForExport): string {
  const range = formatRangeLabel(trace.range);
  const header = `### Trace of \`${trace.path}\` ${range} at \`${shortSha(trace.anchorSha)}\``;
  const count = trace.hits.length;
  const intro = `${count} commit${count === 1 ? '' : 's'} changed these lines${
    trace.origin ? '' : ' (older ones were not searched)'
  }:`;
  const rows = trace.hits.map(({ commit: c, path }) => {
    const link = c.htmlUrl ? `[\`${shortSha(c.sha)}\`](${c.htmlUrl})` : `\`${shortSha(c.sha)}\``;
    const name = path === trace.path ? '' : `, in \`${path}\``;
    return `- ${link} ${c.summary} — ${c.authorName}, ${shortDate(c.authoredAt)}${name}`;
  });

  return `${header}\n\n${intro}\n${rows.join('\n')}`;
}
