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

interface GitWorkspaceSummary {
  readonly path: string;
  readonly branch: string;
  readonly upstream?: string | undefined;
  readonly ahead: number;
  readonly behind: number;
  readonly dirtyCount: number;
  readonly isDetached: boolean;
  readonly isWorktree: boolean;
  readonly skippedReason?: string | undefined;
  readonly error?: string | undefined;
}

export interface GitWorkspacesResult {
  readonly target: string;
  readonly online: boolean;
  readonly durationMs: number;
  readonly error?: string | undefined;
  readonly scannedCount: number;
  readonly failedCount: number;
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
const FILTER_HOOK_PATTERN = /^filter\.[^.]+\.(clean|process)=/m;
const FILTER_SKIP_REASON =
  "Repository defines custom Git filter hooks (filter.*.clean or filter.*.process); skipped for read-only safety.";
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
    ws.error !== undefined ||
    ws.skippedReason !== undefined ||
    ws.dirtyCount > 0 ||
    ws.ahead > 0 ||
    ws.behind > 0 ||
    ws.isDetached ||
    ws.isWorktree ||
    !DEFAULT_BRANCHES.has(ws.branch)
  );
}

function parseAheadBehind(line: string): readonly [number, number] | undefined {
  const match = /\+(\d+)\s+-(\d+)/.exec(line);
  if (match === null) return undefined;
  return [Number(match[1]) || 0, Number(match[2]) || 0];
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

  for (const line of lines) {
    if (line.startsWith("# branch.head ")) {
      branch = line.slice("# branch.head ".length).trim();
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const ab = parseAheadBehind(line);
      if (ab !== undefined) [ahead, behind] = ab;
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
    isDetached: branch === "(detached)",
    isWorktree,
  };
}

function parseSummaryLine(line: string): GitWorkspaceSummary | undefined {
  const parts = line.split("\t");
  if (parts.length < 10 || parts[0] !== "===REPO===") return undefined;
  const repoPath = parts[1] ?? "";
  if (repoPath === "") return undefined;

  const isWorktree = parts[2] === "1";
  const statusKind = parts[3] ?? "ok";
  if (statusKind === "filter") {
    return {
      path: repoPath,
      branch: "(skipped)",
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      isDetached: false,
      isWorktree,
      skippedReason: FILTER_SKIP_REASON,
    };
  }
  if (statusKind !== "ok") {
    return {
      path: repoPath,
      branch: "(error)",
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      isDetached: false,
      isWorktree,
      error: `git status failed (${statusKind})`,
    };
  }

  const branch = parts[4] || "(unknown)";
  const upstream = parts[5] || undefined;
  const ahead = Number(parts[6]) || 0;
  const behind = Number(parts[7]) || 0;
  const dirtyCount = Number(parts[8]) || 0;
  return {
    path: repoPath,
    branch,
    ...(upstream === undefined ? {} : { upstream }),
    ahead,
    behind,
    dirtyCount,
    isDetached: branch === "(detached)",
    isWorktree,
  };
}

function parseRemoteWorkspaceSummaries(stdout: string): GitWorkspaceSummary[] {
  const results: GitWorkspaceSummary[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("===REPO===\t")) continue;
    const summary = parseSummaryLine(line);
    if (summary !== undefined) {
      results.push(summary);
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
    'cfg="$(GIT_NO_LAZY_FETCH=1 git --no-optional-locks -C "$d" config --list --includes 2>/dev/null || true)"',
    'if printf "%s\\n" "$cfg" | grep -Eq "^filter\\.[^.]+\\.(clean|process)="; then',
    '  printf "===REPO===\\t%s\\t%s\\tfilter\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt"',
    "  exit 0",
    "fi",
    'out="$(GIT_NO_LAZY_FETCH=1 git --no-optional-locks -c core.fsmonitor=false -C "$d" status --porcelain=v2 --branch --ignore-submodules=all 2>/dev/null)"',
    "rc=$?",
    'if [ "$rc" -ne 0 ]; then',
    '  printf "===REPO===\\t%s\\t%s\\texit-%s\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt" "$rc"',
    "  exit 0",
    "fi",
    'printf "%s\\n" "$out" | awk -v p="$d" -v w="$wt" \'BEGIN{b="(unknown)";u="";a=0;bh=0;dc=0} /^# branch\\.head /{b=substr($0,15)} /^# branch\\.upstream /{u=substr($0,19)} /^# branch\\.ab /{gsub(/[^0-9 -]/,"",$0); split($0,f," "); a=f[1]+0; bh=(f[2]<0?-f[2]:f[2])+0} /^[^#]/{if($0!="") dc++} END{printf "===REPO===\\t%s\\t%s\\tok\\t%s\\t%s\\t%d\\t%d\\t%d\\t\\n", p, w, b, u, a, bh, dc}\'',
  ].join("\n");

  return [
    "walk() {",
    '  local d="$1" depth="$2" child',
    '  if [ -e "$d/.git" ]; then printf "%s\\0" "$d"; return; fi',
    `  [ "$depth" -ge ${MAX_SCAN_DEPTH} ] && return`,
    '  for child in "$d"/*; do',
    '    [ -d "$child" ] && [ ! -L "$child" ] || continue',
    '    case "$child" in */node_modules|*/dist|*/bin|*/obj|*/target|*/.work|*/.venv|*/__pycache__) continue ;; esac',
    '    walk "$child" $((depth + 1))',
    "  done",
    "}",
    'for root in "$@"; do',
    '  [ -d "$root" ] && [ ! -L "$root" ] && walk "$root" 0',
    `done | sort -zu | head -z -n ${maxRepos} | xargs -0 -r -P 8 -I{} sh -c ${shellSingleQuote(innerProbe)} _ {}`,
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

function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function buildWindowsWorkspaceScript(roots: readonly string[], maxRepos: number): string {
  const literalList = roots.map(quotePowerShellLiteral).join(", ");
  return `
$ProgressPreference = 'SilentlyContinue'
$env:GIT_NO_LAZY_FETCH = '1'
$roots = @(${literalList})
$seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$count = 0
foreach ($root in $roots) {
  if ($count -ge ${maxRepos}) { break }
  if (-not (Test-Path -LiteralPath $root)) { continue }
  Get-ChildItem -LiteralPath $root -Force -Recurse -Depth ${MAX_SCAN_DEPTH} -Filter '.git' -ErrorAction SilentlyContinue | ForEach-Object {
    if ($count -ge ${maxRepos}) { return }
    $d = Split-Path -LiteralPath $_.FullName
    if ([string]::IsNullOrEmpty($d) -or -not $seen.Add($d)) { return }
    $count++
    $wt = if ($_.PSIsContainer) { '0' } else { '1' }
    $cfg = (& git --no-optional-locks -C $d config --list --includes 2>$null) -join "\`n"
    if ($cfg -match '(?m)^filter\\.[^.]+\\.(clean|process)=') {
      Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tfilter\`t\`t\`t0\`t0\`t0\`t")
      return
    }
    $lines = @(& git --no-optional-locks -c core.fsmonitor=false -C $d status --porcelain=v2 --branch --ignore-submodules=all 2>$null)
    if ($LASTEXITCODE -ne 0) {
      Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`texit-" + $LASTEXITCODE + "\`t\`t\`t0\`t0\`t0\`t")
      return
    }
    $b = '(unknown)'; $u = ''; $a = 0; $bh = 0; $dc = 0
    foreach ($ln in $lines) {
      if ($ln.StartsWith('# branch.head ')) { $b = $ln.Substring(14).Trim() }
      elseif ($ln.StartsWith('# branch.upstream ')) { $u = $ln.Substring(18).Trim() }
      elseif ($ln -match '\\+(\\d+)\\s+-(\\d+)') { $a = [int]$Matches[1]; $bh = [int]$Matches[2] }
      elseif (-not $ln.StartsWith('#') -and $ln.Trim() -ne '') { $dc++ }
    }
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tok\`t" + $b + "\`t" + $u + "\`t" + $a + "\`t" + $bh + "\`t" + $dc + "\`t")
  }
}
`.trim();
}

async function resolveIsWorktree(dir: string, gitEntry: Dirent): Promise<boolean> {
  if (gitEntry.isFile()) return true;
  if (gitEntry.isDirectory()) return false;
  try {
    return (await lstat(join(dir, ".git"))).isFile();
  } catch {
    return false;
  }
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
    out.push({ path: dir, isWorktree: await resolveIsWorktree(dir, gitEntry) });
    return;
  }

  for (const entry of entries) {
    if (out.length >= limit) return;
    if (!entry.isDirectory() || entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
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

async function inspectLocalRepo(
  item: { readonly path: string; readonly isWorktree: boolean },
  exec: ExecPort,
  timeoutMs: number,
): Promise<GitWorkspaceSummary> {
  const gitEnv = { GIT_NO_LAZY_FETCH: "1" };
  const cfg = await exec.execFile(
    "git",
    ["--no-optional-locks", "-C", item.path, "config", "--list", "--includes"],
    { timeoutMs, env: gitEnv },
  );
  if (cfg.exitCode === 0 && FILTER_HOOK_PATTERN.test(cfg.stdout)) {
    return {
      path: item.path,
      branch: "(skipped)",
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      isDetached: false,
      isWorktree: item.isWorktree,
      skippedReason: FILTER_SKIP_REASON,
    };
  }

  const res = await exec.execFile(
    "git",
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "-C",
      item.path,
      "status",
      "--porcelain=v2",
      "--branch",
      "--ignore-submodules=all",
    ],
    { timeoutMs, env: gitEnv },
  );
  if (res.timedOut || res.truncated || res.exitCode !== 0) {
    return {
      path: item.path,
      branch: "(error)",
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      isDetached: false,
      isWorktree: item.isWorktree,
      error: formatExecError(res),
    };
  }
  return parsePorcelainBlock(item.path, item.isWorktree, res.stdout.split(/\r?\n/));
}

async function probeLocalWorkspaces(
  target: TargetConfig,
  roots: readonly string[],
  maxRepos: number,
  options: { readonly exec: ExecPort; readonly includeClean: boolean; readonly startedAt: number },
): Promise<GitWorkspacesResult> {
  const discovered: Array<{ readonly path: string; readonly isWorktree: boolean }> = [];
  for (const root of roots) {
    await discoverLocalGitDirs(root, 0, discovered, maxRepos);
  }

  const all: GitWorkspaceSummary[] = [];
  const perRepoTimeout = Math.min(4000, target.timeoutMs);
  let cursor = 0;
  const workerCount = Math.min(LOCAL_GIT_CONCURRENCY, discovered.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < discovered.length) {
      const index = cursor;
      cursor += 1;
      const item = discovered[index];
      if (item !== undefined) {
        all.push(await inspectLocalRepo(item, options.exec, perRepoTimeout));
      }
    }
  });
  await Promise.all(workers);
  all.sort((a, b) => a.path.localeCompare(b.path));

  const workspaces = options.includeClean ? all : all.filter(isInterestingWorkspace);
  const failedCount = all.filter((w) => w.error !== undefined).length;
  return {
    target: target.name,
    online: true,
    durationMs: Date.now() - options.startedAt,
    scannedCount: all.length,
    failedCount,
    workspaces,
  };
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
      failedCount: 0,
      workspaces: [],
    };
  }

  if (target.transport === "local") {
    return await probeLocalWorkspaces(target, roots, maxRepos, {
      exec,
      includeClean: options.includeClean ?? false,
      startedAt,
    });
  }

  const remoteCmd =
    target.os === "windows"
      ? `powershell -NoProfile -NonInteractive -InputFormat None -EncodedCommand ${encodePowerShellCommand(buildWindowsWorkspaceScript(roots, maxRepos))}`
      : buildPosixWorkspaceCommand(roots, maxRepos, target.os);

  const res = await runSshProbe(exec, target, remoteCmd);
  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.truncated || res.exitCode !== 0) {
    return {
      target: target.name,
      online: false,
      durationMs,
      error: formatExecError(res),
      scannedCount: 0,
      failedCount: 0,
      workspaces: [],
    };
  }

  const all = parseRemoteWorkspaceSummaries(res.stdout).slice(0, maxRepos);
  all.sort((a, b) => a.path.localeCompare(b.path));
  const workspaces = options.includeClean ? all : all.filter(isInterestingWorkspace);
  const failedCount = all.filter((w) => w.error !== undefined).length;
  return {
    target: target.name,
    online: true,
    durationMs,
    scannedCount: all.length,
    failedCount,
    workspaces,
  };
}
