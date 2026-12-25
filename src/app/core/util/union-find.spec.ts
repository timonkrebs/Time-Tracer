import { UnionFind } from './union-find';

describe('UnionFind', () => {
  it('joins keys transitively and keeps unrelated ones apart', () => {
    const sets = new UnionFind();
    sets.union('a', 'b');
    sets.union('c', 'd');
    sets.union('b', 'c');
    sets.add('e');

    expect(new Set(['a', 'b', 'c', 'd'].map((key) => sets.find(key))).size).toBe(1);
    expect(sets.find('e')).toBe('e');
  });

  it('keeps the key added first as the representative while the set grows', () => {
    const sets = new UnionFind();
    sets.add('first');
    sets.union('second', 'third');
    sets.union('third', 'first');

    expect(sets.find('third')).toBe('first');
    expect(sets.find('second')).toBe('first');
  });

  it('treats an unknown key as a set of its own', () => {
    expect(new UnionFind().find('nobody')).toBe('nobody');
  });
});
