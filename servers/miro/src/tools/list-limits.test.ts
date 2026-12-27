import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerBoardTools } from "./boards.ts";
import { registerFrameTools } from "./frames.ts";
import { registerStickyNoteTools } from "./sticky-notes.ts";

function createCountingApi() {
  const state = { pulled: 0, closed: 0 };
  async function* items() {
    try {
      for (let index = 1; index <= 5; index += 1) {
        state.pulled += 1;
        yield { id: `i${index}`, type: "text", name: "n", viewLink: "v" };
      }
    } finally {
      state.closed += 1;
    }
  }
  const board = {
    getAllItems: items,
    getAllConnectors: items,
    getItem: async () => ({ getAllItems: items }),
  };
  const api = { getAllBoards: items, getBoard: async () => board } as unknown as MiroApi;
  return { api, state };
}

async function callListTool(name: string, args: Record<string, unknown>) {
  const { api, state } = createCountingApi();
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerBoardTools(server, api, {} as MiroLowlevelApi);
  registerFrameTools(server, api);
  registerStickyNoteTools(server, api, {} as MiroLowlevelApi);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as Array<{ text: string }>;
    return {
      page: JSON.parse(content?.text ?? "null") as { items: unknown[]; hasMore: boolean },
      state,
    };
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

describe("list tool limits", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, unknown>, Record<string, string>]> = [
    ["miro_list_boards", {}, { name: "n", viewLink: "v" }],
    ["miro_list_board_items", { board_id: "b" }, { type: "text" }],
    ["miro_list_board_items", { board_id: "b", type: "connector" }, { type: "text" }],
    ["miro_get_frame_items", { board_id: "b", frame_id: "f" }, { type: "text" }],
  ];
  for (const [name, args, fields] of cases) {
    it(`${name} ${JSON.stringify(args)} fetches limit+1 and reports { items, hasMore } accurately`, async () => {
      const capped = await callListTool(name, { ...args, limit: 2 });
      assert.deepEqual(capped.page, {
        items: [
          { id: "i1", ...fields },
          { id: "i2", ...fields },
        ],
        hasMore: true,
      });
      assert.deepEqual(capped.state, { pulled: 3, closed: 1 });

      const exact = await callListTool(name, { ...args, limit: 5 });
      assert.deepEqual(exact.page, {
        items: ["i1", "i2", "i3", "i4", "i5"].map((id) => ({ id, ...fields })),
        hasMore: false,
      });
      assert.deepEqual(exact.state, { pulled: 5, closed: 1 });

      const all = await callListTool(name, { ...args, limit: 50 });
      assert.deepEqual(all.page, {
        items: ["i1", "i2", "i3", "i4", "i5"].map((id) => ({ id, ...fields })),
        hasMore: false,
      });
    });
  }
});
