import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";

import { connectTools, parseTextContent } from "../test-support/mcp-client.ts";
import { registerBoardTools } from "./boards.ts";

const connect = (api: MiroApi, lowLevel: MiroLowlevelApi) =>
  connectTools((server) => registerBoardTools(server, api, lowLevel));

describe("board tools", () => {
  it("create a board from the given fields and return its id", async () => {
    const sentPayloads: unknown[] = [];
    const lowLevel = {
      createBoard: async (payload: unknown) => {
        sentPayloads.push(payload);
        return { body: { id: "b1", name: "N", viewLink: "https://x/b1" } };
      },
    } as unknown as MiroLowlevelApi;
    const { client, close } = await connect({} as MiroApi, lowLevel);
    try {
      const result = await client.callTool({
        name: "miro_create_board",
        arguments: { name: "N", description: "D", sharing_access: "view" },
      });
      assert.ok(!result.isError);
      assert.equal(parseTextContent<{ id: string }>(result).id, "b1");
      assert.deepEqual(sentPayloads, [
        {
          name: "N",
          description: "D",
          policy: {
            sharingPolicy: { access: "view", inviteToAccountAndBoardLinkAccess: "viewer" },
          },
        },
      ]);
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
      const parsed = parseTextContent<{ sharingPolicy?: unknown }>(result);
      assert.deepEqual(parsed.sharingPolicy, { access: "view" });
    } finally {
      await close();
    }
  });
});
