// Pure storage helpers over any chrome.storage.StorageArea (local or session).

export type Area = chrome.storage.StorageArea;

/** The value stored under `key`, or `fallback`. */
export async function stored<T>(area: Area, key: string, fallback: T): Promise<T> {
  const found: Record<string, unknown> = await area.get(key);
  const value = found[key];
  return value === undefined ? fallback : (value as T);
}

export function set(area: Area, key: string, value: unknown): Promise<void> {
  return area.set({ [key]: value });
}

export function remove(area: Area, key: string): Promise<void> {
  return area.remove(key);
}

/** A queue: runs `task`s one after another, so read-modify-write cycles cannot interleave. */
export function makeLock(): <T>(task: () => Promise<T> | T) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T> | T): Promise<T> => {
    const run = chain.then(task);
    chain = run.catch(() => {});
    return run;
  };
}
