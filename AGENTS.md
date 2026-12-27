# mcp-servers

Public MIT monorepo of vendor-agnostic Model Context Protocol (MCP) servers, shared SEP-2640 skill loading, and multi-harness registration adapters.

## Invariants

1. **Strictly consumer-agnostic.** Everything under `packages/`, `servers/`, `docs/`, `scripts/`, and `README.md` must work on any machine, user, organization, and MCP host. Never hardcode personal paths, host names, organization-specific names, or harness-specific environment variables outside documented allowlisted adapters and setup seams. `npm run check:agnostic` enforces generic consumer-agnostic rules by default in CI and accepts optional consumer-specific deny patterns via `--extra-patterns <file>` or `AGNOSTIC_EXTRA_PATTERNS_FILE`.
2. **Native harness seams.** Never hand-edit `~/.claude.json` or `~/.codex/config.toml`; delegate to `claude mcp` and `codex mcp`. For Antigravity, prefer `--mode plugin` (`plugin.json` + `mcp_config.json`) over global `mcp_config.json` to avoid eager system-prompt injection.
3. **Cross-harness write safety (ADR 0002).** Servers declaring `capabilities.requiresInteractiveApproval: true` are refused on harnesses other than `claude-code` unless `--unsafe-allow-unverified-write` is explicitly supplied.
4. **No `console.*` in source code.** Biome enforces `suspicious.noConsole`. Use `process.stdout.write` / `process.stderr.write` or injected log/IO ports so MCP stdio streams are never corrupted.
5. **Standards-managed files.** `melodic-software/standards` overwrites every file that [its sync index](https://github.com/melodic-software/standards/blob/main/distribution/dest-paths.json) lists under `melodic-software/mcp-servers`. Change such a file there, not here.

## Verification

Source of truth: `checks.affectedTestCommand` in [`automation.json`](automation.json) (exposed here for onboarding alongside `npm run lint`). Run the full local gate before opening or updating any pull request:

```bash
npm run build && npm run typecheck && npm run lint && npm test && npm run check:agnostic
```

## Working conventions

- Require Node `>=24.0.0` (exact version in `.node-version`) and ESM (`"type": "module"`).
- Keep packages publish-ready (`dist/` emitted via `tsc`, explicit `exports`, zero unintended runtime dependencies).
- Prefer vertical slices and injectable ports (`ExecPort`, `FsPort`, `EnvPort`) so tests stay 100% hermetic.
