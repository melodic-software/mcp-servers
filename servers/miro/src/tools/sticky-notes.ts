import { jsonResponse } from "@melodic-software/mcp-skills/sdk";
import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { REQUIRES_USER_INTERACTION_META } from "./approval.ts";
import { collectUpTo, MAX_PAGE_SIZE, type PaginatedItems } from "./pagination.ts";

const STICKY_NOTE_COLORS = [
  "gray",
  "light_yellow",
  "yellow",
  "orange",
  "light_green",
  "green",
  "dark_green",
  "cyan",
  "light_pink",
  "pink",
  "violet",
  "red",
  "light_blue",
  "blue",
  "dark_blue",
  "black",
] as const;

const STICKY_NOTE_SHAPES = ["square", "rectangle"] as const;

const POSITION_X_DESCRIPTION =
  "X coordinate of the note's center. Board-center-relative (0 = board center) by default; relative to the parent frame's top-left corner when the note is in a frame (parent_id)";
const POSITION_Y_DESCRIPTION =
  "Y coordinate of the note's center. Board-center-relative (0 = board center) by default; relative to the parent frame's top-left corner when the note is in a frame (parent_id)";

export const stickyNoteSchema = z.object({
  content: z.string().describe("Text content"),
  color: z.enum(STICKY_NOTE_COLORS).default("light_yellow").describe("Fill color name"),
  shape: z
    .enum(STICKY_NOTE_SHAPES)
    .default("square")
    .describe("Sticky note shape (square or rectangle)"),
  x: z.number().describe(POSITION_X_DESCRIPTION),
  y: z.number().describe(POSITION_Y_DESCRIPTION),
});

const BOARD_ITEM_TYPES = [
  "sticky_note",
  "shape",
  "frame",
  "text",
  "card",
  "connector",
  "image",
  "document",
  "app_card",
] as const;

interface StickyNotePayloadInput {
  content: string;
  shape: (typeof STICKY_NOTE_SHAPES)[number];
  color: (typeof STICKY_NOTE_COLORS)[number];
  x: number;
  y: number;
  parentId?: string | undefined;
}

function buildStickyNotePayload(input: StickyNotePayloadInput) {
  return {
    data: { content: input.content, shape: input.shape },
    style: {
      fillColor: input.color,
      textAlign: "center" as const,
      textAlignVertical: "middle" as const,
    },
    position: { x: input.x, y: input.y },
    ...(input.parentId ? { parent: { id: input.parentId } } : {}),
  };
}

type MiroBoard = Awaited<ReturnType<MiroApi["getBoard"]>>;
type BoardItemType = (typeof BOARD_ITEM_TYPES)[number];

async function collectConnectors(
  board: MiroBoard,
  limit: number,
): Promise<PaginatedItems<Record<string, unknown>>> {
  return await collectUpTo(board.getAllConnectors(), limit, (connector) => ({
    id: connector.id,
    type: connector.type ?? "connector",
    ...(connector.startItem?.id ? { startItemId: connector.startItem.id } : {}),
    ...(connector.endItem?.id ? { endItemId: connector.endItem.id } : {}),
  }));
}

async function collectBoardItems(
  board: MiroBoard,
  type: BoardItemType | undefined,
  limit: number,
): Promise<PaginatedItems<Record<string, unknown>>> {
  return await collectUpTo(board.getAllItems({ type, limit: MAX_PAGE_SIZE }), limit, (item) => ({
    id: item.id,
    type: item.type,
    ...(item.data && typeof item.data === "object" ? { data: item.data } : {}),
    ...(item.position ? { position: item.position } : {}),
  }));
}

