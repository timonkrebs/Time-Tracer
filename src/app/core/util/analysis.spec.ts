import { AggregateCommit, aggregateInsights, windowNow } from './analysis';

function commitAt(sha: string, authoredAt: string, authorName: string): AggregateCommit {
  return { sha, authoredAt, authorName, authorEmail: null, files: ['src/a.ts'] };
}

describe('windowNow', () => {
  it('is the newest parseable commit time', () => {
    expect(
      windowNow([
        { authoredAt: '2021-03-01T10:00:00Z' },
        { authoredAt: 'not a date' },
        { authoredAt: '2021-03-02T10:00:00+02:00' },
      ]),
    ).toBe(Date.parse('2021-03-02T08:00:00Z'));
  });

  it('is undefined for a window without dates', () => {
    expect(windowNow([])).toBeUndefined();
    expect(windowNow([{ authoredAt: '' }])).toBeUndefined();
  });
});

describe('aggregateInsights', () => {
  it('measures recency from the last commit of the window, not from today', () => {
    // A project that went quiet years ago, analysed today: Ada committed
    // last, Grace half a year before her.
    const commits = [
      commitAt('c2', '2021-06-01T10:00:00Z', 'Ada'),
      commitAt('c1', '2020-12-01T10:00:00Z', 'Grace'),
    ];
    const sizes = new Map([['src/a.ts', 100]]);

    const { knowledge, hotspots } = aggregateInsights({ commits, sizes, partial: false });

    const ada = knowledge.authors.find((author) => author.name === 'Ada');
    const grace = knowledge.authors.find((author) => author.name === 'Grace');
    // The last committer is still "active" relative to the project's own
    // timeline; the one silent for half a year before that has gone quiet.
    expect(ada?.active).toBe(true);
    expect(ada?.departed).toBe(0);
    expect(grace?.active).toBe(false);
    // The hotspot score decays from the last commit, so it does not shrink
    // towards zero just because the analysis runs years later.
    expect(hotspots[0]?.metric.score).toBeGreaterThan(1);
  });
});
