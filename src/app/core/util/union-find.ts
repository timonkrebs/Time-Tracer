/**
 * Disjoint sets of string keys, for grouping things that are linked pairwise
 * (coupled files, collaborating developers, spellings of one author). A set is
 * represented by whichever of its keys was added first, so the representative
 * stays put while the set grows.
 */
export class UnionFind {
  private readonly parent = new Map<string, string>();
  private readonly order = new Map<string, number>();

  /** Registers `key` as a set of its own, unless it is already known. */
  add(key: string): void {
    if (this.parent.has(key)) return;
    this.order.set(key, this.order.size);
    this.parent.set(key, key);
  }

  /** The representative of the set `key` belongs to (`key` itself when unknown). */
  find(key: string): string {
    let root = key;
    for (let next = this.parent.get(root); next !== undefined && next !== root; ) {
      root = next;
      next = this.parent.get(root);
    }
    // Point the whole path straight at the root, so later lookups are short.
    for (let current = key; current !== root; ) {
      const next = this.parent.get(current)!;
      this.parent.set(current, root);
      current = next;
    }
    return root;
  }

  /** Joins the sets of `a` and `b`, registering either one that is new. */
  union(a: string, b: string): void {
    this.add(a);
    this.add(b);
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    if (this.order.get(rootA)! < this.order.get(rootB)!) this.parent.set(rootB, rootA);
    else this.parent.set(rootA, rootB);
  }
}
