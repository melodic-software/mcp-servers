import { errorResponse, jsonResponse } from "@melodic-software/mcp-skills/sdk";
import type { MiroApi } from "@mirohq/miro-api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { REQUIRES_USER_INTERACTION_META } from "./approval.ts";
import { hasCapability } from "./capability.ts";

// Tag colors: https://developers.miro.com/reference/create-tag
export const TAG_COLORS = [
  "red",
  "light_green",
  "cyan",
  "yellow",
  "magenta",
  "green",
  "blue",
  "gray",
  "violet",
  "dark_green",
  "dark_blue",
  "black",
] as const;

export function registerTagTools(server: McpServer, api: MiroApi): void {
  server.registerTool(
    "miro_create_tag",
    {
      description:
        "Create a tag on a Miro board for categorizing items. Use this before miro_attach_tag. Tags are board-scoped: create once, attach to many items. Returns the tag ID.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        title: z.string().describe("Tag title text"),
        color: z.enum(TAG_COLORS).default("blue").describe("Tag color"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, title, color }) => {
      const board = await api.getBoard(board_id);
      const tag = await board.createTag({ title, fillColor: color });
      return jsonResponse({ id: tag.id, title: tag.title, color });
    },
  );

  server.registerTool(
    "miro_attach_tag",
    {
      description:
        'Attach an existing tag to a board item. Use miro_create_tag first to create the tag, then attach it to sticky notes, cards, or other taggable items. Idempotent: attaching the same tag twice is safe. Returns { item_id, tag_id, status: "attached" }, or an error when the item type does not support tags.',
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        item_id: z.string().describe("The item ID to tag"),
        tag_id: z.string().describe("The tag ID to attach"),
      },
      annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, item_id, tag_id }) => {
      const board = await api.getBoard(board_id);
      const item = await board.getItem(item_id);
      if (!hasCapability(item, "attachTag")) {
        return errorResponse(
          `Item ${item_id} does not support tags. Only sticky notes, cards, and similar items can have tags attached.`,
        );
      }
      await item.attachTag(tag_id);
      return jsonResponse({ item_id, tag_id, status: "attached" });
    },
  );
}
