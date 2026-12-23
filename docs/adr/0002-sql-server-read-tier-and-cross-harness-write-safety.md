# ADR 0002: SQL Server read tier and cross-harness write safety

- Status: Accepted
- Date: 2026-12-23

## Context

Agents querying shared SQL Server databases need a read tier that cannot mutate data or widen its environment scope, and an explicit write tier where remote database mutations require per-call human approval.

As established in upstream SQL Server MCP design (ADR 0086, including Amendments E and H):

- Statement parsers and rolled-back transactions are heuristics, not security boundaries; the read guarantee comes from a database login with read-only grants and a fixed registration environment allow-list.
- Write-class tools require an explicit registration opt-in (`--write`) and declare `_meta["anthropic/requiresUserInteraction"]: true` so the host prompts a human on every call (with a `--no-approval` opt-out allowed only when every write-enabled environment is declared local).
- Probing established that `_meta["anthropic/requiresUserInteraction"]: true` is honored by Claude Code's interactive permission flow, whereas harnesses that ignore this metadata or auto-approve tool calls cannot enforce per-call human approval for remote writes.

## Decision

1. **Model interactive-approval requirement as a first-class descriptor capability.**
   - `ServerDescriptor.capabilities.requiresInteractiveApproval` explicitly declares when a server registration exposes write-class or config-mutating tools relying on per-call human approval.
   - Each `HarnessAdapter` declares `supportsInteractiveApproval: boolean`. Today only `claude-code` sets `supportsInteractiveApproval = true`; `codex`, `antigravity`, and `json` set `supportsInteractiveApproval = false`.

2. **Fail closed on unverified write harnesses.**
   - `@melodic-software/harness-registrar` evaluates interactive-approval safety before every `apply()` and surfaces any block in `plan()`.
   - Attempting to apply a registration with `requiresInteractiveApproval: true` to a harness with `supportsInteractiveApproval: false` fails with `RegistrarError("UNVERIFIED_WRITE_HARNESS")` and a clear explanation.
   - Callers may bypass this guard only by passing the explicit opt-in `--unsafe-allow-unverified-write` (or `unsafeAllowUnverifiedWrite: true`), which records a prominent warning in the registration plan.

3. **Keep read-tier and local-write registrations seamless across all harnesses.**
   - Read-only SQL Server registrations (and all-local write registrations that explicitly opt out of approval) have `requiresInteractiveApproval: false` and register cleanly on every supported harness.

## Considered options

- **Allow registration on all harnesses with only a documentation note**: unsafe; users could register a remote write-enabled SQL Server on a harness that silently executes DML without per-call human approval.
- **Hide write tools from `tools/list` on non-Claude harnesses**: violates the MCP specification requirement that `tools/list` remain fixed per connection and does not prevent direct invocation by name.
- **Trust client-reported `clientInfo.name` inside the server as a security control**: `clientInfo` is self-reported and never a security boundary.

## Consequences

- Remote write-enabled SQL Server registrations default to Claude Code and cannot be silently deployed onto unverified harnesses via `mcp-register`.
- When another harness adds verified support for per-call interactive tool approval, updating that adapter's `supportsInteractiveApproval` flag enables safe registration without changing server code.
- Any operator who intentionally accepts the risk on another harness must opt in explicitly via `--unsafe-allow-unverified-write`.
