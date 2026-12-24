import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

import type { TargetConfig } from "../config.ts";
import {
  type ExecPort,
  encodePowerShellCommand,
  formatExecError,
  nodeExecPort,
  runSshProbe,
} from "../exec.ts";

export interface GitWorkspaceSummary {
  readonly path: string;
  readonly branch: string;
  readonly upstream?: string | undefined;
  readonly ahead: number;
  readonly behind: number;
  readonly dirtyCount: number;
  readonly isDetached: boolean;
  readonly isWorktree: boolean;
}

export interface GitWorkspacesResult {
  readonly target: string;
  readonly online: boolean;
  readonly durationMs: number;
  readonly error?: string | undefined;
  readonly scannedCount: number;
  readonly workspaces: readonly GitWorkspaceSummary[];
}

export interface ProbeWorkspacesOptions {
  readonly exec?: ExecPort | undefined;
  readonly includeClean?: boolean | undefined;
  readonly maxRepos?: number | undefined;
}

const DEFAULT_BRANCHES = new Set(["main", "master"]);
const MAX_SCAN_DEPTH = 4;
const LOCAL_GIT_CONCURRENCY = 8;
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "bin",
  "obj",
  "target",
  ".work",
  ".venv",
  "__pycache__",
]);

function isInterestingWorkspace(ws: GitWorkspaceSummary): boolean {
  return (
    ws.dirtyCount > 0 ||
    ws.ahead > 0 ||
    ws.behind > 0 ||
    ws.isDetached ||
    ws.isWorktree ||
    !DEFAULT_BRANCHES.has(ws.branch)
  );
}

function parsePorcelainBlock(
  repoPath: string,
  isWorktree: boolean,
  lines: readonly string[],
): GitWorkspaceSummary {
  let branch = "(unknown)";
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  let dirtyCount = 0;
  let isDetached = false;

  for (const line of lines) {
    if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
      if (branch === "(detached)") {
        isDetached = true;
      }
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match !== null) {
        ahead = Number(match[1]) || 0;
        behind = Number(match[2]) || 0;
      }
    } else if (!line.startsWith("#") && line.trim() !== "") {
      dirtyCount += 1;
    }
  }

  return {
    path: repoPath,
    branch,
    ...(upstream === undefined ? {} : { upstream }),
    ahead,
    behind,
    dirtyCount,
    isDetached,
    isWorktree,
  };
}

export function parseRemoteWorkspaceBlocks(stdout: string): GitWorkspaceSummary[] {
  const blocks = stdout.split("===REPO===").slice(1);
  const results: GitWorkspaceSummary[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l !== "");
    let repoPath = "";
    let isWorktree = false;
    const statusLines: string[] = [];

    for (const line of lines) {
      if (line.startsWith("PATH=")) {
        repoPath = line.slice("PATH=".length);
      } else if (line.startsWith("IS_WORKTREE=")) {
        isWorktree = line.slice("IS_WORKTREE=".length).trim() === "1";
      } else {
        statusLines.push(line);
      }
    }

    if (repoPath !== "") {
      results.push(parsePorcelainBlock(repoPath, isWorktree, statusLines));
    }
  }

  return results;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function buildPosixWorkspaceScript(maxRepos: number): string {
  const innerProbe = [
    'd="$1"',
    "wt=0",
    '[ -f "$d/.git" ] && wt=1',
    'out="$(git --no-optional-locks -C "$d" status --porcelain=v2 --branch 2>/dev/null || true)"',
    'printf "===REPO===\\nPATH=%s\\nIS_WORKTREE=%s\\n%s\\n" "$d" "$wt" "$out"',
  ].join("; ");

  return [
    "walk() {",
    '  local d="$1" depth="$2" child',
    '  if [ -e "$d/.git" ]; then printf "%s\\n" "$d"; return; fi',
    '  [ "$depth" -ge 3 ] && return',
    '  for child in "$d"/*; do',
    '    [ -d "$child" ] || continue',
    '    case "$child" in */node_modules|*/dist|*/bin|*/obj|*/target|*/.work|*/.venv|*/__pycache__) continue ;; esac',
    '    walk "$child" $((depth + 1))',
    "  done",
    "}",
    'for root in "$@"; do',
    '  [ -d "$root" ] && walk "$root" 0',
    `done | sort -u | head -n ${maxRepos} | xargs -P 8 -r -I{} sh -c ${shellSingleQuote(innerProbe)} _ {}`,
  ].join("\n");
}

function buildPosixWorkspaceCommand(
  roots: readonly string[],
  maxRepos: number,
  osName: TargetConfig["os"],
): string {
  const b64 = Buffer.from(buildPosixWorkspaceScript(maxRepos), "utf8").toString("base64");
  const decodeFlag = osName === "darwin" ? "-D" : "-d";
  const quotedRoots = roots.map(shellSingleQuote).join(" ");
  return `printf %s ${b64} | base64 ${decodeFlag} | sh -s -- ${quotedRoots}`;
}

