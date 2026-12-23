import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { soleElement } from "../test-support/assertions.ts";
import { detectOverlaps } from "./overlaps.ts";

describe("detectOverlaps", () => {
  it("should return empty array when no items", () => {
    assert.deepEqual(detectOverlaps([], 195), []);
  });

  it("should return empty array for single item", () => {
    const items = [{ id: "1", content: "Test", x: 0, y: 0 }];
    assert.deepEqual(detectOverlaps(items, 195), []);
  });

  it("should detect items at same position as overlapping", () => {
    const items = [
      { id: "1", content: "Item A", x: 100, y: 100 },
      { id: "2", content: "Item B", x: 100, y: 100 },
    ];
    const pair = soleElement(detectOverlaps(items, 195));
    assert.equal(pair.a.id, "1");
    assert.equal(pair.b.id, "2");
    assert.equal(pair.dx, 0);
    assert.equal(pair.dy, 0);
  });

  it("should detect items within threshold as overlapping", () => {
    const items = [
      { id: "1", content: "Item A", x: 0, y: 0 },
      { id: "2", content: "Item B", x: 100, y: 80 },
    ];
    const pair = soleElement(detectOverlaps(items, 195));
    assert.equal(pair.dx, 100);
    assert.equal(pair.dy, 80);
  });

  it("should NOT detect items beyond threshold", () => {
    const items = [
      { id: "1", content: "Item A", x: 0, y: 0 },
      { id: "2", content: "Item B", x: 300, y: 0 },
    ];
    assert.deepEqual(detectOverlaps(items, 195), []);
  });

  it("should NOT detect items close on X but far on Y", () => {
    const items = [
      { id: "1", content: "Item A", x: 0, y: 0 },
      { id: "2", content: "Item B", x: 50, y: 500 },
    ];
    assert.deepEqual(detectOverlaps(items, 195), []);
  });

  it("should detect close reactor rows (80px y-offset)", () => {
    const items = [
      { id: "primary", content: "[Role A] Event started", x: 1500, y: 500 },
      { id: "reactor", content: "[Role A] Follow-up triggered", x: 1500, y: 580 },
    ];
    assert.equal(soleElement(detectOverlaps(items, 195)).dy, 80);
  });

  it("should NOT flag items with proper 500px lane spacing", () => {
    const items = [
      { id: "1", content: "[Role A] Event", x: 1500, y: 500 },
      { id: "2", content: "[Billing] Event", x: 1500, y: 1000 },
    ];
    assert.deepEqual(detectOverlaps(items, 195), []);
  });

  it("should handle many items efficiently", () => {
    const items = Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      content: `Item ${i}`,
      x: (i % 10) * 250,
      y: Math.floor(i / 10) * 250,
    }));
    assert.deepEqual(detectOverlaps(items, 195), []);
  });

  it("should detect all overlaps in a dense cluster", () => {
    const items = [
      { id: "1", content: "A", x: 0, y: 0 },
      { id: "2", content: "B", x: 0, y: 0 },
      { id: "3", content: "C", x: 0, y: 0 },
      { id: "4", content: "D", x: 0, y: 0 },
    ];
    assert.equal(detectOverlaps(items, 195).length, 6);
  });

  it("should respect custom threshold", () => {
    const items = [
      { id: "1", content: "A", x: 0, y: 0 },
      { id: "2", content: "B", x: 100, y: 0 },
    ];
    assert.deepEqual(detectOverlaps(items, 50), []);
    assert.equal(detectOverlaps(items, 150).length, 1);
  });

  it("should detect boundary case at exactly threshold - 1", () => {
    const items = [
      { id: "1", content: "A", x: 0, y: 0 },
      { id: "2", content: "B", x: 194, y: 0 },
    ];
    assert.equal(detectOverlaps(items, 195).length, 1);
  });

  it("should NOT detect at exactly threshold", () => {
    const items = [
      { id: "1", content: "A", x: 0, y: 0 },
      { id: "2", content: "B", x: 195, y: 0 },
    ];
    assert.deepEqual(detectOverlaps(items, 195), []);
  });
});
