# mcp-servers

Public MIT monorepo of vendor-agnostic Model Context Protocol (MCP) servers, shared SEP-2640 skill loading, and multi-harness registration adapters.

## Invariants

1. **Strictly consumer-agnostic.** Everything under `packages/`, `servers/`, `docs/`, `scripts/`, and `README.md` must work on any machine, user, organization, and MCP host. Never hardcode personal paths, host names, organization-specific names, or harness-specific environment variables outside documented allowlisted adapters and setup seams. `npm run check:agnostic` enforces generic consumer-agnostic rules by default in CI and accepts optional consumer-specific deny patterns via `--extra-patterns <file>` or `AGNOSTIC_EXTRA_PATTERNS_FILE`.
2. **Native harness seams.** Never hand-edit `~/.claude.json` or `~/.codex/config.toml`; delegate to `claude mcp` and `codex mcp`. For Antigravity, prefer `--mode plugin` (`plugin.json` + `mcp_config.json`) over global `mcp_config.json` to avoid eager system-prompt injection.
3. **Cross-harness write safety ([ADR 0003](docs/adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md)).** Unless `capabilities.requiresInteractiveApproval` is explicitly `false`, refuse unverified harnesses (`UNVERIFIED_WRITE_HARNESS`). On a verified harness (currently `claude-code`), require `capabilities.emitsUserInteractionMeta: true` (`UNVERIFIED_WRITE_SERVER` otherwise). Only an explicit `--unsafe-allow-unverified-write` overrides these guards.
4. **Standards-managed files.** Change files listed under `melodic-software/mcp-servers` in `melodic-software/standards`'s `distribution/dest-paths.json` upstream, not here.

## Verification

Source of truth: `checks.affectedTestCommand` in [`automation.json`](automation.json) (exposed here for onboarding alongside `npm run lint`). Run the full local gate before opening or updating any pull request:

```bash
npm run build && npm run typecheck && npm run lint && npm test && npm run check:agnostic
```

## Working conventions

- Keep packages publish-ready (`dist/` emitted via `tsc`, explicit `exports`, zero unintended runtime dependencies).
- Prefer vertical slices and injectable ports (`ExecPort`, `FsPort`, `EnvPort`) so tests stay 100% hermetic.
