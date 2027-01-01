import { LimitedCache } from './limited-cache';

describe('LimitedCache', () => {
  const names = ['a', 'b', 'c', 'd'];
  let cache: LimitedCache<string>;

  beforeEach(() => {
    cache = new LimitedCache(10);
    cache.add('a', 'text of a', 4);
    cache.add('b', 'text of b', 6);
  });

  it('keeps all up to the limit', () => {
    expect(names.map((name) => cache.get(name))).toEqual([
      'text of a',
      'text of b',
      undefined,
      undefined,
    ]);
  });

  it('gives up what nobody has asked for the longest, and no more than it has to', () => {
    cache.get('a');
    cache.add('c', 'text of c', 1);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('text of a');
    cache.add('d', 'text of d', 5); // all three make 10
    expect(cache.get('c')).toBe('text of c');
    cache.add('b', 'text of b', 7); // a is older than d, and it takes both
    expect(names.filter((name) => cache.get(name))).toEqual(['b', 'c']);
  });

  it('counts once what two have read at the same time', () => {
    cache.add('b', 'text of b', 6);
    expect(cache.get('a')).toBe('text of a');
    cache.add('b', 'text of b', 6); // so this is the latest again
    cache.add('c', 'text of c', 1);
    expect(names.filter((name) => cache.get(name))).toEqual(['b', 'c']);
  });

  it('can be emptied, and keeps as much as before', () => {
    cache.clear();
    expect(cache.get('a')).toBeUndefined();
    cache.add('c', 'text of c', 5);
    cache.add('d', 'text of d', 5);
    expect(cache.get('c')).toBe('text of c');
  });
});
