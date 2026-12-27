/**
 * `next`, with every part of it that's as it was in `prev` being `prev`'s own
 * object. Each `state` from the daemon is all of it again, parsed anew, so
 * without this every tab's conversation rendered again for a change to one.
 * Items of a list are matched by `id`, if they have one, else by position.
 */
export function share<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (Array.isArray(prev) && Array.isArray(next)) {
    const byId = new Map(prev.map((item) => [item?.id, item]));
    const shared = next.map((item, index) => share(item?.id === undefined ? prev[index] : byId.get(item.id), item));
    return (shared.length === prev.length && shared.every((item, index) => Object.is(item, prev[index])) ? prev : shared) as T;
  }
  if (!isObject(prev) || !isObject(next)) return next;
  const keys = Object.keys(next);
  const shared = Object.fromEntries(keys.map((key) => [key, share(prev[key], next[key])]));
  const same = keys.length === Object.keys(prev).length && keys.every((key) => key in prev && Object.is(shared[key], prev[key]));
  return (same ? prev : shared) as T;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