export function registerStickyNoteTools(
  server: McpServer,
  api: MiroApi,
  lowLevel: MiroLowlevelApi,
): void {
  server.registerTool(
    "miro_create_sticky_notes",
    {
      description:
        "Create 1 to 20 sticky notes on a Miro board, optionally inside a parent frame (parent_id). Notes are created sequentially with no rollback: if a later note fails, earlier notes remain on the board and the call returns an error without listing their IDs, so check with miro_list_board_items before retrying. Returns { count, items } with each created note's id, content, color, and position. Run miro_detect_overlaps after placing multiple notes to find collisions.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        sticky_notes: z
          .array(stickyNoteSchema)
          .min(1)
          .max(20)
          .describe("Sticky notes to create (1 to 20 per call)"),
        parent_id: z
          .string()
          .optional()
          .describe(
            "Parent frame ID to place all stickies inside. When set, each note's x/y is interpreted relative to the frame's top-left corner, not the board center",
          ),
      },
      annotations: { destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, sticky_notes, parent_id }) => {
      const board = await api.getBoard(board_id);
      const created: Array<{
        id: string;
        content: string;
        color: string;
        position: { x: number; y: number };
      }> = [];

      for (const note of sticky_notes) {
        const sticky = await board.createStickyNoteItem(
          buildStickyNotePayload({ ...note, parentId: parent_id }),
        );
        created.push({
          id: sticky.id ?? "",
          content: note.content,
          color: note.color,
          position: { x: note.x, y: note.y },
        });
      }

      return jsonResponse({
        count: created.length,
        items: created,
      });
    },
  );

  server.registerTool(
    "miro_update_sticky_note",
    {
      description:
        "Update an existing sticky note's content, color or position. Use this to change a note in place instead of deleting and recreating it. Only the fields you pass change; omitted fields keep their current values. Shape cannot be changed here: delete the note and create it again with the new shape. Returns { id, status: \"updated\" }, not the note's new state; read it back with miro_list_board_items.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        item_id: z.string().describe("The sticky note item ID"),
        content: z.string().optional().describe("New text content"),
        color: z.enum(STICKY_NOTE_COLORS).optional().describe("New fill color"),
        x: z.number().optional().describe(POSITION_X_DESCRIPTION),
        y: z.number().optional().describe(POSITION_Y_DESCRIPTION),
      },
      annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, item_id, content, color, x, y }) => {
      const updatePayload: Record<string, unknown> = {
        ...(content === undefined ? {} : { data: { content } }),
        ...(color === undefined ? {} : { style: { fillColor: color } }),
        ...(x !== undefined || y !== undefined
          ? {
              position: {
                ...(x === undefined ? {} : { x }),
                ...(y === undefined ? {} : { y }),
              },
            }
          : {}),
      };
      await lowLevel.updateStickyNoteItem(board_id, item_id, updatePayload);
      return jsonResponse({ id: item_id, status: "updated" });
    },
  );

  server.registerTool(
    "miro_list_board_items",
    {
      description:
        "List items on a Miro board. Use this to see what is on a board, and to get item IDs, before changing or deleting items. Returns { items, hasMore }, where items are { id, type, data, position } (with data and position only when Miro sends them) and hasMore is true when additional matching items exist past limit (default 20, max 1000). Connectors are listed only when type is 'connector'; each then carries startItemId and endItemId, the IDs of the items it joins.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        type: z
          .enum(BOARD_ITEM_TYPES)
          .optional()
          .describe(
            "Optional item type to list. Omit to list every type except connectors; pass 'connector' to list connectors",
          ),
        limit: z
          .number()
          .min(1)
          .max(1000)
          .default(20)
          .describe("Max items to return (default 20, max 1000)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ board_id, type, limit }) => {
      const board = await api.getBoard(board_id);
      const page =
        type === "connector"
          ? await collectConnectors(board, limit)
          : await collectBoardItems(board, type, limit);
      return jsonResponse(page);
    },
  );

  server.registerTool(
    "miro_delete_item",
    {
      description:
        "Delete one item from a Miro board. Confirm the item ID with miro_list_board_items first. Pass type 'connector' to delete a connector; any other type, or none, deletes through the item endpoint, which does not reach connectors. Returns { id, status: \"deleted\" }. To delete a whole board, use miro_delete_board.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        item_id: z.string().describe("The item ID to delete"),
        type: z
          .enum(BOARD_ITEM_TYPES)
          .optional()
          .describe(
            "Item type, as returned by miro_list_board_items. 'connector' routes to Miro's separate connector-delete endpoint; every other type (sticky_note, shape, frame, ...) uses the item-delete endpoint",
          ),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, item_id, type }) => {
      if (type === "connector") {
        await lowLevel.deleteConnector(board_id, item_id);
      } else {
        await lowLevel.deleteItem(board_id, item_id);
      }
      return jsonResponse({ id: item_id, status: "deleted" });
    },
  );
}
