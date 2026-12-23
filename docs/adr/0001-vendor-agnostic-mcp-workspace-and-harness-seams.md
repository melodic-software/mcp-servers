# ADR 0001: Vendor-agnostic MCP workspace and harness seams

- Status: Accepted
- Date: 2026-12-23

## Context

First-party Model Context Protocol (MCP) servers need to run across multiple AI coding harnesses (Claude Code, OpenAI Codex, Antigravity, and generic `mcpServers` JSON clients) without coupling server logic, skill loading, or registration tooling to any single host, organization, machine layout, or credential wrapper.

Historically, MCP servers bundled inside a single harness's plugin format accumulate subtle lock-in: plugin-specific environment variables, direct edits to host configuration files, duplicated skill parsers, and hardcoded secret-injection wrappers.

## Decision

1. **Standalone public MIT npm workspace (`packages/*`, `servers/*`).**
   - Shared libraries live under `packages/` and are publish-ready ESM packages targeting Node 24+.
   - Standalone MCP servers live under `servers/` and depend only on standard MCP transports and shared workspace packages.
   - `scripts/check-agnostic.mjs` runs in CI and fails the build if personal paths, host identifiers, or harness/tool lock-in literals enter `packages/` or `servers/`.

2. **Shared SEP-2640 skill loading (`@melodic-software/mcp-skills`).**
   - The core entry point (`"."`) has zero runtime dependencies and implements strict YAML 1.2 subset frontmatter validation, single-pass disk loading, symlink/traversal rejection, size/file-count caps (512 files / 16 MiB), SHA-256 digests, and canonical `skill://` URIs.
   - An optional SDK adapter (`"./sdk"`) binds a `SkillCatalog` onto `@modelcontextprotocol/sdk`'s `McpServer` for both standard `resources/*` and SEP-2640 `skills/list` + `skills/get`.

3. **Capability-designed multi-harness registration (`@melodic-software/harness-registrar`).**
   - Every harness adapter implements one `HarnessAdapter` port (`plan`, `apply`, `planRemove`, `remove`) over injectable `ExecPort`, `FsPort`, and `EnvPort` dependencies.
   - Claude Code and Codex adapters delegate exclusively to native CLI commands (`claude mcp`, `codex mcp`) and never hand-edit `~/.claude.json` or `~/.codex/config.toml`.
   - The Antigravity adapter defaults to `--mode plugin` (generating a toggleable local plugin with `plugin.json` and `mcp_config.json` to avoid idle prompt bloat) and supports `--mode global` (atomic merge into `~/.gemini/config/mcp_config.json` with an explicit eager-context warning).
   - Command wrappers (such as secret-injection launchers) are composed generically via `--wrapper <cmd...>` without naming or assuming any specific tool.

## Considered options

- **Keep servers embedded in a single harness plugin repository**: forces non-Claude users to clone plugin metadata and risks leaking harness-specific environment variables into server runtimes.
- **Hand-edit host configuration files for every harness**: fragile against schema migrations, concurrent writes, and live-reloading language servers.
- **Hardcode a specific secret manager wrapper**: violates shareable artifact design and breaks consumers using different credential injection tools.

## Consequences

- Any server in `servers/*` can be consumed standalone via stdio or Streamable HTTP from any MCP client, and registered uniformly with `mcp-register`.
- Harness-specific behavior is isolated inside `packages/harness-registrar/src/adapters/` and verified hermetically without touching host files or spawning external binaries.
- Future harnesses can be added as new adapters implementing `HarnessAdapter` without changing server packages or descriptor contracts.
