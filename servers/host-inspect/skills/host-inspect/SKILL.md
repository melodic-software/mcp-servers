---
name: host-inspect
description: "Read-only, pull-on-demand host health, redacted process, Git workspace, and host hygiene inspection across local, SSH, and WSL-interop targets."
---

# Host inspection

Keep inspection strictly on demand, with zero background polling and no resident
daemons on remote hosts.

## Choose a probe

1. Call `host_inspect_list_targets` first. Confirm the intended host, transport
   and operating system. Request a live reachability check only when needed.
   If a remote host is missing, check the allowlist file named by
   `HOST_INSPECT_CONFIG`. If the variable is unset, check
   `~/.config/host-inspect/targets.json`. If both are absent, the server lists
   only the local host. Never substitute it for a missing target.
2. Use `host_inspect_get_health` for a snapshot. Omit the target for a fleet
   check. Report offline or sleeping hosts separately and continue with reachable ones.
3. Follow up only where needed.
   - Use `host_inspect_get_active_processes` to identify CPU or memory pressure.
   - Check `host_inspect_get_git_workspaces` for dirty trees, unpushed commits,
     non-default branches, stale upstreams and linked worktrees. No Git network
     fetch occurs, so remote state may have changed.
   - Use `host_inspect_get_hygiene` for stale branches, Linux user timers,
     failed units and journal errors, or Windows scheduled tasks and WSL or
     Docker virtual disk growth and sparse status.

## Protect hosts and private data

- Use only fixed, read-only host and Git probes. Never run arbitrary shell commands.
- Restrict SSH to explicitly configured targets. Keep it non-interactive with
  bounded connection and command timeouts.
- Report only process IDs, executable names, CPU and memory use and elapsed
  time. Keep arguments and environment variables redacted. Omit scheduled task
  action commands and arguments.
