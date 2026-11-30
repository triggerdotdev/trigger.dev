/**
 * Shares the environment lookup between the window triggers a consumer starts in one tick. The
 * consumer makes a new one every tick and drops the old one, so nothing outlives a tick: this is
 * not a cache across ticks (the webapp keeps no in-process caches).
 */
export type BufferTickMemo = <T>(key: string, resolve: () => Promise<T>) => Promise<T>;

export function newBufferTickMemo(): BufferTickMemo {
  const values = new Map<string, Promise<unknown>>();
  return <T>(key: string, resolve: () => Promise<T>) => {
    let value = values.get(key) as Promise<T> | undefined;
    if (!value) {
      value = resolve();
      values.set(key, value);
      // A failed lookup is retried by the next window, not shared.
      value.catch(() => values.delete(key));
    }
    return value;
  };
}
