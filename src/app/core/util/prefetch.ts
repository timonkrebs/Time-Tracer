/**
 * Loads something for each of `items` and yields the results in order, keeping
 * up to `size` requests in flight. The requests of a history walk overlap that
 * way although their results are used strictly one after the other.
 *
 * A failed request surfaces when its turn comes. Leaving the loop early starts
 * no further requests.
 */
export async function* prefetched<T, R>(
  items: readonly T[],
  size: number,
  load: (item: T) => Promise<R>,
): AsyncGenerator<readonly [T, R], void, undefined> {
  const inFlight: Promise<R>[] = [];
  let next = 0;
  for (const item of items) {
    while (next < items.length && inFlight.length < size) {
      const request = load(items[next++]);
      // Marked as handled: the loop may end before this one's turn comes.
      request.catch(() => {});
      inFlight.push(request);
    }
    yield [item, await inFlight.shift()!];
  }
}
