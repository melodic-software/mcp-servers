# Require server metadata and verified harness approval for remote writes

Unattended writes risk data loss, and servers cannot verify user prompts. Unless explicitly overridden, registration requires the server to declare that each protected tool emits `_meta["anthropic/requiresUserInteraction"]: true` and the harness to enforce per-call approval. Only [Claude Code](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool) qualifies. Custom and third-party writes require separate attestation.

## Starting a run in a fixed mode

Changes to code, issues, pull requests, data or existing runs require per-call approval. Tools that only start work are exempt under all these conditions.

- The server fixes read-only, opt-in report-only verify (sandboxed test execution returning artifacts only), or draft pull request mode from a closed set of server constants. Neither callers nor configuration can supply arbitrary modes, and verify mode stays off until explicitly enabled in configuration. Drafts must become ready before merging.
- One policy can refuse starts across all adapters. Drafts require readable repository facts with no refusals.
- Runs read only operator-listed context repositories.
- Public targets require explicit operator opt-in.
- The operator’s configured remote workflow enforces each mode. Local safeguards prevent mistakes but callers can edit configuration or call APIs directly.

Starts create runs and consume quota, so report `readOnlyHint: false`. Arbitrary dispatch, issue creation, labeling, cancellation and deletion retain `requiresInteractiveApproval`.

Starts send the entire task remotely without review. Prompt injection can expose local text to repository readers through logs, artifacts and pull requests. Public starts default off. Enabling them accepts unchecked disclosure to anyone.

## Considered options

- Documentation warnings leave writes unguarded.
- Codex (`default_tools_approval_mode`) and Antigravity remain unverified for mandatory per-call approval that repository settings cannot bypass (#86).
- [MCP](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#capabilities) forbids connection-dependent `tools/list`. Hiding tools cannot enforce authorization.
- Self-reported `clientInfo.name` cannot authenticate harnesses.
- For MCP 2026-07-28 Elicitation, Claude Code’s [`Elicitation` hook](https://code.claude.com/docs/en/hooks#elicitation) can return `accept` in form or URL mode without a dialog. Servers must independently verify human approval out of band.
- [Microsoft DAB 2.0](https://learn.microsoft.com/en-us/azure/data-api-builder/mcp/stdio-transport) offers curated-entity CRUD without per-call approval. Its stdio transport uses Simulator authentication designed for development. Keep the custom `servers/sql-server` write and script tier. Consider DAB only as a future curated-entity add-on.

## Consequences

All harnesses allow reads, exempt starts and local-only SQL Server writes. Expanding support requires verified unskippable per-call approval or server-verified human proof.
