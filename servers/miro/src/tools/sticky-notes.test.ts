import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";

import { elementAt } from "../test-support/assertions.ts";
import { connectTools, parseTextContent } from "../test-support/mcp-client.ts";
import { registerStickyNoteTools, stickyNoteSchema } from "./sticky-notes.ts";

describe("stickyNoteSchema", () => {
  it("should accept square shape explicitly", () => {
    const result = stickyNoteSchema.parse({
      content: "Test",
      x: 0,
      y: 0,
      shape: "square",
    });
    assert.equal(result.shape, "square");
  });

  it("should accept rectangle shape", () => {
    const result = stickyNoteSchema.parse({
      content: "External System",
      x: 100,
      y: -600,
      shape: "rectangle",
    });
    assert.equal(result.shape, "rectangle");
  });

  it("should default to square when shape omitted", () => {
    const result = stickyNoteSchema.parse({
      content: "Domain Event",
      x: 0,
      y: 0,
    });
    assert.equal(result.shape, "square");
  });

  it("should reject invalid shape values", () => {
    assert.throws(() =>
      stickyNoteSchema.parse({
        content: "Test",
        x: 0,
        y: 0,
        shape: "circle",
      }),
    );
  });

  it("should default color to light_yellow", () => {
    const result = stickyNoteSchema.parse({
      content: "Test",
      x: 0,
      y: 0,
    });
    assert.equal(result.color, "light_yellow");
  });

  it("should accept valid color names", () => {
    const result = stickyNoteSchema.parse({
      content: "Hot Spot",
      x: 0,
      y: 0,
      color: "red",
    });
    assert.equal(result.color, "red");
  });

  it("should reject invalid color names", () => {
    assert.throws(() =>
      stickyNoteSchema.parse({
        content: "Test",
        x: 0,
        y: 0,
        color: "neon_purple",
      }),
    );
  });

  it("should require content, x, and y", () => {
    assert.throws(() => stickyNoteSchema.parse({}));
    assert.throws(() => stickyNoteSchema.parse({ content: "Test" }));
    assert.throws(() => stickyNoteSchema.parse({ content: "Test", x: 0 }));
  });

  it("should handle rectangular styled sticky note", () => {
    const rectangular = stickyNoteSchema.parse({
      content: "Payment Gateway",
      color: "light_pink",
      shape: "rectangle",
      x: -200,
      y: -800,
    });
    assert.equal(rectangular.shape, "rectangle");
    assert.equal(rectangular.color, "light_pink");
  });

  it("should handle batch of mixed shapes", () => {
    const notes = [
      { color: "orange", content: "Note A", shape: "square", x: 0, y: 0 },
      { color: "light_green", content: "Note B", shape: "rectangle", x: 0, y: -400 },
      { color: "blue", content: "Note C", x: 400, y: 0 },
    ];

    const parsed = notes.map((n) => stickyNoteSchema.parse(n));
    assert.equal(elementAt(parsed, 0).shape, "square");
    assert.equal(elementAt(parsed, 1).shape, "rectangle");
    assert.equal(elementAt(parsed, 2).shape, "square");
  });
});

describe("miro_create_sticky_notes tool", () => {
  it("creates single and multi-note batches and forwards parent_id", async () => {
    const sentPayloads: unknown[] = [];
    let nextId = 1;
    const api = {
      getBoard: async () => ({
        createStickyNoteItem: async (payload: unknown) => {
          sentPayloads.push(payload);
          const id = `s-${nextId}`;
          nextId += 1;
          return { id, type: "sticky_note" };
        },
      }),
    } as unknown as MiroApi;

    const { client, close } = await connectTools((server) =>
      registerStickyNoteTools(server, api, {} as MiroLowlevelApi),
    );
    try {
      const single = await client.callTool({
        name: "miro_create_sticky_notes",
        arguments: {
          board_id: "b1",
          sticky_notes: [{ content: "Solo", x: 10, y: 20 }],
        },
      });
      assert.ok(!single.isError);
      const singleBody = parseTextContent<{
        count: number;
        items: Array<{
          id: string;
          content: string;
          color: string;
          position: { x: number; y: number };
        }>;
      }>(single);
      assert.deepEqual(singleBody, {
        count: 1,
        items: [{ id: "s-1", content: "Solo", color: "light_yellow", position: { x: 10, y: 20 } }],
      });

      const batch = await client.callTool({
        name: "miro_create_sticky_notes",
        arguments: {
          board_id: "b1",
          parent_id: "frame-9",
          sticky_notes: [
            { content: "First", color: "orange", shape: "rectangle", x: 50, y: 60 },
            { content: "Second", color: "cyan", x: 300, y: 60 },
          ],
        },
      });
      assert.ok(!batch.isError);
      const batchBody = parseTextContent<{ count: number; items: Array<{ id: string }> }>(batch);
      assert.equal(batchBody.count, 2);
      assert.deepEqual(
        batchBody.items.map((item) => item.id),
        ["s-2", "s-3"],
      );
      assert.equal(sentPayloads.length, 3);
      assert.deepEqual((sentPayloads[1] as { parent?: { id: string } }).parent, { id: "frame-9" });
    } finally {
      await close();
    }
  });
});
