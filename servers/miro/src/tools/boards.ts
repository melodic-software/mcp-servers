import { jsonResponse } from "@melodic-software/mcp-skills/sdk";
import type { MiroApi, MiroLowlevelApi } from "@mirohq/miro-api";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { REQUIRES_USER_INTERACTION_META } from "./approval.ts";
import { collectUpTo } from "./pagination.ts";

const SHARING_ACCESS = ["private", "view", "comment", "edit"] as const;
type SharingAccess = (typeof SHARING_ACCESS)[number];

const sharingAccessEnum = z
  .enum(SHARING_ACCESS)
  .optional()
  .describe("Board link access level. 'view' makes the board public (anyone with link can view)");

// Sharing policy values: https://developers.miro.com/reference/update-board-1
const INVITE_LEVEL_MAP: Record<SharingAccess, string> = {
  private: "no_access",
  view: "viewer",
  comment: "commenter",
  edit: "editor",
};

function sharingPolicyField(access: SharingAccess | undefined) {
  return access
    ? {
        policy: {
          sharingPolicy: {
            access,
            inviteToAccountAndBoardLinkAccess: INVITE_LEVEL_MAP[access],
          },
        },
      }
    : {};
}

export function registerBoardTools(
  server: McpServer,
  api: MiroApi,
  lowLevel: MiroLowlevelApi,
): void {
  server.registerTool(
    "miro_create_board",
    {
      description:
        "Create a new, empty Miro board. Use this to start a new visual collaboration space; to work on a board that already exists, find it with miro_list_boards instead. Returns the new board's id, name and viewLink (the URL to open it). sharing_access sets the board link's access level at creation; omit it to keep Miro's default.",
      inputSchema: {
        name: z.string().describe("Board name"),
        description: z.string().optional().describe("Board description"),
        sharing_access: sharingAccessEnum,
      },
      annotations: { destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ name, description, sharing_access }) => {
      const { body: board } = await lowLevel.createBoard({
        name,
        description: description ?? "",
        ...sharingPolicyField(sharing_access),
      });
      return jsonResponse({
        id: board.id,
        name: board.name,
        viewLink: board.viewLink,
      });
    },
  );

  server.registerTool(
    "miro_list_boards",
    {
      description:
        "List Miro boards the token can access. Use this to find a board's ID or check that a board exists before reading or changing it. Returns { items, hasMore }, where items are { id, name, viewLink } and hasMore is true when additional matching boards exist past limit (default 10, max 50).",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional search text to filter boards by name; omit to list all"),
        limit: z
          .number()
          .min(1)
          .max(50)
          .default(10)
          .describe("Max boards to return (default 10, max 50)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ query, limit }) => {
      const page = await collectUpTo(api.getAllBoards({ query }), limit, (board) => ({
        id: board.id ?? "",
        name: board.name ?? "",
        viewLink: board.viewLink ?? "",
      }));
      return jsonResponse(page);
    },
  );

  server.registerTool(
    "miro_get_board",
    {
      description:
        "Get one Miro board's metadata by ID. Use this to check a board's name, description or when it was last modified. Returns { id, name, description, viewLink, createdAt, modifiedAt }. It does not return sharing settings, owner or members, or the board's items; list items with miro_list_board_items.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ board_id }) => {
      const board = await api.getBoard(board_id);
      return jsonResponse({
        id: board.id,
        name: board.name,
        description: board.description,
        viewLink: board.viewLink,
        createdAt: board.createdAt,
        modifiedAt: board.modifiedAt,
      });
    },
  );

  server.registerTool(
    "miro_update_board",
    {
      description:
        "Update a Miro board's name, description or link sharing access. Use this to rename a board, change its description or change who can open it by link. Only the fields you pass change; omitted fields keep their current values. Returns the board's { id, name, viewLink, sharingPolicy } after the update.",
      inputSchema: {
        board_id: z.string().describe("The board ID"),
        name: z.string().optional().describe("New board name"),
        description: z.string().optional().describe("New board description"),
        sharing_access: sharingAccessEnum,
      },
      annotations: { idempotentHint: true, destructiveHint: false, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id, name, description, sharing_access }) => {
      const { body: board } = await lowLevel.updateBoard(board_id, {
        ...(name === undefined ? {} : { name }),
        ...(description === undefined ? {} : { description }),
        ...sharingPolicyField(sharing_access),
      });
      return jsonResponse({
        id: board.id,
        name: board.name,
        viewLink: board.viewLink,
        sharingPolicy: board.policy?.sharingPolicy,
      });
    },
  );

  server.registerTool(
    "miro_delete_board",
    {
      description:
        'Delete a Miro board and everything on it. Confirm the board ID with miro_list_boards or miro_get_board first; this cannot be undone through these tools. On paid plans, boards go to Trash (restorable via UI within 90 days). Returns { id, status: "deleted" }. To remove one item instead, use miro_delete_item.',
      inputSchema: {
        board_id: z.string().describe("The board ID to delete"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
      _meta: REQUIRES_USER_INTERACTION_META,
    },
    async ({ board_id }) => {
      await lowLevel.deleteBoard(board_id);
      return jsonResponse({ id: board_id, status: "deleted" });
    },
  );
}
