import assert from "node:assert/strict";

export function soleElement<T>(items: readonly T[]): T {
  assert.equal(items.length, 1);
  return elementAt(items, 0);
}

export function elementAt<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item !== undefined);
  return item;
}
