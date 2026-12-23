# Keep servers independent of any AI coding tool, and register them through one adapter per tool

Our MCP servers have to run in Claude Code, Codex, Antigravity and any client that reads `mcpServers` JSON. A server shipped inside one tool's plugin picks up that tool's environment variables, config files and secret launcher, and is then hard to use anywhere else. So this public repository holds each server as a standalone package that names no tool, person, machine or organization. Everything that differs between tools sits in `packages/harness-registrar`, one adapter per tool.

## Considered options

- **Keep the servers in the Claude Code plugin repository:** the earlier approach. Users of other tools had to take a Claude Code plugin to get a server.
- **Edit each tool's config file directly:** the tool owns that format and writes to the file too. Claude Code and Codex have commands for adding a server, so their adapters call those.
- **Build in one secret manager:** it would exclude everyone who uses another. The registrar puts any launcher command in front of the server instead.

## Consequences

- Supporting another tool means adding an adapter. No server changes.
- The packages are public, so renaming one or changing its command line breaks users we cannot see.
