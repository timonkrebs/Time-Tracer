import { LimitedCache } from './limited-cache';

describe('LimitedCache', () => {
  it('keeps all up to the limit, and from there on only the latest', () => {
    const cache = new LimitedCache<string>(10);
    const kept = () => ['a', 'b', 'c', 'd'].filter((key) => cache.get(key) === `text of ${key}`);

    cache.add('a', 'text of a', 4);
    cache.add('b', 'text of b', 6);
    expect(kept()).toEqual(['a', 'b']);

    cache.add('c', 'text of c', 7);
    expect(kept()).toEqual(['c']);
    cache.add('d', 'text of d', 3); // together with c, no more than the limit
    expect(kept()).toEqual(['c', 'd']);
  });
});
