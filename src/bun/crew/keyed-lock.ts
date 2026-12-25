/** One run at a time for each key, in the order they were asked for. A run
 *  that fails doesn't stop the ones behind it. Not reentrant. */
export function keyedLock(): <T>(key: string, run: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return (key, run) => {
    const next = (tails.get(key) ?? Promise.resolve()).then(run, run);
    const tail = next.catch(() => {});
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return next;
  };
}

/** The lock around a project's orchestrator: messages to it, and its life. */
export const withLeadLock = keyedLock();

/** The lock around the tasks it makes and starts: two calls with one key make one task, and Stop all sees every start. */
export const withStartLock = keyedLock();
