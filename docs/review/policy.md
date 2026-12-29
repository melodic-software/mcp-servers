# Review policy

Repository-specific review policy for `melodic-software/mcp-servers` (public MIT monorepo of vendor-agnostic Model Context Protocol servers, shared SEP-2640 skill loading, and multi-harness registration adapters). Inherits the organization four-axis baseline and owner stop contract in [`standards/review/policy-defaults.md`](https://github.com/melodic-software/standards/blob/main/standards/review/policy-defaults.md).

## Risk

- **Cross-harness write safety ([ADR 0003](../adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md)).** Servers exposing remote write or config-mutation tools must declare `capabilities.requiresInteractiveApproval: true` outside the [fixed-mode exemption](../adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md#starting-a-run-in-a-fixed-mode). Treat an omitted declaration as requiring approval. Refuse harnesses without `supportsInteractiveApproval: true` (`UNVERIFIED_WRITE_HARNESS`), then refuse servers without `capabilities.emitsUserInteractionMeta: true` (`UNVERIFIED_WRITE_SERVER`). Verify that every protected tool emits the metadata and the harness enforces per-call approval. Only an explicit `--unsafe-allow-unverified-write` may bypass these checks. Never trust self-reported `clientInfo.name` as a security boundary.
- **Database, API, and credential boundaries (`servers/*`, [ADR 0002](../adr/0002-sql-server-read-tier-and-cross-harness-write-safety.md)):** SQL Server read-tier safety depends on read-only database grants and fixed environment allow-lists; never rely on SQL statement parsing as a security boundary for reads or writes. Miro and SQL Server secret/identity adapters (`env`, `command`, `entra-default`, `sql-login`, `cache`) must never leak tokens, connection strings, or PII into logs, error messages, or MCP tool responses.
- **Public-repository & consumer-agnostic hygiene ([ADR 0001](../adr/0001-vendor-agnostic-mcp-workspace-and-harness-seams.md)):** Nothing under `packages/` or `servers/` may contain personal paths, host names, organization-specific names, or harness-specific plugin environment variables (`npm run check:agnostic` must stay green).
- **MCP stdio stream integrity:** Keep MCP stdio JSON-RPC framing uncorrupted by routing diagnostics through stderr or injected IO ports rather than stdout.

## Architecture

- **Native harness seams:** Keep `packages/harness-registrar` adapters isolated behind injectable ports, delegate Claude Code and Codex registration strictly to `claude mcp` and `codex mcp` (never hand-editing `~/.claude.json` or `~/.codex/config.toml`), and default Antigravity to `--mode plugin` over `--mode global`.
- **Zero-dependency skill core (`packages/mcp-skills`):** Preserve zero runtime dependencies on `@melodic-software/mcp-skills`, symlink/traversal rejection, bounded skill-bundle limits, and canonical `skill://` URIs, keeping `@modelcontextprotocol/sdk` isolated to `./sdk`.
- **Publish-ready ESM:** Emit clean `dist/` output with explicit package `exports`.

## Decisions

- Escalate changes that weaken either fail-closed guard (`requiresInteractiveApproval` / `UNVERIFIED_WRITE_HARNESS` or `emitsUserInteractionMeta` / `UNVERIFIED_WRITE_SERVER`), mark an additional harness adapter as `supportsInteractiveApproval: true`, loosen `scripts/check-agnostic.mjs`, add runtime dependencies to `@melodic-software/mcp-skills`, or introduce new first-party MCP servers or breaking CLI/descriptor contracts.
- Routine bug fixes, test additions, server tool refinements, and documentation updates within settled ADR invariants proceed autonomously.

## Break-glass

- Red-`main` recovery reverts and urgent credential-leak, write-safety, or path-traversal fixes labeled `break-glass` may bypass non-security ceremony once local build, typecheck, lint, test, and `check:agnostic` checks pass.
- Break-glass never relaxes `check:agnostic`, ADR 0003 cross-harness write guards, secret-redaction checks, or `docs/review/policy.md` self-edit review.
