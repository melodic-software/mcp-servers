# Fail closed when registering remote writes on harnesses without verified approval

First-party servers here (`sql-server`, `miro`, and `cloud-delegate`) can mutate remote databases, boards, or cloud workflows, where unattended writes risk data loss. Because an MCP server cannot verify that its host prompted a person before calling a tool, mutating tools declare `_meta["anthropic/requiresUserInteraction"]` and `packages/harness-registrar` refuses remote-write registrations on unverified harnesses unless the caller passes an explicit override. Today only [Claude Code](https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool) is verified to enforce that prompt on every call.

## Starting a run in a fixed mode

Per-call approval covers tools that can change code, issues, pull requests, data or existing runs. A tool that only starts remote work is exempt when all of these hold:

- The server fixes the mode as read-only or as draft pull request, and neither the caller nor the configuration can change it. A draft cannot merge until someone marks it ready.
- One shared policy can refuse the start for every adapter. A draft pull request run also needs readable repository facts, none of which refuse it.
- The run can read only context repositories that the operator listed.
- The target is not public, or the operator turned on starts on public repositories.
- The operator has configured a remote workflow that itself limits each mode.

The last condition is what truly limits a run. The others are local guardrails: they prevent mistakes and do not stop a determined caller, who can edit the configuration or call the remote API directly.

The remaining risk is disclosure. A start sends the whole task text to the remote service, and the run can repeat it in logs, artifacts and a pull request. On a public repository, assume that anyone can read them. An agent misled by prompt injection can put local text into a task, and no person sees it before it leaves. Starts on public repositories are therefore off by default. Turning them on accepts that risk, because nothing checks what a task contains. On other repositories, the people who can read the repository can read the same text.

Such a tool still reports `readOnlyHint: false`, because it creates a run and uses quota. Tools that dispatch arbitrary workflows, create issues, add labels, cancel or delete keep per-call approval, and `requiresInteractiveApproval` stays tied to them.

## Considered options

- **Register everywhere and warn in documentation:** a harness ignoring the flag silently mutates remote state without confirmation.
- **Vary `tools/list` per connected harness:** the [MCP specification](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#capabilities) forbids connection-dependent tool lists, and hiding a tool from discovery does not enforce access control.
- **Gate writes on `clientInfo.name` inside the server:** clients self-report that string, making it at most an optional heuristic, never a security boundary.

## Consequences

- Read-only registrations, registrations whose only added tools start a run in a fixed mode, and local-only SQL Server write registrations work across every harness; verifying another harness requires proof of unskippable per-call approval.
- Revisit this boundary when MCP 2026-07-28 Elicitation or host controls such as Codex `approval_mode` achieve verified per-call enforcement.
