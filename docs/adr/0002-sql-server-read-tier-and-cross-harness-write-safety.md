# Bound reads by database grants, and refuse remote writes on tools not proven to ask a person each time

Agents need to query shared SQL Server databases without changing data. By default the guarantee is a database login with read grants only, because the engine enforces grants whatever SQL arrives. Remote writes depend on a person approving every call, and the server cannot enforce that itself: it sets a flag that [Claude Code honors on every call](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool), and we have verified no other tool that does. The registrar therefore refuses to register a server with remote writes on any other tool, unless the caller passes an override that names the risk.

## Considered options

- **A statement parser or a rolled-back transaction as the read guarantee:** a prior server that relied on them suffered multiple read-only bypasses, because static T-SQL checks and rolled-back transactions cannot stop every side effect. Our own statement check is only a heuristic.
- **Register everywhere and warn in the documentation:** a tool that ignores the flag would change remote data without asking anyone.
- **Hide the write tools on other tools:** the [MCP specification](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#capabilities) forbids a tool list that varies per connection, and a hidden tool can still be called by name.
- **Check the client's name inside the server:** the client reports that name itself, so it proves nothing.

## Consequences

- Read-only registrations, and write registrations where every database is local, work on every tool.
- Marking another tool as verified removes the refusal for it, so that change needs proof that it asks a person on every call.
