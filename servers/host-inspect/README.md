# `@melodic-software/host-inspect-mcp`

Vendor-agnostic, pull-on-demand, strictly read-only MCP server for inspecting local and SSH-reachable host health, redacted active processes, and Git workspaces with zero idle overhead on remote machines.

## Tools

| Tool | Purpose |
| --- | --- |
| `list_targets` | Lists configured targets (or implicit `local`) with optional live SSH reachability check (`checkReachability: true`). |
| `get_host_health` | Returns OS, kernel, uptime, load/CPU, memory, disk usage, and battery/AC status when present. Omit `target` to query all configured hosts concurrently with fail-soft offline reporting. |
| `get_active_processes` | Returns top active processes (`pid`, `name`, `cpuPercent`, `memoryMb`, `elapsed`) sorted by `cpu` or `memory` with optional name `filter` and `limit`. Strictly omits raw command-line arguments and environment variables. |
| `get_git_workspaces` | Scans configured `reposRoot` and `worktreeRoots` using read-only `git status --porcelain=v2 --branch` (zero network fetches) to surface dirty repos, non-default branches, ahead/behind counts, and linked worktrees. |

## Configuration

The server resolves its target allowlist in order:

1. Explicit `HOST_INSPECT_CONFIG` environment variable path
2. `~/.config/host-inspect/targets.json`
3. Implicit single `local` target when no config file exists

Example `targets.json`:

```json
{
  "sshCommand": "ssh",
  "defaultTimeoutMs": 8000,
  "targets": [
    {
      "name": "workstation-local",
      "label": "Workstation",
      "transport": "local",
      "os": "linux",
      "reposRoot": "/srv/repos",
      "worktreeRoots": ["/srv/worktrees"]
    },
    {
      "name": "dev-laptop-linux",
      "label": "Laptop (Linux)",
      "transport": "ssh",
      "sshHost": "dev-laptop-linux",
      "os": "linux",
      "reposRoot": "/srv/repos",
      "worktreeRoots": ["/srv/worktrees"]
    },
    {
      "name": "dev-laptop-win",
      "label": "Laptop (Windows)",
      "transport": "ssh",
      "sshHost": "dev-laptop-win",
      "os": "windows"
    }
  ]
}
```

## Security Model

- **Zero arbitrary shell execution**: Only fixed read-only host and Git probes run.
- **Explicit target allowlist**: SSH connections are only opened to targets declared in config; `sshHost` values starting with `-` or containing shell metacharacters are rejected.
- **Redacted process inspection**: Process lists never read or return command-line arguments (`argv`) or environment variables.
- **Zero idle overhead**: No remote daemon or background poller is installed; queries run strictly on demand with bounded timeouts (`BatchMode=yes`).

## Registration

Register as a toggleable plugin (recommended for Antigravity) or stdio server via `@melodic-software/harness-registrar`:

```bash
mcp-register register \
  --harness antigravity \
  --mode plugin \
  --name host-inspect \
  -- npx -y @melodic-software/host-inspect-mcp
```
