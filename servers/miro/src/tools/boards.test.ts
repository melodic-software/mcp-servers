import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { createMiroClients, MISSING_TOKEN_MESSAGE } from "../miro-client.ts";
import { registerBoardTools } from "./boards.ts";

async function connect(api: MiroApi, lowLevel: MiroLowlevelApi) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerBoardTools(server, api, lowLevel);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

describe("board tools", () => {
  it("call the Miro API unchanged when a token is set", async () => {
    const lowLevel = {
      createBoard: async () => ({ body: { id: "b1", name: "N", viewLink: "https://x/b1" } }),
    } as unknown as MiroLowlevelApi;
    const { client, close } = await connect({} as MiroApi, lowLevel);
    try {
      const result = await client.callTool({ name: "miro_create_board", arguments: { name: "N" } });
      assert.ok(!result.isError);
      assert.ok(JSON.stringify(result.content).includes("b1"));
    } finally {
      await close();
    }
  });

  it("return the sharing policy Miro nests under policy after an update", async () => {
    const lowLevel = {
      updateBoard: async () => ({
        body: {
          id: "b1",
          name: "N",
          viewLink: "https://x/b1",
          policy: { sharingPolicy: { access: "view" } },
        },
      }),
    } as unknown as MiroLowlevelApi;
    const { client, close } = await connect({} as MiroApi, lowLevel);
    try {
      const result = await client.callTool({
        name: "miro_update_board",
        arguments: { board_id: "b1", sharing_access: "view" },
      });
      assert.ok(!result.isError);
      const [content] = result.content as Array<{ text: string }>;
      const parsed = JSON.parse(content?.text ?? "{}") as { sharingPolicy?: unknown };
      assert.deepEqual(parsed.sharingPolicy, { access: "view" });
    } finally {
      await close();
    }
  });

  it("return the setup guidance as a tool error when the token is unset", async () => {
    const { api, lowLevel } = createMiroClients("");
    const { client, close } = await connect(api, lowLevel);
    try {
      const result = await client.callTool({ name: "miro_create_board", arguments: { name: "N" } });
      assert.equal(result.isError, true);
      assert.ok(JSON.stringify(result.content).includes(MISSING_TOKEN_MESSAGE.slice(0, 40)));
    } finally {
      await close();
    }
  });
});
