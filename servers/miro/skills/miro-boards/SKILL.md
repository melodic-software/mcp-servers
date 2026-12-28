---
name: miro-boards
description: "Workflow and safety guidance for managing Miro boards, sticky notes, frames, connectors, and tags."
---

# Miro boards

## Check access and identify the board

- Never echo, log, or persist `MIRO_API_TOKEN`. If missing, ask the user to
  supply it through the server environment or a secret-injecting wrapper.
- Verify access without changing a board. Request the smallest page with
  `miro_list_boards`. Search by name before creating or modifying a board.
  Confirm the target and avoid duplicates before calling `miro_create_board`.
- Use `miro_get_frame_items` to inspect a frame. Check `hasMore` before
  treating any listing as complete.

## Place and connect items

- Position top-level items and frames relative to the board center. Position
  notes inside a frame relative to its top-left corner.
- Use `miro_create_sticky_notes` for one or many notes. A failed batch can
  leave earlier notes in place. Check `miro_list_board_items` before retrying
  and create only the missing notes.
- Run `miro_detect_overlaps` after placing a group. Check `hasMore` for partial
  coverage. Keep the threshold for square notes and raise it for rectangular
  notes. Move overlapping notes with `miro_update_sticky_note`.
- Create each board tag once with `miro_create_tag`. Reuse it with
  `miro_attach_tag` on taggable items. Reattaching the same tag is safe.
- Connect only non-frame items with `miro_create_connector`. Pass
  `type: "connector"` to both `miro_list_board_items` and `miro_delete_item`
  when inspecting or deleting connectors.

## Confirm before deleting

- Before `miro_delete_item`, verify the item ID with `miro_list_board_items`.
- Before `miro_delete_board`, verify the board ID with `miro_list_boards` or
  `miro_get_board` and get explicit user confirmation. Deleting a board removes
  every item on it and cannot be undone via MCP.
