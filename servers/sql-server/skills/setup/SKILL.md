---
name: setup
description: "Set up, check, register, and manage the sql-server MCP server across Claude Code, Codex, Antigravity, and generic JSON harnesses: Node.js, config, environments, grants, and pending audit records."
argument-hint: "[check|status|diff|apply|init|register|rollback|…] --config <path> [--harness <id>]"
user-invocable: true
disable-model-invocation: true
---

# Setup

## What this sets up

One registration (named `sql-server` unless the user picks another) is one stdio MCP server
(`@melodic-software/sql-server-mcp`) that serves, from one config file outside the project
directory, the allow-list of environments its repeated `--environment` arguments name.

The read-only database principal you create is the guarantee. A registration on a login that can
write is not read-only, whatever the reject list does. This skill creates no database principal.
Config shape and examples live in `reference/config.md`; Azure SQL Database setup lives in
`reference/azure-sql-database.md`.

## Running setup

Run the setup script from the package root or repository root:

```bash
node servers/sql-server/skills/setup/scripts/check-setup.mjs <action> --config <path> [options]
```

Or register directly via `@melodic-software/harness-registrar` using the registration helper:

```bash
node servers/sql-server/skills/setup/scripts/register.mjs register \
  --harness <claude-code|codex|antigravity|json> \
  --config <path> [--environment <name> ...] \
  [--write] [--no-approval] [--state-dir <abs-path>] \
  [--mode <plugin|global>] [--scope <user|local>] \
  [--wrapper <cmd...>] [--dry-run] [--unsafe-allow-unverified-write]
```

`--help` lists every action and option. Exit `0` is done, `1` is a `FAIL` row or a refused action
(report its message), `2` is a usage error to fix and rerun. Ask once for `--config` when the user
gave none. Refuse `--scope project` for `sql-server`: a registration lives only where the agent
cannot edit it, and the repository is not such a place.

## Multi-harness registration and write safety (ADR 0003)

Registration delegates to `@melodic-software/harness-registrar` and supports four harnesses:

- **`claude-code`**: delegates to `claude mcp add` / `claude mcp remove` at `--scope user`
  (default) or `--scope local`. Supports per-call interactive approval for remote `--write`.
- **`codex`**: delegates to `codex mcp add` / `codex mcp remove`.
- **`antigravity`**: defaults to `--mode plugin` (generates a toggleable local plugin with
  `plugin.json` and `mcp_config.json` to avoid idle system-prompt tool bloat), or `--mode global`
  (atomic JSON merge into `~/.gemini/config/mcp_config.json`).
- **`json`**: prints a standard `mcpServers` JSON snippet to stdout for any other MCP host.

Cross-harness write safety:

- With the default launch, read-only registrations and write registrations where every write-enabled
  environment declares `local: true` register cleanly across all four harnesses.
- Remote `--write` always sets `requiresInteractiveApproval: true`. Unless the operator passes
  `--unsafe-allow-unverified-write`, `claude-code` requires `emitsUserInteractionMeta: true`
  (`UNVERIFIED_WRITE_SERVER` otherwise) and the other harnesses refuse registration
  (`UNVERIFIED_WRITE_HARNESS`).
- For a custom `command` or `entryPath`, `createSqlServerDescriptor` leaves
  `requiresInteractiveApproval` and `emitsUserInteractionMeta` undeclared unless explicitly attested.
  Remote writes still require approval, and `approvalOptOut: true` sets `emitsUserInteractionMeta`
  to `false`. Verify the custom launch before attesting either option.

Secret manager wrappers:

- Use generic `--wrapper <cmd...>` to wrap the stdio command with any credential launcher (for
  example `--wrapper "env-loader --"` or `--wrapper "op run --"`). Pass `--no-env-forward` when the
  wrapper injects credentials directly into the server process environment.

## Confirmation

Every action that changes something prints the change and writes nothing until rerun with `--yes`.
Show the person the printed change and rerun with `--yes` only after they confirm it. Two rules
hold whatever `--yes` says:

- When a stored registration names the config, setup never writes it directly. It prints the
  arguments for `apply_config` for a narrowing change; call that tool with them so the person
  approves. A widening change is a hand edit of the config file followed by restarting the MCP
  server.
- Never silently register a server without showing the registration plan (`--dry-run`) first.

## Actions

- **`check`** (changes nothing): reports PASS/FAIL/WARN/INFO rows with one remediation line per
  FAIL. `--connect` signs in to each environment as each principal with read statements only.
  `--strict` also fails on WARN. `--effective` prints one `EFFECTIVE  <env>: <json>` line per
  environment with defaults merged (no secrets).
- **`status`** (changes nothing): JSON lines with config validity, project fences, pending
  widening, registration presence, and audit/stats counts.
- **`diff --proposed <file>`** (writes nothing): classifies changes as widening or narrowing.
- **`apply --proposed <file>`** (writes nothing): prints `apply_config` arguments, or states that
  a widening change requires a hand edit.
- **`init`**: writes the first config from `--proposed <file>` when confirmed with `--yes`, then
  prints the registration plan for `--harness`.
- **`register`**: plans (`--dry-run` / without `--yes`) or applies (`--yes`) a registration for
  `--harness` (`claude-code`, `codex`, `antigravity`, `json`).
- **`add-environment <name> --entry <json>`**, **`edit-environment <name> --entry <json>`**,
  **`remove-environment <name>`**: previews or applies config updates and prints the updated
  registration plan.
- **`rollback`**: restores `<config>.previous` through the same safety checks as config edits.
- **`resolve-pending <pendingId> --outcome committed|not-committed`**: closes an unresolved
  pending audit record once the operator confirms what happened to that write.

Pass `--no-approval` only when the operator asks for writes without per-call prompts; setup adds
it only when every write-enabled environment declares `local: true`, and never removes approval
from `apply_config`.

## What this skill does not do

- Never prints a credential value; the scripts name variables and helper commands only.
- Never creates or alters a database principal or grant; those remain with the database owner.
- Never hand-edits native harness configuration files; native harness CLIs own them.
