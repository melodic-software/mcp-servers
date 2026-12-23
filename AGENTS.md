# mcp-servers

Public MIT monorepo of vendor-agnostic Model Context Protocol (MCP) servers, shared SEP-2640 skill loading, and multi-harness registration adapters.

## Layout

- `packages/mcp-skills`: `@melodic-software/mcp-skills` — zero-dependency SEP-2640 (`io.modelcontextprotocol/skills` Beta + `skill://` resources) frontmatter parser and skill catalog loader, plus a thin `@modelcontextprotocol/sdk` adapter at `@melodic-software/mcp-skills/sdk`.
- `packages/harness-registrar`: `@melodic-software/harness-registrar` (`mcp-register` CLI) — capability-designed ports/adapters for registering MCP servers across Claude Code, Codex, Antigravity (`--mode global` and `--mode plugin`), and generic `mcpServers` JSON.
- `servers/miro`: `@melodic-software/miro-mcp` — local Miro REST API MCP server (`@mirohq/miro-api` + `@modelcontextprotocol/sdk`, 16 board/item/layout tools, bundled `miro-boards` SEP-2640 skill via `@melodic-software/mcp-skills/sdk`, pure `MIRO_API_TOKEN` environment-variable boundary).
- `servers/sql-server`: `@melodic-software/sql-server-mcp` — security-hardened SQL Server and Azure SQL Database MCP server (built-in JSON-RPC `2026-07-28` + `2025-11-25`, 10 fixed tools, 4 bundled SEP-2640 skills via `@melodic-software/mcp-skills`, multi-harness setup via `@melodic-software/harness-registrar`, enforcing ADR 0002 cross-harness write safety).
- `scripts/check-agnostic.mjs`: Automated guard enforcing zero org/user/host/tool-lock-in leakage inside `packages/` and `servers/`.
- `docs/adr/`: Architecture Decision Records enforced by this repository.

## Invariants

1. **Strictly consumer-agnostic.** Everything under `packages/` and `servers/` must work on any machine, user, organization, and MCP host. Never hardcode personal paths, host names, organization-specific names, or harness-specific plugin environment variables. `npm run check:agnostic` enforces this in CI.
2. **Native harness seams.** Never hand-edit `~/.claude.json` or `~/.codex/config.toml`; delegate to `claude mcp` and `codex mcp`. For Antigravity, prefer `--mode plugin` (`plugin.json` + `mcp_config.json`) over global `mcp_config.json` to avoid eager system-prompt injection.
3. **Cross-harness write safety (ADR 0002).** Servers declaring `capabilities.requiresInteractiveApproval: true` are refused on harnesses other than `claude-code` unless `--unsafe-allow-unverified-write` is explicitly supplied.
4. **No `console.*` in source code.** Biome enforces `suspicious.noConsole`. Use `process.stdout.write` / `process.stderr.write` or injected log/IO ports so MCP stdio streams are never corrupted.
5. **Standards-managed files.** `.node-version`, `.editorconfig`, `.gitattributes`, `.github/standards/*`, and `.github/workflows/pr-check-contract.yml` are managed by `melodic-software/standards`; keep them aligned with canonical standards.

## Verification

Run the full local gate before opening or updating any pull request:

```bash
npm run build && npm run typecheck && npm run lint && npm test && npm run check:agnostic
```

## Working conventions

- Require Node `>=24.0.0` (exact version in `.node-version`) and ESM (`"type": "module"`).
- Keep packages publish-ready (`dist/` emitted via `tsc`, explicit `exports`, zero unintended runtime dependencies).
- Prefer vertical slices and injectable ports (`ExecPort`, `FsPort`, `EnvPort`) so tests stay 100% hermetic.
