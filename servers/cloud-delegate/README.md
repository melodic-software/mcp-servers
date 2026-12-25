# `@melodic-software/cloud-delegate-mcp`

Harness-, agent-, and model-agnostic cloud delegation capability exposed as both a thin JSON CLI (`cloud-delegate`) and a thin MCP stdio server (`cloud-delegate-mcp`) backed by a single core implementation.

## Design

- **Single-source core (`src/core.ts`):** enforces explicit repository and workflow allowlists, loopback-only console URLs, native GitHub Sub-Issue linking, unified Issue/PR/Run artifact discovery, and **event-driven waiting** (`gh event listen` CloudEvents for PRs, console SSE `/api/events` when configured, and `gh run watch` for workflow runs — zero JS polling loops).
- **Thin JSON CLI (`cloud-delegate`):** every command emits structured JSON to stdout and returns a non-zero exit code with JSON error output on failure.
- **Thin MCP server (`cloud-delegate-mcp`):** wraps the same core with zero duplicated business logic and bundles the `cloud-delegation` SEP-2640 skill via `@melodic-software/mcp-skills/sdk`.
- **Read-only by default (ADR 0002):**
  - Default mode exposes 5 read-only tools: `list_cloud_targets`, `get_cloud_status`, `await_cloud_event`, `list_cloud_artifacts`, `fetch_cloud_artifact`.
  - Mutating tools (`dispatch_cloud_workflow`, `delegate_cloud_issue`, `cancel_cloud_run`, `delete_cloud_run`) are registered only when `--allow-dispatch` or `CLOUD_DELEGATE_ALLOW_DISPATCH=true` is explicitly provided.
  - `createCloudDelegateDescriptor({ allowDispatch: true })` declares `requiresInteractiveApproval: true`, so `@melodic-software/harness-registrar` enforces cross-harness write safety on harnesses without verified interactive approval.

## Prerequisites

- **Standard `gh` CLI** (authenticated): required for workflow dispatch, issue/PR/run status, `gh run watch`, native Sub-Issues GraphQL mutations, and run cancel/delete.
- **Optional GitHub CLI preview/extension capabilities** (actionable errors are returned when absent):
  - `await --kind pr`: requires GitHub CLI `gh event listen` (GitHub event subscriptions preview), or configure loopback `consoleUrl` to subscribe via console SSE `/api/events`.
  - `artifacts` / `fetch-artifact` with `--kind issue`: requires GitHub CLI with `gh issue artifact` support.
  - `artifacts` / `fetch-artifact` with `--kind pr`: requires the `github/gh-pr-artifact` extension (`gh extension install github/gh-pr-artifact`).

## Configuration

Set `CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json` (or place a file at `~/.config/cloud-delegate/config.json`):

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

- `consoleUrl` is optional and restricted to loopback origins (`127.0.0.1`, `localhost`, `[::1]`) with no embedded credentials. When configured, workflow dispatch, run cancellation/deletion, and run artifact media stream through the local console API with automatic CSRF token negotiation; otherwise operations run directly through `gh`.
- When no config file exists at the default path, the server starts cleanly with an empty allowlist (all repo-scoped calls fail closed). If an explicit `CLOUD_DELEGATE_CONFIG` or `--config` path is missing, startup fails loudly.

## CLI Examples

```bash
cloud-delegate targets
cloud-delegate dispatch --repo acme/demo-app --workflow on-ad-hoc-agent.yml --input task="Audit dependencies"
cloud-delegate delegate --repo acme/demo-app --parent 42 --title "Audit build graph" --body "Produce summary artifact" --workflow on-ad-hoc-agent.yml
cloud-delegate await --repo acme/demo-app --kind run --id 987654321 --timeout 600
cloud-delegate artifacts --repo acme/demo-app --kind issue --id 42
cloud-delegate fetch-artifact --repo acme/demo-app --kind issue --id 42 --artifact 1
```

## Multi-Harness Registration

Use `@melodic-software/harness-registrar` (`mcp-register`) to register `cloud-delegate-mcp` cleanly across harnesses:

```bash
# Antigravity (toggleable local plugin, read-only default)
mcp-register register \
  --harness antigravity \
  --mode plugin \
  --name cloud-delegate \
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

# Codex (read-only default; add --requires-interactive-approval --unsafe-allow-unverified-write to opt into dispatch)
mcp-register register \
  --harness codex \
  --name cloud-delegate \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- npx -y @melodic-software/cloud-delegate-mcp
```
