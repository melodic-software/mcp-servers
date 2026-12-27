export const MAX_PAGE_SIZE = "50";

export interface PaginatedItems<R> {
  readonly items: R[];
  readonly hasMore: boolean;
}

export async function collectUpTo<T, R>(
  source: AsyncIterable<T>,
  limit: number,
  map: (item: T) => R,
): Promise<PaginatedItems<R>> {
  const items: R[] = [];
  let hasMore = false;
  for await (const item of source) {
    if (items.length >= limit) {
      hasMore = true;
      break;
    }
    items.push(map(item));
  }
  return { items, hasMore };
}
