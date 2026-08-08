import { plural, pluralNoun } from './plural';

describe('plural', () => {
  it('uses the singular noun for exactly one', () => {
    expect(plural(1, 'commit')).toBe('1 commit');
  });

  it('appends s for other counts', () => {
    expect(plural(0, 'change')).toBe('0 changes');
    expect(plural(2, 'file')).toBe('2 files');
  });

  it('uses the explicit plural form when given', () => {
    expect(plural(2, 'branch', 'branches')).toBe('2 branches');
    expect(plural(1, 'branch', 'branches')).toBe('1 branch');
  });
});

describe('pluralNoun', () => {
  it('returns only the noun', () => {
    expect(pluralNoun(1, 'match', 'matches')).toBe('match');
    expect(pluralNoun(5, 'match', 'matches')).toBe('matches');
  });
});
