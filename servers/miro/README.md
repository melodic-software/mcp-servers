# `@melodic-software/miro-mcp`

Vendor-agnostic Model Context Protocol (MCP) server for managing Miro boards,
sticky notes, frames, connectors, and tags, with bundled SEP-2640 skills
(`skill://` resources + `io.modelcontextprotocol/skills` Beta capability).

## Requirements

- Node.js `>=24.0.0`
- A Miro REST API token from
  <https://miro.com/app/settings/user-profile/apps>
- For registration, a built checkout: the packages are not on npm. Run
  `npm install && npm run build`, and the commands below, from the repository
  root

## Authentication

Pass your Miro REST API token via the `MIRO_API_TOKEN` environment variable.

The server performs a **lazy credential check**: it starts and serves
`initialize`, `tools/list`, `resources/list`, and `skills/list` even when
`MIRO_API_TOKEN` is unset. Any Miro tool call made without a token returns an
error explaining how to configure `MIRO_API_TOKEN` without exiting the server
process.

### Injecting `MIRO_API_TOKEN` with a Secret Wrapper (Optional)

Instead of storing plaintext tokens in harness config files, wrap the server
command with any secret-injecting CLI using `mcp-register --wrapper <cmd...>`.
The wrapper is prepended as an argv list with no shell interpolation:

```bash
node packages/harness-registrar/dist/bin.js register \
  --harness claude-code \
  --scope user \
  --name miro \
  --requires-interactive-approval \
  --emits-user-interaction-meta \
  --wrapper "<secret-wrapper> --env MIRO_API_TOKEN=<secret-ref> --" \
  -- node "$PWD/servers/miro/dist/index.js"
```

Replace `<secret-wrapper>` and its flags with whichever secret manager CLI you
use (for example, 1Password CLI, Bitwarden CLI, Doppler, or a custom launcher).

## Multi-Harness Registration (`mcp-register`)

Use `@melodic-software/harness-registrar` (`mcp-register`) to register
`miro-mcp` across MCP harnesses. Add `--dry-run` to preview the exact command
or file output before applying.

Miro writes and deletions require per-call approval under
[ADR 0003](../../docs/adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md).
Claude Code enforces approval. The default `createMiroDescriptor()` launch
declares `emitsUserInteractionMeta: true`. For a custom `url`, `command`, or
`args`, set that option or pass `--emits-user-interaction-meta` only after
verifying that every protected tool emits the metadata. Registration on
`codex`, `antigravity`, and `json` fails closed unless you explicitly pass
`--unsafe-allow-unverified-write`.

### Claude Code

Delegates to native `claude mcp add`:

```bash
node packages/harness-registrar/dist/bin.js register \
  --harness claude-code \
  --scope user \
  --name miro \
  --requires-interactive-approval \
  --emits-user-interaction-meta \
  --env MIRO_API_TOKEN=your-token \
  -- node "$PWD/servers/miro/dist/index.js"
```

### Codex

Delegates to native `codex mcp add` (requires explicit ADR 0003 opt-in because
Codex is not verified to enforce per-call interactive write approval):

```bash
node packages/harness-registrar/dist/bin.js register \
  --harness codex \
  --name miro \
  --requires-interactive-approval \
  --unsafe-allow-unverified-write \
  --env MIRO_API_TOKEN=your-token \
  -- node "$PWD/servers/miro/dist/index.js"
```

### Antigravity

Defaults to `--mode plugin`, generating a toggleable local plugin folder
(`plugin.json` + `mcp_config.json`) so tools load only when enabled (requires
explicit ADR 0003 opt-in):

```bash
node packages/harness-registrar/dist/bin.js register \
  --harness antigravity \
  --mode plugin \
  --name miro \
  --requires-interactive-approval \
  --unsafe-allow-unverified-write \
  --env MIRO_API_TOKEN=your-token \
  -- node "$PWD/servers/miro/dist/index.js"
```

Pass `--mode global` instead if you explicitly want to merge into the global
Antigravity `mcp_config.json`.

### Generic `mcpServers` JSON

Emits standard `mcpServers` JSON to stdout for any MCP-compatible client
(requires explicit ADR 0003 opt-in):

```bash
node packages/harness-registrar/dist/bin.js register \
  --harness json \
  --name miro \
  --requires-interactive-approval \
  --unsafe-allow-unverified-write \
  --env MIRO_API_TOKEN=your-token \
  -- node "$PWD/servers/miro/dist/index.js"
```

## Tools

- **Boards**: `miro_create_board`, `miro_list_boards`, `miro_get_board`,
  `miro_update_board`, `miro_delete_board`
- **Sticky Notes & Items**: `miro_create_sticky_notes` (1–20 notes),
  `miro_update_sticky_note`, `miro_list_board_items`, `miro_delete_item`
- **Frames**: `miro_create_frame`, `miro_get_frame_items`
- **Tags**: `miro_create_tag`, `miro_attach_tag`
- **Connectors**: `miro_create_connector`
- **Layout**: `miro_detect_overlaps`

List and scan tools (`miro_list_boards`, `miro_list_board_items`,
`miro_get_frame_items`, `miro_detect_overlaps`) report `hasMore` when more
entries exist beyond the requested limit.

Read-only tools carry `readOnlyHint: true`; mutating tools carry
`_meta["anthropic/requiresUserInteraction"]: true`; destructive tools
(`miro_delete_board`, `miro_delete_item`) also carry `destructiveHint: true`.

## Bundled SEP-2640 Skills

`miro-mcp` bundles `skills/miro-boards/SKILL.md` and exposes it through
`@melodic-software/mcp-skills/sdk`:

- Standard MCP `resources/list` and `resources/read` at
  `skill://miro-boards/SKILL.md`
- SEP-2640 Beta capability `io.modelcontextprotocol/skills` with `skills/list`
  and `skills/get`

## Programmatic Usage

```ts
import { createMiroDescriptor, createMiroServer } from "@melodic-software/miro-mcp";

const server = createMiroServer({ token: process.env.MIRO_API_TOKEN });
const descriptor = createMiroDescriptor();
```

## Development

From the repository root:

```bash
npm install
npm run build && npm run typecheck && npm run lint && npm test
npm run check:agnostic
```
