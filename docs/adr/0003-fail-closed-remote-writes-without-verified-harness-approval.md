# Require server metadata and verified harness approval for remote writes

Unattended writes risk data loss, and servers cannot verify user prompts. Unless explicitly overridden, registration requires the server to declare that each protected tool emits `_meta["anthropic/requiresUserInteraction"]: true` and the harness to enforce per-call approval, which only [Claude Code](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool) is verified to do. Changes to code, issues, pull requests, data or existing runs need that approval, including arbitrary dispatch, issue creation, labeling, cancellation and deletion.

## Starting a run in a fixed mode

Starting a run is exempt only in a read-only, opt-in report-only verify (sandboxed tests, artifacts only), or draft pull request mode from a closed set of server constants; neither callers nor configuration can supply arbitrary modes, and the operator's remote workflow enforces the mode. Exempt starts report `readOnlyHint: false`, read only operator-listed context repositories, can be refused across all adapters by one policy, and default off on public targets (drafts also require readable repository facts with no refusals and must become ready before merging).

## Considered options

- Documentation warnings leave writes unguarded.
- Codex and Antigravity remain unverified for per-call approval that repository settings cannot bypass (#86).
- [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#capabilities) forbids connection-dependent `tools/list`, so hiding tools cannot enforce authorization.
- Self-reported `clientInfo.name` cannot authenticate harnesses.
- Elicitation proves nothing: Claude Code's [`Elicitation` hook](https://code.claude.com/docs/en/hooks#elicitation) can accept without a dialog.
- [Microsoft DAB 2.0](https://learn.microsoft.com/en-us/azure/data-api-builder/mcp/stdio-transport) lacks per-call approval, so the custom `servers/sql-server` write tier stays.

## Consequences

- All harnesses allow reads, exempt starts and local-only SQL Server writes. Expanding support requires verified unskippable approval or server-verified human proof.
- Custom and third-party writes require separate attestation.
- Local safeguards only prevent mistakes, because callers can edit configuration or call APIs directly.
- Starts send the entire task remotely without review, so prompt injection can expose local text to repository readers through logs, artifacts and pull requests; enabling public targets accepts unchecked disclosure to anyone.
