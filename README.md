# mcp-servers

> [!IMPORTANT]
> This repository has moved to [melodic-software/tools](https://github.com/melodic-software/tools) and is archived. The servers are now in [`servers/`](https://github.com/melodic-software/tools/tree/main/servers) and the shared packages in [`packages/`](https://github.com/melodic-software/tools/tree/main/packages). Development and issues continue there. The code here is no longer updated; it stays online for its history.

Vendor-agnostic first-party Model Context Protocol (MCP) servers, a shared SEP-2640 skills loader, and multi-harness registration adapters.

Repository terms are defined in the [glossary](GLOSSARY.md).

## Servers

### `@melodic-software/sql-server-mcp` (`servers/sql-server`)

Security-hardened read/write/script MCP server for SQL Server and Azure SQL Database ([README](servers/sql-server/README.md)):

- Built-in JSON-RPC stdio server supporting MCP `2026-07-28` and `2025-11-25` (without `@modelcontextprotocol/sdk`), exposing ten fixed tools over a read-only database principal by default with an opt-in write and script tier.
- Bundles four SEP-2640 usage skills (`choose-environment`, `query-safely`, `write-rows`, and `run-scripts`) loaded via `@melodic-software/mcp-skills`.
- Multi-harness setup (`servers/sql-server/skills/setup/scripts/register.mjs`) backed by `@melodic-software/harness-registrar`, enforcing [ADR 0003](docs/adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md) cross-harness write safety.

### `@melodic-software/miro-mcp` (`servers/miro`)

Local Miro REST API MCP server ([README](servers/miro/README.md)):

- Exposes 16 tools for boards, sticky notes, items, frames, connectors, tags, bulk sticky-note creation, overlap detection, and deletion built on `@mirohq/miro-api` and `@modelcontextprotocol/sdk`.
- Bundles the `miro-boards` SEP-2640 skill via `@melodic-software/mcp-skills/sdk` (`skill://miro-boards/SKILL.md` + `io.modelcontextprotocol/skills`).
- Enforces a pure `MIRO_API_TOKEN` environment-variable boundary with lazy credential checks so discovery works even before credentials are configured.

### `@melodic-software/host-inspect-mcp` (`servers/host-inspect`)

Pull-on-demand, read-only local, SSH, and WSL-interop host inspection MCP server ([README](servers/host-inspect/README.md)):

- Exposes 5 read-only tools (`host_inspect_list_targets`, `host_inspect_get_health`, `host_inspect_get_active_processes`, `host_inspect_get_git_workspaces`, `host_inspect_get_hygiene`) over an explicit target allowlist with zero idle overhead on remote machines.
- Bundles the `host-inspect` SEP-2640 skill via `@melodic-software/mcp-skills/sdk` (`skill://host-inspect/SKILL.md` + `io.modelcontextprotocol/skills`).
- Enforces fixed read-only probes (no arbitrary shell execution), strict SSH option-injection rejection, redacted process and scheduled-task output (no `argv` or environment variables), and read-only Git workspace and hygiene scans with zero network fetches.

### `@melodic-software/cloud-delegate-mcp` (`servers/cloud-delegate`)

Harness- and vendor-agnostic cloud workflow delegation CLI (`cloud-delegate`) and MCP server (`cloud-delegate-mcp`) ([README](servers/cloud-delegate/README.md)):

- Single-source core enforcing explicit repository/workflow allowlists, loopback-only optional console integration, native GitHub Sub-Issue linking, unified Issue/PR/Run artifact reads, and waiting that prefers live events (`gh event listen`).
- Read-only by default (7 inspection/event/artifact tools); mutating dispatch, issue delegation, and run cancellation tools require explicit `--allow-dispatch` / `CLOUD_DELEGATE_DISPATCH_ENABLED=true` opt-in, run deletion requires `--allow-delete` / `CLOUD_DELEGATE_DELETE_ENABLED=true`, and both declare ADR 0003 `requiresInteractiveApproval: true`.
- Two config-enabled tools start a run in one fixed mode, read-only or draft pull request. They need no per-call approval, and one shared policy refuses them for MCP and the CLI alike.
- Bundles the `cloud-delegation` SEP-2640 skill via `@melodic-software/mcp-skills/sdk` (`skill://cloud-delegation/SKILL.md` + `io.modelcontextprotocol/skills`).

## Packages

### `@melodic-software/mcp-skills` (`packages/mcp-skills`)

Zero-dependency loader for instruction-only skills implementing the SEP-2640 (`io.modelcontextprotocol/skills` Beta) contract and `skill://` resource fallback:

- Deterministic YAML 1.2 frontmatter subset parser (`parseFrontmatter`).
- Single-pass, deep-frozen `loadSkillCatalog(root, options)` enforcing strict path segments, regular `.md` files only (no symlinks), UTF-8 without BOM, no lone CR, 512-file / 16 MiB limits, SHA-256 content digests, and canonical `skill://<name>/<path>` URIs.
- Optional `@modelcontextprotocol/sdk` adapter (`@melodic-software/mcp-skills/sdk`) exposing `registerSkillCatalog(server, catalog)` for `resources/list`, `resources/read`, `skills/list`, `skills/get`, and the `io.modelcontextprotocol/skills` capability.

### `@melodic-software/harness-registrar` (`packages/harness-registrar`)

Multi-harness MCP server registrar library and `mcp-register` CLI with injectable ports (`ExecPort`, `FsPort`, `EnvPort`) and generic `--wrapper` command composition:

- **`claude-code`**: Wraps native `claude mcp add` and `claude mcp remove` (`--scope user|project|local`).
- **`codex`**: Wraps native `codex mcp add` and `codex mcp remove` (including OAuth `codex mcp login` guidance for HTTP servers).
- **`antigravity`**:
  - `--mode plugin` (default): Generates a toggleable local plugin folder (`plugin.json` + `mcp_config.json`) so users can toggle servers on/off with zero idle prompt bloat.
  - `--mode global`: Atomically merges into `~/.gemini/config/mcp_config.json` with an explicit warning about eager system-prompt tool injection.
- **`json`**: Emits standard `mcpServers` JSON to stdout.
- **[Cross-harness write safety](docs/adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md)** applies when `requiresInteractiveApproval` is true or undeclared.
  - The harness must enforce per-call approval. Only `claude-code` is verified. Other built-in harnesses return `UNVERIFIED_WRITE_HARNESS`.
  - The server must declare `emitsUserInteractionMeta: true` or registration fails with `UNVERIFIED_WRITE_SERVER`. Use `--emits-user-interaction-meta` only after verifying that every protected tool emits the metadata.
  - With `--descriptor`, adding `--env`, `--header`, or a non-empty `--wrapper` resets inherited read-only and metadata claims. Stricter declarations still apply. If a secret launcher such as `--wrapper "op run --"` keeps a server read-only, confirm it with `--read-only`. For `--env` or `--header` overrides, regenerate the read-only descriptor with the updated transport instead.
  - Use `--unsafe-allow-unverified-write` only to accept the risk of bypassing these checks.

## Transport & Packaging Doctrine

This repository follows three rules grounded in MCP and host-harness mechanics:

1. **CLI-first for stateless commands.** When a vendor or system CLI already solves a stateless task cleanly, invoke the CLI directly instead of wrapping it in a redundant MCP server.
2. **Direct native registration for vendor-hosted Streamable HTTP endpoints.** Register vendor-hosted remote MCP servers directly through each harness's native seam (`mcp-register register --url <url>`, `claude mcp add --transport http`, or `codex mcp add --url`) with zero local wrapper plugins or proxy shims.
3. **First-party custom MCP servers only for real boundaries or missing capabilities.** Build and maintain a server under `servers/*` only when adding an enforced security boundary (such as SQL Server read-only principal isolation, row bounds, and interactive approval) or missing domain workflows (such as Miro board layout and overlap detection), shipping SEP-2640 skills alongside its tools.

## Quickstart

```bash
npm install
npm run check
```

The packages are not on npm; each server runs from a built checkout. Example dry-run registrations, from the repository root after `npm run build`. Use `--wrapper` with a secret-injecting launcher rather than `--env` so real tokens never appear in shell history, `--dry-run` output, or plaintext harness configs:

```bash
# Register miro-mcp for Claude Code with a secret-injecting wrapper (dry-run)
node packages/harness-registrar/dist/bin.js register \
  --harness claude-code \
  --scope user \
  --name miro \
  --requires-interactive-approval \
  --emits-user-interaction-meta \
  --wrapper "<secret-launcher> --env MIRO_API_TOKEN=<secret-ref> --" \
  --dry-run \
  -- node "$PWD/servers/miro/dist/index.js"

# Register miro-mcp for Antigravity as a toggleable local plugin (dry-run;
# Miro exposes remote write/delete tools, so non-Claude harnesses require explicit ADR 0003 opt-in)
node packages/harness-registrar/dist/bin.js register \
  --harness antigravity \
  --mode plugin \
  --name miro \
  --requires-interactive-approval \
  --unsafe-allow-unverified-write \
  --wrapper "<secret-launcher> --env MIRO_API_TOKEN=<secret-ref> --" \
  --dry-run \
  -- node "$PWD/servers/miro/dist/index.js"

# Register read-only sql-server-mcp for Antigravity in plugin mode (dry-run)
node servers/sql-server/skills/setup/scripts/register.mjs register \
  --harness antigravity \
  --mode plugin \
  --config <path> \
  --environment <name> \
  --dry-run

# Register read-only sql-server-mcp for Codex with a generic secret wrapper (dry-run)
node servers/sql-server/skills/setup/scripts/register.mjs register \
  --harness codex \
  --config <path> \
  --environment <name> \
  --wrapper "<secret-launcher> --profile db-ro --" \
  --no-env-forward \
  --dry-run
```

## Architecture Decision Records

- [ADR 0001: Keep servers independent of any AI coding tool, and isolate registration in adapters](docs/adr/0001-vendor-agnostic-mcp-workspace-and-harness-seams.md)
- [ADR 0002: Enforce SQL Server read-only access through database login grants](docs/adr/0002-sql-server-read-tier-and-cross-harness-write-safety.md)
- [ADR 0003: Require server metadata and verified harness approval for remote writes](docs/adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md)

## License

[MIT](LICENSE)
