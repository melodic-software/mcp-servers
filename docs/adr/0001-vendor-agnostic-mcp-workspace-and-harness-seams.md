# Keep servers independent of any AI coding tool, and isolate registration in adapters

Our MCP servers must work in Claude Code, Codex, Antigravity, and any `mcpServers` JSON client. Shipping a server inside one tool's plugin couples it to that tool's environment variables, config files, and secret launcher, making reuse hard. This public repository keeps each server standalone and free of tool, personal, machine, or organization coupling, allowing only optional namespaced MCP `_meta` hints at the protocol boundary. Harness registration lives in `packages/harness-registrar`, one adapter per tool, delegating to native registration CLIs wherever available.

## Considered options

- **Keep servers in the Claude Code plugin repository:** the earlier approach; other tools' users had to install a Claude Code plugin.
- **Hand-edit tool-owned config files directly:** harnesses own and rewrite those formats, so adapters prefer native CLIs over direct edits wherever a harness provides one.
- **Build in one secret manager:** excludes other credential tools; adapters prepend any caller-supplied wrapper command instead.

## Consequences

- Adding a harness means adding an adapter rather than changing servers; remaining harness inspection in server setup scripts is a shrinking exception.
- Because packages are public, renaming one or changing its CLI breaks external users.
