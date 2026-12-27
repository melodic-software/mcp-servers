import { errorResponse, jsonResponse } from "@melodic-software/mcp-skills/sdk";
import type { MiroApi } from "@mirohq/miro-api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { REQUIRES_USER_INTERACTION_META } from "./approval.ts";
import { hasCapability } from "./capability.ts";
import { collectUpTo, MAX_PAGE_SIZE } from "./pagination.ts";

export function registerFrameTools(server: McpServer, api: MiroApi): void {
  server.registerTool(
    "miro_create_frame",
    {
      description:
        "Create a frame on a Miro board. Use this to define a layout zone that groups child items such as sticky notes. Returns the frame's { id, type } plus the title, position and geometry as sent; pass that id as parent_id when creating sticky notes inside it, whose x/y are then relative to the frame's top-left corner.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        title: z.string().describe("Frame title"),
        x: z
          .number()
          .default(0)
          .describe("X coordinate of the frame's center. Board-center-relative (0 = board center)"),
        y: z
          .number()
          .default(0)
          .describe("Y coordinate of the frame's center. Board-center-relative (0 = board center)"),
        width: z.number().default(800).describe("Frame width in pixels"),
        height: z.number().default(600).describe("Frame height in pixels"),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, title, x, y, width, height }) => {
      const board = await api.getBoard(board_id);
      const frame = await board.createFrameItem({
        data: { title, format: "custom" },
        position: { x, y },
        geometry: { width, height },
      });
      return jsonResponse({
        id: frame.id,
        type: frame.type,
        title,
        position: { x, y },
        geometry: { width, height },
      });
    },
  );

  server.registerTool(
    "miro_get_frame_items",
    {
      description:
        "List the items inside one frame. Use this to see what a frame groups, for example to check a zone before adding notes to it. Returns { items, hasMore }, where items are { id, type, position } with positions relative to the frame's top-left corner (item content is omitted; use miro_list_board_items for that) and hasMore is true when additional items exist past limit (default 50, max 1000). Returns an error if frame_id is not a frame.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        frame_id: z.string().describe("The frame item ID"),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(50)
          .describe("Max items to return (default 50, max 1000)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ board_id, frame_id, limit }) => {
      const board = await api.getBoard(board_id);
      const frame = await board.getItem(frame_id);
      if (!hasCapability(frame, "getAllItems")) {
        return errorResponse(`Item ${frame_id} is not a frame. Only frames contain child items.`);
      }
      const page = await collectUpTo(
        frame.getAllItems({ limit: MAX_PAGE_SIZE }),
        limit,
        (item) => ({
          id: item.id,
          type: item.type,
          ...(item.position ? { position: item.position } : {}),
        }),
      );
      return jsonResponse(page);
    },
  );
}
