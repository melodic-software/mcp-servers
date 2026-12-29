# `@melodic-software/host-inspect-mcp`

Vendor-agnostic, pull-on-demand, strictly read-only MCP server for inspecting local, SSH-reachable, and WSL-interop host health, redacted active processes, Git workspaces, and host hygiene with zero idle overhead on remote machines.

## Tools

| Tool | Purpose |
| --- | --- |
| `host_inspect_list_targets` | Lists configured targets (or implicit `local`) with optional live SSH / WSL-interop reachability check (`checkReachability: true`). |
| `host_inspect_get_health` | Returns OS, kernel, uptime, load/CPU, memory, disk usage, and battery/AC status when present. Omit `target` to query all configured hosts concurrently with fail-soft offline reporting. |
| `host_inspect_get_active_processes` | Returns top active processes (`pid`, `name`, `cpuPercent`, `memoryMb`, `elapsed`) sorted by `cpu` or `memory` with optional name `filter` and `limit`. Strictly omits raw command-line arguments and environment variables. |
| `host_inspect_get_git_workspaces` | Scans configured `reposRoot` and `worktreeRoots` across Linux, macOS, and Windows targets using read-only `git status --porcelain=v2 --branch` and `for-each-ref` (zero network fetches) to surface dirty repos, non-default branches, ahead/behind counts, `goneBranchCount` (non-worktree local branches with `[gone]` upstream on canonical repos), and linked worktrees. With `includeDirtyPaths: true` (default `false`), each inspected repository also reports `dirtyPaths` (repo-relative, git status order, never contents or diffs; renames report the new path, untracked directories end in `/`) capped at `maxDirtyPaths` (default `25`, max `100`), plus `dirtyPathsTruncated`. |
| `host_inspect_get_hygiene` | Pull-on-demand host hygiene summary across configured targets (omit `target` to query all concurrently). On Linux/WSL: systemd user timers, failed user units, and recent 24-hour user journal error count (1 line per entry via `journalctl --user -o json --output-fields=PRIORITY`, capped at 1000 with `recentFailureCapped: true`; fail-soft when the user bus is unavailable), scoped by optional `systemdUnitTypes` (subset of `["service", "timer", "socket", "path", "scope"]`, deduplicated in canonical order, default `["service", "timer"]` so ephemeral session scopes and unattributed interactive stderr noise are excluded unless explicitly requested; reported back as `systemdUser.unitTypes`), plus stale `[gone]` local branches under `reposRoot`. On Windows: WSL/Docker VHDX files (`label`, `fileName`, `sizeGb`, `sparse`), Scheduled Tasks summary (optional `taskAuthor` filter passed safely as UTF-8 Base64 and `includeHealthyTasks`, default `false`, excluding `0` and informational `SCHED_S_*` codes `267008`/`267009`/`267010`/`267011` and never reading task action arguments), and stale `[gone]` local branches under `reposRoot` with fail-soft `safe.directory` / access-denied accounting. |

## Configuration

The server resolves its target allowlist in order:

1. Explicit `HOST_INSPECT_CONFIG` environment variable path
2. `~/.config/host-inspect/targets.json`
3. Implicit single `local` target when no config file exists

Supported transports:

- `local`: Inspects the current host directly.
- `ssh`: Inspects a remote host over non-interactive SSH (`BatchMode=yes`). Requires `sshHost`.
- `wsl-interop`: Inspects the Windows host directly from a Linux WSL environment by invoking `pwsh.exe` (falling back to `powershell.exe` when `powershellCommand` is not pinned) without SSH. Always targets `os: "windows"`.
- `wsl-exec`: Inspects a local Linux WSL distribution from a native Windows host by invoking `wsl.exe -d <wslDistro> --exec sh -lc <cmd>` with `WSL_UTF8=1` and zero SSH self-loop. Requires `wslDistro` (`[A-Za-z0-9._-]+`), optionally overrides `wslCommand` (default `wsl.exe`), and always targets `os: "linux"`.

Optional `powershellCommand` (top-level or per-target) overrides the PowerShell executable name/path used for Windows targets (e.g. `pwsh`, `pwsh.exe`, `powershell`).

Optional target fields for elevated/cross-user remote Windows SSH accounts:

