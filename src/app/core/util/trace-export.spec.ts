import { TraceForExport, traceToMarkdown } from './trace-export';

function hit(path: string, sha: string, summary: string, authorName: string, authoredAt: string) {
  const htmlUrl = `https://example.com/${sha}`;
  return { path, commit: { sha, summary, authorName, authoredAt, htmlUrl } };
}

describe('traceToMarkdown', () => {
  it('renders a header, count and one bullet per commit', () => {
    const trace: TraceForExport = {
      path: 'src/app.ts',
      anchorSha: 'ddddddd4',
      range: { start: 10, end: 12 },
      origin: {},
      hits: [
        hit('src/app.ts', 'aaaaaaa1', 'fix: tweak it', 'Ada', '2024-01-02T00:00:00Z'),
        hit('lib/old.ts', 'bbbbbbb2', 'feat: add it', 'Bob', '2023-06-01T00:00:00Z'),
      ],
    };

    expect(traceToMarkdown(trace)).toBe(
      [
        '### Trace of `src/app.ts` lines 10–12 at `ddddddd`',
        '',
        '2 commits changed these lines:',
        '- [`aaaaaaa`](https://example.com/aaaaaaa1) fix: tweak it — Ada, 02.01.2024',
        '- [`bbbbbbb`](https://example.com/bbbbbbb2) feat: add it — Bob, 01.06.2023, in `lib/old.ts`',
      ].join('\n'),
    );
  });

  it('uses the singular form and a single-line range', () => {
    const md = traceToMarkdown({
      path: 'a.ts',
      anchorSha: 'ddddddd4',
      range: { start: 5, end: 5 },
      origin: {},
      hits: [hit('a.ts', 'c1c1c1c1', 'init', 'Ada', '2024-01-01T00:00:00Z')],
    });
    expect(md).toContain('### Trace of `a.ts` line 5');
    expect(md).toContain('1 commit changed these lines:');
  });

  it('says when it has not come to the origin of the lines', () => {
    const md = traceToMarkdown({
      path: 'a.ts',
      anchorSha: 'ddddddd4',
      range: { start: 1, end: 2 },
      origin: null,
      hits: [hit('a.ts', 'c1c1c1c1', 'init', 'Ada', '2024-01-01T00:00:00Z')],
    });
    expect(md).toContain('(older ones were not searched)');
  });
});