function buildWindowsWorkspaceScript(roots: readonly string[]): string {
  const jsonRoots = JSON.stringify(roots);
  return `
$ProgressPreference = 'SilentlyContinue'
$roots = ${jsonRoots} | ConvertFrom-Json
foreach ($root in $roots) {
  if (-not (Test-Path -LiteralPath $root)) { continue }
  Get-ChildItem -LiteralPath $root -Force -Recurse -Depth 4 -Filter ".git" -ErrorAction SilentlyContinue | ForEach-Object {
    $d = $_.Directory.FullName
    $wt = if ($_.PSIsContainer) { "0" } else { "1" }
    Write-Output "===REPO==="
    Write-Output ("PATH=" + $d)
    Write-Output ("IS_WORKTREE=" + $wt)
    & git --no-optional-locks -C $d status --porcelain=v2 --branch 2>$null
  }
}
`.trim();
}

async function discoverLocalGitDirs(
  dir: string,
  depth: number,
  out: Array<{ readonly path: string; readonly isWorktree: boolean }>,
  limit: number,
): Promise<void> {
  if (out.length >= limit || depth > MAX_SCAN_DEPTH) return;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  const gitEntry = entries.find((entry) => entry.name === ".git");
  if (gitEntry !== undefined) {
    let isWorktree = gitEntry.isFile();
    if (!isWorktree && !gitEntry.isDirectory()) {
      try {
        const stats = await lstat(join(dir, ".git"));
        isWorktree = stats.isFile();
      } catch {
        isWorktree = false;
      }
    }
    out.push({ path: dir, isWorktree });
    return;
  }

  for (const entry of entries) {
    if (out.length >= limit) return;
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue;
    await discoverLocalGitDirs(join(dir, entry.name), depth + 1, out, limit);
  }
}

function collectRoots(target: TargetConfig): string[] {
  const roots: string[] = [];
  if (target.reposRoot !== undefined) roots.push(target.reposRoot);
  for (const wt of target.worktreeRoots) {
    if (!roots.includes(wt)) roots.push(wt);
  }
  return roots;
}

export async function probeGitWorkspaces(
  target: TargetConfig,
  options: ProbeWorkspacesOptions = {},
): Promise<GitWorkspacesResult> {
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();
  const roots = collectRoots(target);
  const maxRepos = Math.max(1, Math.min(500, options.maxRepos ?? 100));

  if (roots.length === 0) {
    return {
      target: target.name,
      online: true,
      durationMs: Date.now() - startedAt,
      scannedCount: 0,
      workspaces: [],
    };
  }

  if (target.transport === "local") {
    const discovered: Array<{ readonly path: string; readonly isWorktree: boolean }> = [];
    for (const root of roots) {
      await discoverLocalGitDirs(root, 0, discovered, maxRepos);
    }

    const all: GitWorkspaceSummary[] = [];
    let cursor = 0;
    const workerCount = Math.min(LOCAL_GIT_CONCURRENCY, discovered.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < discovered.length) {
        const index = cursor;
        cursor += 1;
        const item = discovered[index];
        if (item === undefined) continue;
        const res = await exec.execFile(
          "git",
          ["--no-optional-locks", "-C", item.path, "status", "--porcelain=v2", "--branch"],
          {
            timeoutMs: Math.min(4000, target.timeoutMs),
          },
        );
        if (res.exitCode !== 0) continue;
        all.push(parsePorcelainBlock(item.path, item.isWorktree, res.stdout.split(/\r?\n/)));
      }
    });
    await Promise.all(workers);
    all.sort((a, b) => a.path.localeCompare(b.path));

    const workspaces = options.includeClean ? all : all.filter(isInterestingWorkspace);
    return {
      target: target.name,
      online: true,
      durationMs: Date.now() - startedAt,
      scannedCount: all.length,
      workspaces,
    };
  }

  const remoteCmd =
    target.os === "windows"
      ? `powershell -NoProfile -NonInteractive -InputFormat None -EncodedCommand ${encodePowerShellCommand(buildWindowsWorkspaceScript(roots))}`
      : buildPosixWorkspaceCommand(roots, maxRepos, target.os);

  const res = await runSshProbe(exec, target, remoteCmd);
  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.exitCode !== 0) {
    return {
      target: target.name,
      online: false,
      durationMs,
      error: formatExecError(res),
      scannedCount: 0,
      workspaces: [],
    };
  }

  const all = parseRemoteWorkspaceBlocks(res.stdout).slice(0, maxRepos);
  const workspaces = options.includeClean ? all : all.filter(isInterestingWorkspace);
  return {
    target: target.name,
    online: true,
    durationMs,
    scannedCount: all.length,
    workspaces,
  };
}