- `vhdxSearchRoots` (Windows targets only, up to 16 absolute Windows paths): Additional directories searched (max depth 3, skipping reparse points/symlinks, deduplicated by resolved path, passed safely as UTF-8 Base64 JSON) for `*.vhdx` files when an SSH admin account has a different `%LOCALAPPDATA%` / `HKCU:\...\Lxss` than the interactive console user.
- `allowCrossUserGitRepos` (boolean, default `false`): Opt-in support for inspecting Git repos owned by another local user. Before invoking `git`, the server validates each repo's plain `.git/config` (and linked worktree `commondir`/`config.worktree`, rejecting symlinks/reparse points, `.git/commondir` on main repos, UNC/device `gitdir:` paths, backslash-newline continuations, `..` traversal, `objects/info/alternates`, linked reftable worktrees, non-allowlisted `extensions.refstorage`/`extensions.objectformat` values, and execution/include/path-redirect directives), synthesizes an allowlisted config copy inside a private temp `GIT_DIR` owned by the inspecting account (`0700` on POSIX; explicit inheritance-disabled current-user/SYSTEM-only DACL on Windows, preventing TOCTOU config swaps), and runs `git` with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` (`NUL` on Windows), and `-c safe.directory=<exact-repo-realpath>` (never `*`).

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
      "name": "workstation-win",
      "label": "Workstation (Windows host)",
      "transport": "wsl-interop",
      "os": "windows",
      "reposRoot": "X:\\workspace",
      "worktreeRoots": ["X:\\worktrees"]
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

## CLI (`host-inspect-cli`)

The package also ships a read-only JSON CLI (`host-inspect-cli`, backed by the same `probeGitWorkspaces` engine as the MCP server) for standalone use and external workspace-probe integrations such as `preflight.workspace-probe.v1`:

```bash
host-inspect-cli targets [--config <path>]
host-inspect-cli workspaces [--format preflight-v1|json] [--target <name>] \
  [--repo-slug <owner/repo>] [--include-clean] [--max-repos <n>] [--timeout-ms <ms>]
```

- `--format preflight-v1` (default) emits `{ schemaVersion: "preflight.workspace-probe.v1", workspaces, failures }` and exits `0` even when individual targets are offline or capped (`--max-repos`), recording degraded targets in `failures[]`.
- `--format json` emits raw per-target `GitWorkspacesResult` objects (filtering by `--repo-slug` when set and exposing `omittedUnderivableCount` if any workspaces could not be matched).

## Security Model

- **Zero arbitrary shell execution**: Only fixed read-only host and Git probes run.
- **Explicit target allowlist**: SSH connections are only opened to targets declared in config; `sshHost` values starting with `-` or containing shell metacharacters are rejected, and `powershellCommand` rejects whitespace and shell metacharacters.
- **Redacted process and task inspection**: Process lists never read or return command-line arguments (`argv`) or environment variables, and Scheduled Task summaries never read task action commands or arguments.
- **Read-only Git safety**: Workspace and hygiene scans set `GIT_NO_LAZY_FETCH=1`, disable `core.fsmonitor`, skip repos defining repo-local `filter.*` or `lfs.extension.*` hooks, perform zero network fetches, and fail soft on `safe.directory` ownership errors. When `allowCrossUserGitRepos: true` is explicitly configured, plain-text `.git/config` validation (rejecting symlinks, `..` traversal, and execution/include directives) runs before any `git` call, and `safe.directory` is scoped strictly to each validated repo path (never `*`). Note on Windows: scanning untrusted cross-user working trees carries a residual Git exposure if nested `.git` pointer files inside subdirectories target a UNC path during `git status`; key-based SSH logons hold no reusable SMB credentials, and operators inspecting untrusted cross-user Windows repos should restrict outbound SMB (TCP 445) from the inspecting host.
- **Zero idle overhead**: No remote daemon or background poller is installed; queries run strictly on demand with bounded timeouts (`BatchMode=yes`).

## Registration

`createHostInspectDescriptor` sets `requiresInteractiveApproval: false` for the bundled read-only launch. Custom `command` or `args` leave both `requiresInteractiveApproval` and `emitsUserInteractionMeta` undeclared unless you attest them explicitly. Verify the custom launch is read-only before claiming the exemption.

Register as a toggleable plugin (recommended for Antigravity) or stdio server via `@melodic-software/harness-registrar`. The packages are not on npm. Run `npm install && npm run build` first, and the commands below from the repository root.

```bash
node packages/harness-registrar/dist/bin.js register \
  --harness antigravity \
  --mode plugin \
  --name host-inspect \
  --read-only \
  -- node "$PWD/servers/host-inspect/dist/index.js"
```
