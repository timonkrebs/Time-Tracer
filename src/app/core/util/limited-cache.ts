/** Keeps values up to a total size. Then it gives up those that were not asked for the longest. */
export class LimitedCache<T> {
  /** The latest one comes last. */
  private readonly entries = new Map<string, { readonly value: T; readonly size: number }>();
  private size = 0;

  constructor(private readonly limit: number) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry?.value;
  }

  add(key: string, value: T, size: number): void {
    this.size += size - (this.entries.get(key)?.size ?? 0);
    this.entries.delete(key);
    this.entries.set(key, { value, size });
    for (const [oldest, entry] of this.entries) {
      if (this.size <= this.limit) return;
      this.entries.delete(oldest);
      this.size -= entry.size;
    }
  }

  clear(): void {
    this.entries.clear();
    this.size = 0;
  }
}
