import { EMPTY_HISTORY, HistoryScope } from './history-dataset';
import { describeScope, scopeName, scopeSlug } from './history-label';

const scope = (overrides: Partial<HistoryScope>): HistoryScope => ({
  ...EMPTY_HISTORY.scope,
  ...overrides,
});
const texts = (overrides: Partial<HistoryScope>, running?: boolean): string[] =>
  describeScope(scope(overrides), running).map((part) => part.text);

describe('scope labels', () => {
  it('names a capped window by its size and a complete one as the whole history', () => {
    expect(scopeName(scope({ commits: 75, limit: 75 }))).toBe('last 75 commits');
    expect(scopeName(scope({ commits: 319, complete: true }))).toBe('whole history');
    expect(scopeSlug(scope({ commits: 75, limit: 75 }))).toBe('last-75-commits');
    expect(scopeSlug(scope({ commits: 319, complete: true }))).toBe('whole-history');
  });

  it('states a single count when every commit is used everywhere', () => {
    expect(texts({ commits: 75, counted: 75, limit: 75 })).toEqual(['last 75 commits']);
    expect(texts({ commits: 40, counted: 40, limit: 75, complete: true })).toEqual([
      'whole history · 40 commits',
    ]);
  });

  it('states both counts, and why, when the file metrics use fewer commits', () => {
    const [read, used] = describeScope(
      scope({ commits: 75, counted: 72, sweeps: 2, withoutFiles: 1, limit: 75 }),
    );
    expect(read.text).toBe('last 75 commits');
    expect(used.text).toBe('72 in file metrics');
    expect(used.title).toContain('72 of the 75 commits');
    expect(used.title).toContain('2 change more than 25 files at once');
    expect(used.title).toContain('1 changes no file that is analysed');
    expect(used.title).toContain('come from all 75');
  });

  it('names only the reasons that apply', () => {
    const [, used] = describeScope(scope({ commits: 10, counted: 9, sweeps: 1 }));
    expect(used.title).toContain('1 changes more than 25 files');
    expect(used.title).not.toContain('no file that is analysed');
  });

  it('mentions what was left out', () => {
    expect(
      texts({ commits: 5, counted: 5, complete: true, generatedFiles: 2, mergesSkipped: 1 }),
    ).toEqual(['whole history · 5 commits', '2 generated hidden', '1 merge skipped']);
  });

  it('counts towards the limit while the walk runs', () => {
    expect(texts({ commits: 40, counted: 38, limit: 75 }, true)).toEqual(['40/75 commits…']);
    expect(texts({ commits: 1, counted: 1, limit: null }, true)).toEqual(['1 commit…']);
  });
});
