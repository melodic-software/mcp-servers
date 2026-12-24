export const MAX_PAGE_SIZE = "50";

export async function collectUpTo<T, R>(
  source: AsyncIterable<T>,
  limit: number,
  map: (item: T) => R,
): Promise<R[]> {
  const collected: R[] = [];
  for await (const item of source) {
    collected.push(map(item));
    if (collected.length >= limit) break;
  }
  return collected;
}
