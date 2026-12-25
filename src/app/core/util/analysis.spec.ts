import { aggregateInsights } from './analysis';
import { EMPTY_HISTORY, HistoryCommit, HistoryDataset, HistoryScope } from './history-dataset';

function commitAt(sha: string, authoredAt: string, name: string): HistoryCommit {
  return {
    sha,
    authoredAt,
    author: { id: name.toLowerCase(), name, bot: false },
    files: ['src/a.ts', 'src/b.ts'],
    deletions: 0,
  };
}

function dataset(commits: readonly HistoryCommit[], scope: Partial<HistoryScope>): HistoryDataset {
  return { ...EMPTY_HISTORY, commits, scope: { ...EMPTY_HISTORY.scope, ...scope } };
}

const SIZES = new Map([['src/a.ts', 100]]);

describe('aggregateInsights', () => {
  // A project that went quiet years ago, analysed today: Ada committed last,
  // Grace half a year before her.
  const commits = [
    commitAt('c2', '2021-06-01T10:00:00Z', 'Ada'),
    commitAt('c1', '2020-12-01T10:00:00Z', 'Grace'),
  ];
  const span = { from: commits[1].authoredAt, to: commits[0].authoredAt };

  it('measures recency from the last commit of the window, not from today', () => {
    const history = dataset(commits, span);
    const { knowledge, hotspots } = aggregateInsights({ history, sizes: SIZES });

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

  it('rates the knowledge of files that still exist only', () => {
    const history = dataset(commits, span);
    const { knowledge, hotspots } = aggregateInsights({ history, sizes: SIZES });

    expect(knowledge.files.map((file) => file.path)).toEqual(['src/a.ts']);
    // A deleted file was still a hotspot while it lasted.
    expect(hotspots.map((hot) => hot.path)).toContain('src/b.ts');
  });

  it('rates files that a truncated listing does not name', () => {
    const history = dataset(commits, span);
    const { knowledge } = aggregateInsights({ history, sizes: SIZES, truncated: true });

    expect(knowledge.files.map((file) => file.path).sort()).toEqual(['src/a.ts', 'src/b.ts']);

    // The listing decides on `src/a.ts`: a merge can keep what a branch has deleted.
    const { knowledge: later } = aggregateInsights({
      history: { ...history, deleted: new Set(['src/a.ts', 'src/b.ts']) },
      sizes: SIZES,
      truncated: true,
    });
    expect(later.files.map((file) => file.path)).toEqual(['src/a.ts']);
  });

  it('yields nothing but coupling for the history of a single file', () => {
    const history = dataset(commits, { ...span, focus: 'src/a.ts' });
    const { result, hotspots, teamGraph, knowledge, forecast } = aggregateInsights({
      history,
      sizes: SIZES,
      minSupport: 1,
    });

    expect(result.pairs).toMatchObject([{ a: 'src/a.ts', b: 'src/b.ts', support: 2 }]);
    expect(hotspots).toEqual([]);
    expect(teamGraph.developers).toEqual([]);
    expect(knowledge).toEqual({ authors: [], files: [] });
    expect(forecast.files).toEqual([]);
  });
});
