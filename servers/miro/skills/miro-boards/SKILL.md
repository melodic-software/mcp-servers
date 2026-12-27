---
name: miro-boards
description: "Workflow and safety guidance for managing Miro boards, sticky notes, frames, connectors, and tags."
---

# Miro Boards Workflow and Safety

Use this guide when reading, creating, or reorganizing Miro boards with the
`miro-mcp` tools.

## Credential Readiness

- The server starts without `MIRO_API_TOKEN` so tools and `skill://` resources
  remain discoverable.
- If a tool call fails with a missing-token error, ask the user to supply
  `MIRO_API_TOKEN` in the server environment or through their secret-injecting
  wrapper command.
- To verify token access safely without mutating any board, call
  `miro_list_boards` with `limit: 1`.
- Never echo, log, or persist `MIRO_API_TOKEN`.

## Board and Layout Workflow

1. **Discover before creating or modifying**: Call `miro_list_boards` (with
   `query` when searching by name) to confirm whether a target board already
   exists before calling `miro_create_board`. List tools (`miro_list_boards`,
   `miro_list_board_items`, `miro_get_frame_items`) return `{ items, hasMore }`;
   check `hasMore` before assuming a result set is complete.
2. **Understand coordinate systems**:
   - Top-level frames and board items use board-center coordinates (`0, 0` is
     the board center).
   - Sticky notes created with `parent_id` use coordinates relative to the
     parent frame's top-left corner.
3. **Create sticky notes safely**:
   - Use `miro_create_sticky_notes` (1 to 20 notes per call) for both single
     and multi-note placement.
   - Creation runs sequentially without rollback. If a batch fails mid-way,
     call `miro_list_board_items` before retrying so existing notes are not
     duplicated.
4. **Check for overlaps after placing notes**:
   - Run `miro_detect_overlaps` after placing groups of notes (checking
     `hasMore` if the board exceeds `max_items`), then reposition collisions
     with `miro_update_sticky_note`.
   - Use the default `195` px threshold for square notes (~199 px wide), and
     raise the threshold on boards with many rectangular notes (~350 px wide).
5. **Tags and connectors**:
   - Create board-scoped tags once with `miro_create_tag`, then attach them
     with `miro_attach_tag` (idempotent on taggable items such as sticky notes
     and cards).
   - Connectors (`miro_create_connector`) require non-frame item IDs for both
     `start_item_id` and `end_item_id`.
   - To inspect connectors, call `miro_list_board_items` with
     `type: "connector"`.

## Destructive Operation Safety

- **Confirm IDs before deletion**: Always inspect the board or item with
  `miro_list_boards`, `miro_get_board`, or `miro_list_board_items` before
  calling `miro_delete_board` or `miro_delete_item`.
- **Board deletion is irreversible via MCP**: `miro_delete_board` removes the
  board and every item on it; confirm explicitly with the user before deleting
  a board.
- **Connector deletion requires `type: "connector"`**: When deleting a
  connector via `miro_delete_item`, pass `type: "connector"` so the server
  calls Miro's connector endpoint rather than the general item endpoint.
