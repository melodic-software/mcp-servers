# mcp-servers

Vendor-agnostic first-party Model Context Protocol (MCP) servers, a shared SEP-2640 skills loader, and multi-harness registration adapters.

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
- **Cross-harness write safety**: Refuses registering servers declaring `requiresInteractiveApproval: true` onto harnesses other than `claude-code` unless `--unsafe-allow-unverified-write` is explicitly supplied.

## Quickstart

```bash
npm install
npm run build && npm run typecheck && npm run lint && npm test && npm run check:agnostic
```

Example dry-run registration with `mcp-register`:

```bash
npx mcp-register register \
  --harness antigravity \
  --mode plugin \
  --name example-server \
  --dry-run \
  -- node ./dist/server.js
```

## Architecture Decision Records

- [ADR 0001: Vendor-agnostic MCP workspace and harness seams](docs/adr/0001-vendor-agnostic-mcp-workspace-and-harness-seams.md)
- [ADR 0002: SQL Server read tier and cross-harness write safety](docs/adr/0002-sql-server-read-tier-and-cross-harness-write-safety.md)

## License

[MIT](LICENSE)
