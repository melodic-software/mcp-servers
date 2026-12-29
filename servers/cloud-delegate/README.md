# `@melodic-software/cloud-delegate-mcp`

Harness-, agent-, and model-agnostic cloud delegation capability exposed as both a thin JSON CLI (`cloud-delegate`) and a thin MCP stdio server (`cloud-delegate-mcp`) backed by a single core implementation.

## Design

- **Single-source core (`src/core.ts`):** enforces explicit repository and workflow allowlists, loopback-only console URLs, native GitHub Sub-Issue linking, paginated workflow run job/artifact reads, unified Issue/PR/Run artifact discovery, and waiting without a caller-side loop (see [Waiting](#waiting)).
- **Thin JSON CLI (`cloud-delegate`):** emits structured JSON to stdout (`campaign-status` prints text unless you add `--json`), structured `{ code, error, hint, reasons }` diagnostics to stderr, distinct exit codes (`0` OK, `1` runtime/policy error, `2` usage error, `124` `--fail-on-timeout`, `130` aborted via `SIGINT`/`SIGTERM`), and `--version`.
- **Thin MCP server (`cloud-delegate-mcp`):** wraps the same core with zero duplicated logic, fail-fast startup config validation, request cancellation forwarding, and bundles the `cloud-delegation` SEP-2640 skill via `@melodic-software/mcp-skills/sdk`.
- **Read-only by default (ADR 0003):**
  - Default mode exposes 7 read-only tools: `list_cloud_targets`, `describe_cloud_target`, `get_cloud_status`, `get_campaign_status`, `await_cloud_event`, `list_cloud_artifacts`, `fetch_cloud_artifact`.
  - `start_readonly_cloud_run` and `start_draft_pr_cloud_run` appear only when the config enables them (see [Starting runs](#starting-runs)).
  - Workflow/issue mutation (`dispatch_cloud_workflow`, `delegate_cloud_issue`, `cancel_cloud_run`, and the CLI commands `dispatch`, `delegate`, `cancel`) requires explicit `--allow-dispatch` or `CLOUD_DELEGATE_DISPATCH_ENABLED=true` (legacy alias `CLOUD_DELEGATE_ALLOW_DISPATCH=true` also accepted).
  - Irreversible run deletion (`delete_cloud_run` and the CLI command `delete`, which permanently destroy run logs and artifacts) is separated behind explicit `--allow-delete` or `CLOUD_DELEGATE_DELETE_ENABLED=true` (legacy alias `CLOUD_DELEGATE_ALLOW_DELETE=true` also accepted). The CLI also needs `--confirm`.
  - The core checks these opt-ins, so MCP and the CLI give the same refusals. `createCloudDelegator` enables neither by default.
  - `createCloudDelegateDescriptor` requires interactive approval whenever options, arguments, or environment variables enable dispatch or deletion. See [Multi-Harness Registration](#multi-harness-registration) for custom launches.

## Prerequisites

- **Standard `gh` CLI** (authenticated): required for workflow dispatch, issue/PR/run status, native Sub-Issues GraphQL mutations, and run cancel/delete.
- **Optional GitHub CLI preview/extension capabilities** (actionable errors are returned when absent):
  - `await --kind pr`: requires GitHub CLI `gh event listen` (GitHub event subscriptions preview).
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
  "consoleWriteRouting": "direct-github",
  "consoleProbeTimeoutMs": 1500,
  "ghCommand": "gh",
  "defaultTimeoutMs": 30000,
  "runCheckIntervalSeconds": 30,
  "readonlyRun": { "workflow": "on-ad-hoc-agent.yml", "capability": "custom", "maxActivePerRepository": 1, "verifyMode": "verify" },
  "draftPrRun": { "workflow": "on-ad-hoc-agent.yml", "capability": "custom", "maxActivePerRepository": 1 },
  "maxActiveTotal": 6,
  "factsCommand": ["my-facts-command", "--repo"],
  "apiReserve": 500,
  "publicStartsEnabled": false,
  "campaignExclusionLabels": ["session-owned"]
}
```

- `runCheckIntervalSeconds` (5–300, default 30) spaces the status checks described under [Waiting](#waiting).
- `allowedWorkflows` defaults to `[]` (fail-closed) when omitted or set to `[]`, gating explicit workflow dispatches (`dispatch` and `delegate --workflow`). `delegate --trigger-label` applies repository labels to the created issue. `allowedWorkflows` does not cover them, but the rules in [Refusals](#refusals) do.
- `consoleUrl` is optional and restricted to loopback origins (`127.0.0.1`, `localhost`, `[::1]`) with no embedded credentials. By default (`consoleWriteRouting: "direct-github"`), workflow dispatch and run cancellation/deletion run directly through `gh` without depending on the console, while run artifact reads use the console when reachable and fall back to `gh`. Set `consoleWriteRouting: "console-first"` to route writes through the console with automatic `gh` fallback on unreachable or pre-dispatch failures; `consoleProbeTimeoutMs` (250–10000, default 1500) caps the `/api/session` probe timeout.
- `readonlyRun`, `draftPrRun`, `factsCommand`, `apiReserve` and `publicStartsEnabled` are described under [Starting runs](#starting-runs).
- `campaignExclusionLabels` is described under [Campaign status](#campaign-status).
- An unknown top-level key gives a warning on stderr. An unknown key inside `readonlyRun` or `draftPrRun` is an error.
- The MCP server reads the config once, at startup. Restart it after a change. The CLI reads it on every call.
- When no config file exists at the default path, the server starts cleanly with an empty allowlist (all repo-scoped calls fail closed). If an explicit `CLOUD_DELEGATE_CONFIG` or `--config` path is missing or invalid, startup fails immediately.

## Starting runs

Two tools start a cloud agent using a closed set of server-fixed modes. Neither callers nor configuration can supply arbitrary mode names.

| Tool | CLI | Mode sent | Setting that enables it |
| --- | --- | --- | --- |
| `start_readonly_cloud_run` | `start-readonly` | `readonly` (or `readonlyRun.verifyMode` when `runTests` / `--run-tests` is true) | `readonlyRun` (plus explicit `readonlyRun.verifyMode` for `runTests`) |
| `start_draft_pr_cloud_run` | `start-draft-pr` | `draft-pr` | `draftPrRun` |

Both take `repository`, `task` (1 to 4,000 characters) and optional `contextRepos`. `start_readonly_cloud_run` (`start-readonly`) also accepts optional `runTests` (`--run-tests`), which is refused with `NOT_ENABLED` unless the operator explicitly sets `readonlyRun.verifyMode` to an allowlisted report-only mode (`"verify"` or `"readonly-verify"`). Every context repository must have the same owner and be listed in `repositories`, because no person approves each start. `dispatch` and `delegate` do not need it listed. A start returns `repository`, `runId` and `url`. If GitHub gives no run ID, it returns a `note` instead: the run did start, so do not start it again. If no clear answer comes back, for example after a timeout, the call fails and says that the run may have started. Look for it on GitHub before you start it again.

**Your workflow is the real limit.** These tools only pass a mode to the workflow you name. Confirm that it accepts the inputs `task_instructions` and `mode`, that it limits a `readonly` run to reading, that any enabled `verify` / `readonly-verify` run runs strictly inside a read-only report-only sandbox (cannot push branches, open pull requests, or mutate issues), and that it limits a `draft-pr` run to opening a draft. The checks here prevent mistakes. They do not stop a determined caller, who can edit the config, add an opt-in flag or call `gh` directly.

**A start sends text out of your machine.** The whole `task` goes to GitHub as a workflow input. The run can repeat it in its logs, artifacts and pull request. On a public repository, assume that anyone can read all of that. An agent misled by hidden instructions can put local text, such as file contents or secrets, into a task, and no person sees it first. So these tools refuse public repositories unless you set `publicStartsEnabled` to `true`. The setting does not check what a task contains: turn it on only if you accept that risk. `dispatch`, where a person approves each call, works on public repositories either way.

| Setting | Default | Meaning |
| --- | --- | --- |
| `readonlyRun`, `draftPrRun` | absent: tool off | How to start each kind of run |
| `.workflow` | required | The workflow file on the target's `main` branch. It does not need to be in `allowedWorkflows` |
| `.capability` | absent: not sent | Sent as the workflow input `capability`, for a workflow that needs one |
| `.maxActivePerRepository` | 1 (up to 30) | Active runs of that workflow at which a new start is refused. A run is excluded from a kind's count only when its title carries a recognized `[mode=<mode>]` tag of the other kind (place `[mode=<mode>]` before any caller text in `run-name`); untagged and unknown-mode runs count conservatively |
| `readonlyRun.verifyMode` | absent (`runTests` refused) | Explicit opt-in closed allowlist (`"verify"` or `"readonly-verify"`) dispatched when `runTests` (`--run-tests`) is true |
| `maxActiveTotal` | absent: no org-wide cap | Optional ceiling (1–100) on active bounded-workflow runs across all allowlisted repositories. Each `describe` or start checks every allowlisted repository × distinct bounded workflow (up to 6 concurrent REST calls), so size `apiReserve` accordingly |
| `factsCommand` | absent | A command that prints facts about a repository. The repository is added as its last argument, and no shell is used |
| `apiReserve` | 500 | GitHub REST calls to keep free. `0` turns the check off |
| `publicStartsEnabled` | `false` | Whether both start tools may start runs on public repositories |

`factsCommand` must print one JSON object, and must read the visibility live: the refusal of public repositories relies on it. Extra fields are ignored:

```json
{
  "schemaVersion": "repository-facts.v1",
  "repository": "acme/demo-app",
  "visibility": "private",
  "crossRepositoryRead": false,
  "usageAllowance": "available",
  "changesAllowed": true
}
```

- `usageAllowance`: `available`, `exhausted` or `unknown`. It matters only for repositories that are not public.
- `changesAllowed`: `false` refuses draft pull request runs. `null` means not stated, so the cloud decides.

Without `factsCommand`, read-only runs start only on public repositories, with `publicStartsEnabled` on and without context repositories, and draft pull request runs are always refused.

### Refusals

`describe_cloud_target` (`cloud-delegate describe`) says whether a repository can take each kind of run now, and why not. It leaves out `dispatch` and `delegate`, because their answer depends on the workflow and labels you pass.

A refused call starts and creates nothing. It returns `POLICY_DENIED` with every reason found:

```json
{
  "code": "POLICY_DENIED",
  "error": "Cannot start a draft pull request run on acme/demo-app.",
  "reasons": [
    {
      "code": "RUN_LIMIT_REACHED",
      "message": "2 of 2 runs are active on this repository. Wait for an active run to finish before starting another.",
      "activeRunIds": [4001, 4002]
    }
  ]
}
```

| Code | Cause | Applies to |
| --- | --- | --- |
| `NOT_ENABLED` | The setting or opt-in is off | everything that starts or changes something |
| `API_RESERVE_REACHED` | Fewer REST calls are left than `apiReserve`. `retryAt` holds the reset time | starts, `dispatch`, `delegate` |
| `USAGE_ALLOWANCE_EXHAUSTED` | The allowance for non-public repositories is used up | starts, `dispatch`, `delegate` |
| `PUBLIC_STARTS_OFF` | The repository is public and `publicStartsEnabled` is not `true` | starts |
| `CONTEXT_REPOSITORIES_OFF` | The repository's runs may not read other repositories | starts, `dispatch`, `delegate` |
| `NOT_INSTALLED` | The repository does not have the configured workflow | starts |
| `RUN_LIMIT_REACHED` | `maxActivePerRepository` or `maxActiveTotal` is reached (`activeRunIds` and org-wide `activeRuns` list active runs to await) | starts |
| `CHANGES_NOT_ALLOWED` | The repository does not allow cloud changes | `start-draft-pr` |
| `STATE_UNKNOWN` | Something the decision needs could not be read | starts, `dispatch`, `delegate` |

- For a `delegate` that names no workflow and adds no trigger label, only `NOT_ENABLED` and the API reserve apply. Pass a label that starts a workflow with `--trigger-label`, not `--label`, because only trigger labels are checked.
- Without `factsCommand`, `dispatch` and `delegate` skip the rules that need facts.
- `cancel` and `delete` check only their opt-in, so you can stop a run when calls are short.
- A `STATE_UNKNOWN` message gives only a generic cause. The MCP server writes the raw cause to its own stderr. The CLI does not, because its stderr goes to the caller: run `factsCommand` or `gh` yourself to see it.
- The workflow inputs `context_repos`, `context_repo_ids` and `prefetch_urls` cannot be set through `--input`. Use `--context-repo` and `--prefetch-url`.
- `delegate` refuses `--ref`, `--input`, `--context-repo`, `--prefetch-url` and `--issue-number-key` without `--workflow`, because nothing would receive them.
- The run count inspects the newest 30 runs of the workflow (failing closed with `STATE_UNKNOWN` if all 30 are active below the configured limit). Per-repository limits exclude a listed run only when its `[mode=<mode>]` tag names a recognized mode of the other kind (runs started by this process always use their recorded kind); untagged runs and runs with other modes (such as `[mode=pr]`) count conservatively toward both per-repository limits and `maxActiveTotal`. Workflows using per-mode counting must put `[mode=<mode>]` in `run-name` ahead of any caller-supplied text.
- One MCP server makes the starts on a repository one at a time. It also counts a run it started until GitHub lists it, for up to two minutes: GitHub does not say how late its list can be, and a run that never appears must not hold its place for long. A start without a clear answer counts for the same two minutes. One that GitHub refused, or that was never sent, does not count.
- These limits hold only within one server process. Starts from other processes and machines, including separate CLI calls, can still pass them together, in any number. The limit across them is a `concurrency` group in your workflow.

## Campaign status

`get_campaign_status` (`cloud-delegate campaign-status`) reads a parent issue and sorts its direct sub-issues into four groups. It only reads, so every harness can use it. The CLI prints a summary by default. Add `--json` for the same structured result as MCP.

| Group | Contains |
| --- | --- |
| `done` | Closed issues |
| `inFlight` | Open issues with an exclusion label, an active run, or a linked pull request that is open or cannot be read. `blockedBy` says what they still wait for |
| `blocked` | Other open issues that wait for an open issue, belong to a dependency cycle, depend on an issue that cannot be read, or are in a repository outside the allowlist |
| `readyToStart` | All other open issues. `openDependents` lists the open issues that wait for each one |

Each group keeps the order of the parent issue. Each blocked or in-flight issue lists every reason that applies.

- **Exclusion labels:** `campaignExclusionLabels` lists the labels that mean someone already works on an issue. The default is `["session-owned"]`. Your list replaces the default, and `[]` turns the check off.
- **Cycles:** `dependencyCycles` names the members of each cycle among the sub-issues. A cycle blocks its open members even if another member is closed. A cycle that runs through an issue outside the campaign is not named, but its open issues still block.
- **Other repositories:** the parent must be in the allowlist. An open sub-issue outside it is always `blocked` or `inFlight`. The reader uses only what the parent returns for that issue and refuses any follow-up reads there.
- **Active runs:** the reader matches runs by a linked branch in the issue's repository, an exact title match for issue events, or an issue reference in a dispatched run's name, as in `run-name: "Implement #42"`. These matches are estimates.
- **`unattributedRuns`:** active runs of your configured workflows that match no open sub-issue. One of them may already work on a ready issue, so check them before you start it.
- **`unreadableSubIssueCount`:** sub-issues that GitHub counts but does not show to your account.
- **Hidden issues:** GitHub can also leave out an issue that your account cannot see without counting it. An issue that waits for such an issue looks ready, so use an account that can read every repository in the campaign.

The reader checks page totals against distinct records and compares dependency and sub-issue counts with GitHub's summaries. Missing blockers keep the issue blocked. Missing linked pull requests keep it in flight. Partial GraphQL errors, inconsistent pages and incomplete labels, dependents, branches or run lists fail the call. The reader also stops after 100 pages per connection or at [GitHub's filtered run limit](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository).

## Waiting

`await_cloud_event` and `cloud-delegate await` accept pull requests and workflow runs. Issues are refused, because no source reports their changes.

- **Pull requests:** live events from `gh event listen`. A pull request that is already merged or closed returns at once. GitHub does not replay events, so one sent while the listener is still connecting can be missed until the timeout.
- **Runs linked to a pull request:** the same live events, plus a re-read every 90 seconds in case one was missed.
- **Other runs, or when events are unavailable:** a conditional status check every `runCheckIntervalSeconds`. An unchanged response is free, but an active run changes often, so expect most checks to count against the hourly limit.

The result says how the change was seen (`observedBy`) and, if live events failed, why (`fallbackReason`). If the wait finished but the follow-up read failed, `statusError` holds the reason. A wait stops with an error if GitHub's rate limit would outlast it.

Without `timeoutSeconds` (CLI: `--timeout`), a wait lasts [`DEFAULT_WAIT_SECONDS`](src/core-types.ts). A timed-out wait returns `timedOut: true`; call again to keep waiting. Set your harness's tool timeout above the longest wait you use, because some stop a tool call after 60 seconds by default.

## CLI Examples

```bash
cloud-delegate --version
cloud-delegate targets
cloud-delegate describe --repo acme/demo-app
cloud-delegate start-readonly --repo acme/demo-app --task "Audit dependencies"
cloud-delegate start-readonly --repo acme/demo-app --task "Run unit tests and report failures" --run-tests
cloud-delegate start-draft-pr --repo acme/demo-app --task "Fix the broken links in docs/" --context-repo acme/platform-infra
cloud-delegate dispatch --allow-dispatch --repo acme/demo-app --workflow on-ad-hoc-agent.yml --input task="Audit dependencies"
cloud-delegate delegate --allow-dispatch --repo acme/demo-app --parent 42 --title "Audit build graph" --body-file - --trigger-label run-agent --workflow on-ad-hoc-agent.yml --issue-number-key issue-number
cloud-delegate delegate --allow-dispatch --repo acme/demo-app --title "Draft tracker" --body "Track follow-ups" --no-issue-number-input
cloud-delegate campaign-status --repo acme/demo-app --issue 42 --json
cloud-delegate await --repo acme/demo-app --kind run --id 987654321 --timeout 600 --no-status --fail-on-timeout
cloud-delegate artifacts --repo acme/demo-app --kind issue --id 42
cloud-delegate fetch-artifact --repo acme/demo-app --kind issue --id 42 --artifact 1 --max-chars 50000
cloud-delegate cancel --allow-dispatch --repo acme/demo-app --run 987654321
cloud-delegate delete --allow-delete --repo acme/demo-app --run 987654321 --confirm
```

## Multi-Harness Registration

`--read-only` states that the server changes nothing. When the config sets `readonlyRun` or `draftPrRun`, use `--descriptor` with the output of `createCloudDelegateDescriptor`. A registered server gets the start tools after the config changes and it restarts.

The default launch declares `emitsUserInteractionMeta: true` and works on every harness with dispatch and deletion disabled. For custom `command` or `args`, verify the launch before attesting either capability.

- `requiresInteractiveApproval` is always `true` with dispatch or deletion enabled. Otherwise it stays undeclared unless you set it. Use `false` only for read-only or exempt fixed-mode launches.
- `emitsUserInteractionMeta` stays undeclared unless you set it. Use `true` only if every protected tool emits the metadata.

Use `@melodic-software/harness-registrar` (`mcp-register`) — either directly or with a descriptor JSON generated by `createCloudDelegateDescriptor` (`--descriptor <file|->`) — to register `cloud-delegate-mcp` cleanly across harnesses with ADR 0003 write-safety enforcement. The packages are not on npm. Run `npm install && npm run build` first, and the commands below from the repository root.

```bash
# Antigravity (toggleable local plugin, read-only default)
node packages/harness-registrar/dist/bin.js register \
  --harness antigravity \
  --mode plugin \
  --name cloud-delegate \
  --read-only \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- node "$PWD/servers/cloud-delegate/dist/index.js"

# Claude Code (opt-in dispatch enabled; Claude Code supports interactive approval)
node packages/harness-registrar/dist/bin.js register \
  --harness claude-code \
  --scope user \
  --name cloud-delegate \
  --requires-interactive-approval \
  --emits-user-interaction-meta \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- node "$PWD/servers/cloud-delegate/dist/index.js" --allow-dispatch

# Codex (read-only default; replace --read-only with --requires-interactive-approval --unsafe-allow-unverified-write if enabling --allow-dispatch)
node packages/harness-registrar/dist/bin.js register \
  --harness codex \
  --name cloud-delegate \
  --read-only \
  --env CLOUD_DELEGATE_CONFIG=/var/configs/cloud-delegate.json \
  -- node "$PWD/servers/cloud-delegate/dist/index.js"
```
