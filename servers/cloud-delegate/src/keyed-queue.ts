/** Runs tasks with the same key one after another. A failed task does not stop the next one. */
export function createKeyedQueue() {
  const lastByKey = new Map<string, Promise<unknown>>();
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const result = (lastByKey.get(key) ?? Promise.resolve()).then(task);
    lastByKey.set(
      key,
      result.catch(() => undefined),
    );
    return result;
  };
}
