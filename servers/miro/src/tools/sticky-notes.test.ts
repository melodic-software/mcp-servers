import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";

import { connectTools, parseTextContent } from "../test-support/mcp-client.ts";
import { registerStickyNoteTools } from "./sticky-notes.ts";

describe("miro_create_sticky_notes tool", () => {
  it("creates single and multi-note batches and forwards parent_id", async () => {
    const sentPayloads: Array<{ data: { shape: string }; parent?: { id: string } }> = [];
    let nextId = 1;
    const api = {
      getBoard: async () => ({
        createStickyNoteItem: async (payload: (typeof sentPayloads)[number]) => {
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
      assert.equal(sentPayloads[0]?.data.shape, "square");
      assert.equal(sentPayloads[1]?.data.shape, "rectangle");
      assert.deepEqual(sentPayloads[1]?.parent, { id: "frame-9" });
    } finally {
      await close();
    }
  });

  it("rejects an invalid shape and an invalid color", async () => {
    const { client, close } = await connectTools((server) =>
      registerStickyNoteTools(server, {} as MiroApi, {} as MiroLowlevelApi),
    );
    try {
      for (const invalid of [{ shape: "circle" }, { color: "neon_purple" }]) {
        const result = await client.callTool({
          name: "miro_create_sticky_notes",
          arguments: { board_id: "b1", sticky_notes: [{ content: "N", x: 0, y: 0, ...invalid }] },
        });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), new RegExp(Object.keys(invalid).join("")));
      }
    } finally {
      await close();
    }
  });
});
