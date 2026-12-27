---
name: host-inspect
description: "Read-only, pull-on-demand host health, redacted process, Git workspace, and host hygiene inspection across local, SSH, and WSL-interop targets."
---

# Host Inspect Workflow and Safety

Use this guide when inspecting machine health, active processes, Git
workspaces, or host hygiene across local, SSH-reachable, and WSL-interop hosts
with `host-inspect-mcp`.

## Pull-On-Demand Design

- Every tool runs strictly on demand with zero background polling and zero
  resident daemons on remote hosts.
- When no target config file is present, the server falls back to inspecting
  the local host (`local`).
- To inspect remote machines over SSH or a Windows host from WSL via
  `wsl-interop`, configure an allowlist file at `HOST_INSPECT_CONFIG` (or the
  default `~/.config/host-inspect/targets.json`).

## Recommended Sequence

1. **Discover targets first**: Call `host_inspect_list_targets` to see configured target
   names, transports (`local`, `ssh`, `wsl-interop`), and operating systems.
   Pass `checkReachability: true` only when you need a live reachability probe.
2. **Check fleet health**: Call `host_inspect_get_health` with no `target` to query all
   configured hosts concurrently; offline or sleeping machines fail soft with
   `{ online: false, error }` without blocking reachable hosts.
3. **Inspect active work and hygiene**:
   - Call `host_inspect_get_active_processes` (optionally with `filter`, `sortBy`, and
     `limit`) to see top CPU or memory consumers.
   - Call `host_inspect_get_git_workspaces` (default `includeClean: false`) to find dirty
     repositories, non-default branches, unpushed commits, stale `[gone]`
     branches (`goneBranchCount`), and active linked worktrees without
     performing any Git network fetch.
   - Call `host_inspect_get_hygiene` (optionally with `target`, `systemdUnitTypes`,
     `taskAuthor`, and `includeHealthyTasks`) to check Linux systemd user
     timers/failed units/journal errors (defaulting to `["service", "timer"]`),
     Windows WSL/Docker VHDX sizes and sparse status, Windows Scheduled Tasks,
     and stale `[gone]` local branch sprawl across configured `reposRoot`.

## Security and Privacy Guarantees

- Only fixed, read-only host and Git probes are executed. Arbitrary shell
  commands are never accepted or executed.
- Process listings strictly redact command-line arguments and environment
  variables, returning only PID, executable name, CPU percentage, memory usage,
  and elapsed time; Windows Scheduled Task summaries omit task action commands
  and arguments.
- Remote SSH probes always run non-interactively (`BatchMode=yes`) with bounded
  connect and command timeouts against targets explicitly declared in the
  configuration file.
