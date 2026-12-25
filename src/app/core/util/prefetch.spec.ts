import { prefetched } from './prefetch';

describe('prefetched', () => {
  /** Requests that resolve on demand, plus a log of which were started. */
  function requests() {
    const started: number[] = [];
    const settle = new Map<number, { resolve: () => void; reject: (error: Error) => void }>();
    const load = (item: number): Promise<string> => {
      started.push(item);
      return new Promise((resolve, reject) =>
        settle.set(item, { resolve: () => resolve(`#${item}`), reject }),
      );
    };
    return { started, settle, load };
  }

  it('yields the results in order, whichever arrives first', async () => {
    const { settle, load } = requests();
    const seen: (readonly [number, string])[] = [];
    const done = (async () => {
      for await (const entry of prefetched([1, 2, 3], 3, load)) seen.push(entry);
    })();
    settle.get(3)!.resolve();
    settle.get(2)!.resolve();
    settle.get(1)!.resolve();
    await done;
    expect(seen).toEqual([
      [1, '#1'],
      [2, '#2'],
      [3, '#3'],
    ]);
  });

  it('keeps no more than the given number of requests in flight', async () => {
    const { started, settle, load } = requests();
    const entries = prefetched([1, 2, 3, 4], 2, load);
    const first = entries.next();
    expect(started).toEqual([1, 2]);
    settle.get(1)!.resolve();
    await first;
    expect(started).toEqual([1, 2]); // the next one starts when it is asked for
    const second = entries.next();
    expect(started).toEqual([1, 2, 3]);
    settle.get(2)!.resolve();
    await second;
    await entries.return();
    expect(started).toEqual([1, 2, 3]);
  });

  it('reports a failure at its turn, after the results before it', async () => {
    const { settle, load } = requests();
    const entries = prefetched([1, 2], 2, load);
    const first = entries.next();
    settle.get(2)!.reject(new Error('rate limit'));
    settle.get(1)!.resolve();
    expect((await first).value).toEqual([1, '#1']);
    await expect(entries.next()).rejects.toThrow('rate limit');
  });
});
