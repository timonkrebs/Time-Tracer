/** Keeps what was added last, up to a total size. Beyond that, it starts anew. */
export class LimitedCache<T> {
  private readonly values = new Map<string, T>();
  private size = 0;

  constructor(private readonly limit: number) {}

  get(key: string): T | undefined {
    return this.values.get(key);
  }

  add(key: string, value: T, size: number): void {
    this.size += size;
    if (this.size > this.limit) {
      this.values.clear();
      this.size = size;
    }
    this.values.set(key, value);
  }
}
