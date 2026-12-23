import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MiroApi } from "@mirohq/miro-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { soleElement } from "../test-support/assertions.ts";
import {
  detectOverlaps,
  type FrameTransform,
  normalizeOverlapItems,
  registerOverlapTools,
} from "./overlaps.ts";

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

describe("normalizeOverlapItems", () => {
  const frames = new Map<string, FrameTransform>([
    ["frame-1", { x: 0, y: 0, width: 800, height: 600 }],
    ["frame-2", { x: 2000, y: 0, width: 800, height: 600 }],
  ]);

  it("avoids false overlaps for notes at the same local offset in separate frames", () => {
    const normalized = normalizeOverlapItems(
      [
        {
          id: "n1",
          content: "In frame 1",
          x: 100,
          y: 100,
          parentId: "frame-1",
          relativeTo: "parent_top_left",
        },
        {
          id: "n2",
          content: "In frame 2",
          x: 100,
          y: 100,
          parentId: "frame-2",
          relativeTo: "parent_top_left",
        },
      ],
      frames,
    );
    assert.deepEqual(detectOverlaps(normalized, 195), []);
  });

  it("detects collisions between framed and unframed notes in board coordinates", () => {
    // frame-1 top-left is (-400, -300); local (100, 100) => board (-300, -200)
    const normalized = normalizeOverlapItems(
      [
        {
          id: "framed",
          content: "Framed note",
          x: 100,
          y: 100,
          parentId: "frame-1",
          relativeTo: "parent_top_left",
        },
        {
          id: "unframed",
          content: "Unframed note",
          x: -290,
          y: -190,
          relativeTo: "canvas_center",
        },
      ],
      frames,
    );
    const pair = soleElement(detectOverlaps(normalized, 195));
    assert.equal(pair.a.id, "framed");
    assert.equal(pair.b.id, "unframed");
    assert.equal(pair.dx, 10);
    assert.equal(pair.dy, 10);
  });

  it("isolates notes whose parent frame transforms cannot be resolved", () => {
    const normalized = normalizeOverlapItems(
      [
        { id: "a1", content: "A1", x: 100, y: 100, parentId: "missing-a" },
        { id: "a2", content: "A2", x: 120, y: 100, parentId: "missing-a" },
        { id: "b1", content: "B1", x: 100, y: 100, parentId: "missing-b" },
      ],
      new Map(),
    );
    const pair = soleElement(detectOverlaps(normalized, 195));
    assert.equal(pair.a.id, "a1");
    assert.equal(pair.b.id, "a2");
  });
});

describe("miro_detect_overlaps tool", () => {
  it("normalizes framed sticky notes via board frames before reporting overlaps", async () => {
    const stickyNotes = [
      {
        id: "s1",
        data: { content: "Note in frame 1" },
        position: { x: 100, y: 100, relativeTo: "parent_top_left" },
        parent: { id: "f1" },
      },
      {
        id: "s2",
        data: { content: "Note in frame 2" },
        position: { x: 100, y: 100, relativeTo: "parent_top_left" },
        parent: { id: "f2" },
      },
      {
        id: "s3",
        data: { content: "Unframed colliding with s1" },
        position: { x: -300, y: -200, relativeTo: "canvas_center" },
      },
    ];
    const boardFrames = [
      { id: "f1", position: { x: 0, y: 0 }, geometry: { width: 800, height: 600 } },
      { id: "f2", position: { x: 2000, y: 0 }, geometry: { width: 800, height: 600 } },
    ];

    const api = {
      getBoard: async () => ({
        getAllItems: ({ type }: { type?: string }) => ({
          async *[Symbol.asyncIterator]() {
            const list = type === "frame" ? boardFrames : stickyNotes;
            for (const entry of list) {
              yield entry;
            }
          },
        }),
      }),
    } as unknown as MiroApi;

    const server = new McpServer({ name: "test", version: "0.0.0" });
    registerOverlapTools(server, api);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    try {
      const result = await client.callTool({
        name: "miro_detect_overlaps",
        arguments: { board_id: "b1" },
      });
      assert.ok(!result.isError);
      const [content] = result.content as Array<{ text: string }>;
      const body = JSON.parse(content?.text ?? "{}") as {
        total_items: number;
        overlap_count: number;
        overlaps: Array<{ a: { id: string }; b: { id: string }; dx: number; dy: number }>;
      };
      assert.equal(body.total_items, 3);
      assert.equal(body.overlap_count, 1);
      const pair = soleElement(body.overlaps);
      assert.equal(pair.a.id, "s1");
      assert.equal(pair.b.id, "s3");
      assert.equal(pair.dx, 0);
      assert.equal(pair.dy, 0);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
