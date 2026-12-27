# `@melodic-software/cloud-delegate-mcp`

Harness-, agent-, and model-agnostic cloud delegation capability exposed as both a thin JSON CLI (`cloud-delegate`) and a thin MCP stdio server (`cloud-delegate-mcp`) backed by a single core implementation.

## Design

- **Single-source core (`src/core.ts`):** enforces explicit repository and workflow allowlists, loopback-only console URLs, native GitHub Sub-Issue linking, paginated workflow run job/artifact reads, unified Issue/PR/Run artifact discovery, and **event-driven waiting** (terminal pre-check, live console SSE `/api/events` when configured, `gh event listen` CloudEvents for PRs, and `gh run watch` for workflow runs — zero JS polling loops).
- **Thin JSON CLI (`cloud-delegate`):** emits structured JSON to stdout, structured `{ code, error, hint }` diagnostics to stderr, distinct exit codes (`0` OK, `1` runtime/policy error, `2` usage error, `124` `--fail-on-timeout`, `130` aborted via `SIGINT`/`SIGTERM`), and `--version`.
- **Thin MCP server (`cloud-delegate-mcp`):** wraps the same core with zero duplicated logic, fail-fast startup config validation, request cancellation forwarding, and bundles the `cloud-delegation` SEP-2640 skill via `@melodic-software/mcp-skills/sdk`.
- **Read-only by default (ADR 0003):**
  - Default mode exposes 5 read-only tools: `list_cloud_targets`, `get_cloud_status`, `await_cloud_event`, `list_cloud_artifacts`, `fetch_cloud_artifact`.
  - Workflow/issue mutation tools (`dispatch_cloud_workflow`, `delegate_cloud_issue`, `cancel_cloud_run`) require explicit `--allow-dispatch` or `CLOUD_DELEGATE_DISPATCH_ENABLED=true` (legacy alias `CLOUD_DELEGATE_ALLOW_DISPATCH=true` also accepted).
  - Irreversible run deletion (`delete_cloud_run`, which permanently destroys run logs and artifacts) is separated behind explicit `--allow-delete` or `CLOUD_DELEGATE_DELETE_ENABLED=true` (legacy alias `CLOUD_DELEGATE_ALLOW_DELETE=true` also accepted) in MCP (and `--confirm` in the CLI).
  - `createCloudDelegateDescriptor` automatically sets `requiresInteractiveApproval: true` whenever `--allow-dispatch`, `--allow-delete`, or their env vars are present.

## Prerequisites

- **Standard `gh` CLI** (authenticated): required for workflow dispatch, issue/PR/run status, `gh run watch`, native Sub-Issues GraphQL mutations, and run cancel/delete.
- **Optional GitHub CLI preview/extension capabilities** (actionable errors are returned when absent):
  - `await --kind pr`: requires GitHub CLI `gh event listen` (GitHub event subscriptions preview), or configure loopback `consoleUrl` to subscribe via console SSE `/api/events`.
  - `artifacts` / `fetch-artifact` with `--kind issue`: requires GitHub CLI with `gh issue artifact` support.
  - `artifacts` / `fetch-artifact` with `--kind pr`: requires the `github/gh-pr-artifact` extension (`gh extension install github/gh-pr-artifact`).

## Configuration

Set `CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json` (or place a file at `$XDG_CONFIG_HOME/cloud-delegate/config.json` / `~/.config/cloud-delegate/config.json`):

```json
{
  "repositories": ["acme/demo-app", "acme/platform-infra"],
  "allowedWorkflows": [
    "on-ad-hoc-agent.yml",
    "on-issue-triage.yml",
    "on-command-label.yml"
  ],
  "consoleUrl": "http://127.0.0.1:43110",
  "ghCommand": "gh",
  "defaultTimeoutMs": 30000
}
```

- `allowedWorkflows` defaults to `[]` (fail-closed) when omitted or set to `[]`, gating explicit workflow dispatches (`dispatch` and `delegate --workflow`). Note that `delegate --trigger-label` applies repository labels to the created issue and is not gated by `allowedWorkflows`.
- `consoleUrl` is optional and restricted to loopback origins (`127.0.0.1`, `localhost`, `[::1]`) with no embedded credentials. When configured, workflow dispatch, run cancellation/deletion, SSE event waits, and run artifact media route through the local console API with automatic CSRF token negotiation; otherwise operations run directly through `gh`.
- When no config file exists at the default path, the server starts cleanly with an empty allowlist (all repo-scoped calls fail closed). If an explicit `CLOUD_DELEGATE_CONFIG` or `--config` path is missing or invalid, startup fails immediately.

## CLI Examples

```bash
cloud-delegate --version
cloud-delegate targets
cloud-delegate dispatch --repo acme/demo-app --workflow on-ad-hoc-agent.yml --input task="Audit dependencies"
cloud-delegate delegate --repo acme/demo-app --parent 42 --title "Audit build graph" --body-file - --trigger-label run-agent --workflow on-ad-hoc-agent.yml --issue-number-key issue-number
cloud-delegate delegate --repo acme/demo-app --title "Draft tracker" --body "Track follow-ups" --no-issue-number-input
cloud-delegate await --repo acme/demo-app --kind run --id 987654321 --timeout 600 --no-status --fail-on-timeout
cloud-delegate artifacts --repo acme/demo-app --kind issue --id 42
cloud-delegate fetch-artifact --repo acme/demo-app --kind issue --id 42 --artifact 1 --max-chars 50000
cloud-delegate delete --repo acme/demo-app --run 987654321 --confirm
```

## Multi-Harness Registration

Use `@melodic-software/harness-registrar` (`mcp-register`) — either directly or with a descriptor JSON generated by `createCloudDelegateDescriptor` (`--descriptor <file|->`) — to register `cloud-delegate-mcp` cleanly across harnesses with ADR 0003 write-safety enforcement:

```bash
# Antigravity (toggleable local plugin, read-only default)
mcp-register register \
  --harness antigravity \
  --mode plugin \
  --name cloud-delegate \
  --read-only \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- npx -y @melodic-software/cloud-delegate-mcp

# Claude Code (opt-in dispatch enabled; Claude Code supports interactive approval)
mcp-register register \
  --harness claude-code \
  --scope user \
  --name cloud-delegate \
  --requires-interactive-approval \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- npx -y @melodic-software/cloud-delegate-mcp --allow-dispatch

# Codex (read-only default; replace --read-only with --requires-interactive-approval --unsafe-allow-unverified-write if enabling --allow-dispatch)
mcp-register register \
  --harness codex \
  --name cloud-delegate \
  --read-only \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- npx -y @melodic-software/cloud-delegate-mcp
```
