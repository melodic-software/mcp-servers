---
name: host-inspect
description: "Read-only, pull-on-demand host health, redacted process, and Git workspace inspection across local and SSH-reachable machines."
---

# Host Inspect Workflow and Safety

Use this guide when inspecting machine health, active processes, or Git
workspaces across local and SSH-reachable hosts with `host-inspect-mcp`.

## Pull-On-Demand Design

- Every tool runs strictly on demand with zero background polling and zero
  resident daemons on remote hosts.
- When no target config file is present, the server falls back to inspecting
  the local host (`local`).
- To inspect remote machines over SSH, configure an allowlist file at
  `HOST_INSPECT_CONFIG` (or the default `~/.config/host-inspect/targets.json`).

## Recommended Sequence

1. **Discover targets first**: Call `list_targets` to see configured target
   names, transports, and operating systems. Pass `checkReachability: true`
   only when you need a live SSH reachability probe.
2. **Check fleet health**: Call `get_host_health` with no `target` to query all
   configured hosts concurrently; offline or sleeping machines fail soft with
   `{ online: false, error }` without blocking reachable hosts.
3. **Inspect active work**:
   - Call `get_active_processes` (optionally with `filter`, `sortBy`, and
     `limit`) to see top CPU or memory consumers.
   - Call `get_git_workspaces` (default `includeClean: false`) to find dirty
     repositories, non-default branches, unpushed commits, and active linked
     worktrees without performing any Git network fetch.

## Security and Privacy Guarantees

- Only fixed, read-only host and Git probes are executed. Arbitrary shell
  commands are never accepted or executed.
- Process listings strictly redact command-line arguments and environment
  variables, returning only PID, executable name, CPU percentage, memory usage,
  and elapsed time.
- Remote SSH probes always run non-interactively (`BatchMode=yes`) with bounded
  connect and command timeouts against targets explicitly declared in the
  configuration file.
