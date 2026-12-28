import type { TargetConfig } from "../config.ts";
import { type ExecPort, formatExecError, nodeExecPort, runRemotePosixProbe } from "../exec.ts";
import {
  checkLocalRepoConfig,
  type DiscoveryState,
  discoverLocalGitDirs,
  LOCAL_GIT_CONCURRENCY,
  MAX_SCAN_DEPTH,
  probeLocalGoneBranches,
  type RepoLocation,
  SKIP_DIRS,
} from "./git-discovery.ts";
import {
  checkLocalCrossUserRepoSafety,
  readTrustedGitLineEndingDefaults,
  type TrustedGitLineEndingDefaults,
  UNSAFE_CROSS_USER_CONFIG_REASON,
  withPrivateCrossUserGitDir,
} from "./git-safety.ts";
import {
  buildPosixCrossUserGuardSnippet,
  buildWindowsCrossUserGuardSnippet,
} from "./git-safety-scripts.ts";
import { parsePorcelainPath } from "./porcelain-path.ts";
import {
  buildPosixConfigListSlugAwk,
  buildPosixIniSlugAwk,
  buildWindowsOriginSlugPsHelper,
  extractOriginSlugFromSanitizedConfig,
  isValidRepoSlug,
} from "./repo-slug.ts";
import {
  execFailed,
  quotePowerShellLiteral,
  runPowerShellProbe,
  shellSingleQuote,
} from "./shell-exec.ts";

interface GitWorkspaceSummary {
  readonly path: string;
  readonly repoSlug?: string | undefined;
  readonly branch: string;
  readonly upstream?: string | undefined;
  readonly ahead: number;
  readonly behind: number;
  readonly dirtyCount: number;
  readonly dirtyPaths?: readonly string[] | undefined;
  readonly dirtyPathsTruncated?: boolean | undefined;
  readonly goneBranchCount?: number | undefined;
  readonly isDetached: boolean;
  readonly isWorktree: boolean;
  readonly skippedReason?: string | undefined;
  readonly error?: string | undefined;
}

export interface GitWorkspacesResult {
  readonly target: string;
  readonly online: boolean;
  readonly durationMs: number;
  readonly partial?: boolean | undefined;
  readonly error?: string | undefined;
  readonly scannedCount: number;
  readonly failedCount: number;
  readonly unavailableRoots?: readonly string[] | undefined;
  readonly workspaces: readonly GitWorkspaceSummary[];
}

export interface ProbeWorkspacesOptions {
  readonly exec?: ExecPort | undefined;
  readonly includeClean?: boolean | undefined;
  readonly maxRepos?: number | undefined;
  readonly includeDirtyPaths?: boolean | undefined;
  readonly maxDirtyPaths?: number | undefined;
}

export const DEFAULT_MAX_DIRTY_PATHS = 25;
export const MAX_DIRTY_PATHS = 100;
const DIRTY_LINE_PREFIX = "===DIRTY===\t";

const DEFAULT_BRANCHES = new Set(["main", "master"]);
const FILTER_SKIP_REASON =
  "Repository defines repo-local Git filter or LFS extension hooks (filter.* / lfs.extension.*); skipped for read-only safety.";

function isInterestingWorkspace(ws: GitWorkspaceSummary): boolean {
  return (
    ws.error !== undefined ||
    ws.skippedReason !== undefined ||
    ws.dirtyCount > 0 ||
    ws.ahead > 0 ||
    ws.behind > 0 ||
    (ws.goneBranchCount ?? 0) > 0 ||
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

function applyPorcelainLine(
  line: string,
  state: {
    branch: string;
    upstream?: string | undefined;
    ahead: number;
    behind: number;
    dirtyCount: number;
    readonly dirtyLines: string[];
  },
): void {
  if (line.startsWith("# branch.head ")) {
    state.branch = line.slice("# branch.head ".length).trim();
    return;
  }
  if (line.startsWith("# branch.upstream ")) {
    state.upstream = line.slice("# branch.upstream ".length).trim();
    return;
  }
  if (line.startsWith("# branch.ab ")) {
    const ab = parseAheadBehind(line);
    if (ab !== undefined) [state.ahead, state.behind] = ab;
    return;
  }
  if (!line.startsWith("#") && line.trim() !== "") {
    state.dirtyCount += 1;
    state.dirtyLines.push(line);
  }
}

function dirtyPathFields(
  dirtyLines: readonly string[],
  dirtyCount: number,
  limit: number | undefined,
): Pick<GitWorkspaceSummary, "dirtyPaths" | "dirtyPathsTruncated"> {
  if (limit === undefined) return {};
  const dirtyPaths = dirtyLines.slice(0, limit).flatMap((line) => parsePorcelainPath(line) ?? []);
  return { dirtyPaths, dirtyPathsTruncated: dirtyCount > dirtyPaths.length };
}

function parsePorcelainBlock(
  repoPath: string,
  isWorktree: boolean,
  lines: readonly string[],
  meta?: {
    readonly goneBranchCount?: number | undefined;
    readonly repoSlug?: string | undefined;
    readonly dirtyPathLimit?: number | undefined;
  },
): GitWorkspaceSummary {
  const state: {
    branch: string;
    upstream?: string | undefined;
    ahead: number;
    behind: number;
    dirtyCount: number;
    readonly dirtyLines: string[];
  } = { branch: "(unknown)", ahead: 0, behind: 0, dirtyCount: 0, dirtyLines: [] };

  for (const line of lines) {
    applyPorcelainLine(line, state);
  }

  return {
    path: repoPath,
    ...(meta?.repoSlug === undefined ? {} : { repoSlug: meta.repoSlug }),
    branch: state.branch,
    ...(state.upstream === undefined ? {} : { upstream: state.upstream }),
    ahead: state.ahead,
    behind: state.behind,
    dirtyCount: state.dirtyCount,
    ...dirtyPathFields(state.dirtyLines, state.dirtyCount, meta?.dirtyPathLimit),
    ...(meta?.goneBranchCount === undefined ? {} : { goneBranchCount: meta.goneBranchCount }),
    isDetached: state.branch === "(detached)",
    isWorktree,
  };
}

function emptySummary(item: RepoLocation, branch: string): GitWorkspaceSummary {
  return {
    path: item.path,
    branch,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    isDetached: false,
    isWorktree: item.isWorktree,
  };
}

function makeErrorSummary(item: RepoLocation, error: string): GitWorkspaceSummary {
  return { ...emptySummary(item, "(error)"), error };
}

function makeSkippedSummary(
  item: RepoLocation,
  reason = FILTER_SKIP_REASON,
  repoSlug?: string,
): GitWorkspaceSummary {
  return {
    ...emptySummary(item, "(skipped)"),
    ...(repoSlug === undefined ? {} : { repoSlug }),
    skippedReason: reason,
  };
}

function parseOptionalRepoSlug(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  return trimmed !== "" && isValidRepoSlug(trimmed) ? trimmed : undefined;
}

function parseOkSummary(
  parts: readonly string[],
  repoPath: string,
  isWorktree: boolean,
  dirtyLines: readonly string[],
  dirtyPathLimit: number | undefined,
): GitWorkspaceSummary {
  const branch = parts[4] || "(unknown)";
  const upstream = parts[5] || undefined;
  const ahead = Number(parts[6]) || 0;
  const behind = Number(parts[7]) || 0;
  const dirtyCount = Number(parts[8]) || 0;
  const goneRaw = (parts[9] ?? "").trim();
  const parsedGone = goneRaw === "" ? undefined : Number(goneRaw);
  const goneBranchCount =
    !isWorktree && parsedGone !== undefined && Number.isFinite(parsedGone) ? parsedGone : undefined;
  const repoSlug = parseOptionalRepoSlug(parts[10]);
  return {
    path: repoPath,
    ...(repoSlug === undefined ? {} : { repoSlug }),
    branch,
    ...(upstream === undefined ? {} : { upstream }),
    ahead,
    behind,
    dirtyCount,
    ...dirtyPathFields(dirtyLines, dirtyCount, dirtyPathLimit),
    ...(goneBranchCount === undefined ? {} : { goneBranchCount }),
    isDetached: branch === "(detached)",
    isWorktree,
  };
}

function parseSummaryLine(
  line: string,
  dirtyLinesByRepo: ReadonlyMap<string, readonly string[]>,
  dirtyPathLimit: number | undefined,
): GitWorkspaceSummary | undefined {
  const parts = line.split("\t");
  if (parts.length < 10 || parts[0] !== "===REPO===") return undefined;
  const repoPath = parts[1] ?? "";
  if (repoPath === "") return undefined;

  const isWorktree = parts[2] === "1";
  const statusKind = parts[3] ?? "ok";
  const repoSlug = parseOptionalRepoSlug(parts[10]);
  if (statusKind === "filter") {
    return makeSkippedSummary({ path: repoPath, isWorktree }, FILTER_SKIP_REASON, repoSlug);
  }
  if (statusKind === "unsafe-config") {
    return makeSkippedSummary(
      { path: repoPath, isWorktree },
      UNSAFE_CROSS_USER_CONFIG_REASON,
      repoSlug,
    );
  }
  if (statusKind !== "ok") {
    return makeErrorSummary({ path: repoPath, isWorktree }, `git probe failed (${statusKind})`);
  }
  const dirtyLines = dirtyLinesByRepo.get(repoPath) ?? [];
  return parseOkSummary(parts, repoPath, isWorktree, dirtyLines, dirtyPathLimit);
}

// Invariant: rename lines contain a second TAB after the new path, so split once.
function collectDirtyLine(line: string, dirtyLinesByRepo: Map<string, string[]>): void {
  const rest = line.slice(DIRTY_LINE_PREFIX.length);
  const tab = rest.indexOf("\t");
  if (tab === -1) return;
  const repoPath = rest.slice(0, tab);
  const lines = dirtyLinesByRepo.get(repoPath) ?? [];
  lines.push(rest.slice(tab + 1));
  dirtyLinesByRepo.set(repoPath, lines);
}

function parseRemoteOutput(
  stdout: string,
  dirtyPathLimit: number | undefined,
): {
  readonly workspaces: GitWorkspaceSummary[];
  readonly unavailableRoots: string[];
} {
  const workspaces: GitWorkspaceSummary[] = [];
  const unavailableRoots: string[] = [];
  const dirtyLinesByRepo = new Map<string, string[]>();
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith(DIRTY_LINE_PREFIX)) {
      collectDirtyLine(line, dirtyLinesByRepo);
      continue;
    }
    if (line.startsWith("===UNAVAILABLE===\t")) {
      const root = line.slice("===UNAVAILABLE===\t".length).trim();
      if (root !== "") unavailableRoots.push(root);
      continue;
    }
    const summary = parseSummaryLine(line, dirtyLinesByRepo, dirtyPathLimit);
    if (summary !== undefined) {
      workspaces.push(summary);
    }
  }
  return { workspaces, unavailableRoots };
}

// Why: fflush keeps each line in one pipe write so parallel probes cannot interleave.
function buildPosixStatusSummaryAwk(dirtyPathLimit: number | undefined): string {
  const countDirty =
    dirtyPathLimit === undefined
      ? 'if($0!="") dc++'
      : `if($0!=""){dc++; if(dc<=${dirtyPathLimit}){printf "===DIRTY===\\t%s\\t%s\\n", p, $0; fflush()}}`;
  return `awk -v p="$d" -v w="$wt" -v g="$gone" -v sl="$slug" 'BEGIN{b="(unknown)";u="";a=0;bh=0;dc=0} /^# branch\\.head /{b=substr($0,15); next} /^# branch\\.upstream /{u=substr($0,19); next} /^# branch\\.ab /{s=$0; gsub(/[^0-9 -]/,"",s); split(s,f," "); a=f[1]+0; bh=(f[2]<0?-f[2]:f[2])+0; next} /^#/{next} /^[^#]/{${countDirty}} END{printf "===REPO===\\t%s\\t%s\\tok\\t%s\\t%s\\t%d\\t%d\\t%d\\t%s\\t%s\\n", p, w, b, u, a, bh, dc, g, sl}'`;
}

function buildPosixWorkspaceScript(
  maxRepos: number,
  allowCrossUser: boolean,
  dirtyPathLimit: number | undefined,
): string {
  const summarize = `printf "%s\\n" "$out" | ${buildPosixStatusSummaryAwk(dirtyPathLimit)}`;
  const innerProbe = allowCrossUser
    ? [
        'd="$1"',
        "wt=0",
        '[ -f "$d/.git" ] && wt=1',
        buildPosixCrossUserGuardSnippet(),
        'priv="$(mktemp -d)" && [ -n "$priv" ] && [ -d "$priv" ] || { printf "===REPO===\\t%s\\t%s\\tunsafe-config\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt"; exit 0; }',
        'chmod 700 "$priv" 2>/dev/null || true',
        "trap 'rm -rf \"$priv\"' EXIT",
        'if ! prepare_cross_user_gitdir "$d" "$priv"; then',
        '  printf "===REPO===\\t%s\\t%s\\tunsafe-config\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt"',
        "  exit 0",
        "fi",
        'safe_dir="$(cd "$d" 2>/dev/null && pwd -P)"',
        'if [ -z "$safe_dir" ]; then',
        '  printf "===REPO===\\t%s\\t%s\\tunsafe-config\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt"',
        "  exit 0",
        "fi",
        'set -- -c "safe.directory=$safe_dir" --no-optional-locks -c core.fsmonitor=false',
        '[ "$XU_EXCLUDES_SET" = "1" ] && set -- "$@" -c "core.excludesFile=$XU_EXCLUDES"',
        '[ "$XU_ATTRS_SET" = "1" ] && set -- "$@" -c "core.attributesFile=$XU_ATTRS"',
        'out="$(GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_DIR="$priv" GIT_OBJECT_DIRECTORY="$XU_OBJECTS" GIT_INDEX_FILE="$XU_INDEX" git "$@" --work-tree="$safe_dir" status --porcelain=v2 --branch --ignore-submodules=all 2>/dev/null)"',
        "rc=$?",
        'if [ "$rc" -ne 0 ]; then',
        '  printf "===REPO===\\t%s\\t%s\\texit-%s\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt" "$rc"',
        "  exit 0",
        "fi",
        'gone=""',
        'if [ "$wt" = "0" ]; then',
        '  refs="$(GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null LC_ALL=C GIT_DIR="$priv" GIT_OBJECT_DIRECTORY="$XU_OBJECTS" git -c "safe.directory=$safe_dir" --no-optional-locks -c core.fsmonitor=false for-each-ref --format=\'%(worktreepath)%09%(upstream:track)\' refs/heads 2>/dev/null)"',
        "  if [ $? -eq 0 ]; then",
        '    gone="$(printf "%s\\n" "$refs" | awk -F \'\\t\' \'$1=="" && $2=="[gone]" {c++} END {print c+0}\')"',
        "  fi",
        "fi",
        'if [ -f "$priv/config.worktree" ]; then',
        `  slug="$(LC_ALL=C awk '${buildPosixIniSlugAwk()}' "$priv/config" "$priv/config.worktree" 2>/dev/null)"`,
        "else",
        `  slug="$(LC_ALL=C awk '${buildPosixIniSlugAwk()}' "$priv/config" 2>/dev/null)"`,
        "fi",
        summarize,
      ].join("\n")
    : [
        'd="$1"',
        "wt=0",
        '[ -f "$d/.git" ] && wt=1',
        'cfg="$(GIT_NO_LAZY_FETCH=1 git --no-optional-locks -C "$d" config --show-scope --list --includes 2>/dev/null)"',
        "crc=$?",
        'if [ "$crc" -ne 0 ]; then',
        '  printf "===REPO===\\t%s\\t%s\\tconfig-exit-%s\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt" "$crc"',
        "  exit 0",
        "fi",
        `slug="$(printf "%s\\n" "$cfg" | LC_ALL=C awk -F '\\t' '${buildPosixConfigListSlugAwk()}')"`,
        'printf "%s\\n" "$cfg" | LC_ALL=C grep -Eq "^(local|worktree)[[:space:]]+(filter\\.|lfs\\.extension\\.)"',
        "grc=$?",
        'if [ "$grc" -eq 0 ]; then',
        '  printf "===REPO===\\t%s\\t%s\\tfilter\\t\\t\\t0\\t0\\t0\\t\\t%s\\n" "$d" "$wt" "$slug"',
        "  exit 0",
        "fi",
        'if [ "$grc" -gt 1 ]; then',
        '  printf "===REPO===\\t%s\\t%s\\tfilter-check-exit-%s\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt" "$grc"',
        "  exit 0",
        "fi",
        'out="$(GIT_NO_LAZY_FETCH=1 git --no-optional-locks -c core.fsmonitor=false -C "$d" status --porcelain=v2 --branch --ignore-submodules=all 2>/dev/null)"',
        "rc=$?",
        'if [ "$rc" -ne 0 ]; then',
        '  printf "===REPO===\\t%s\\t%s\\texit-%s\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt" "$rc"',
        "  exit 0",
        "fi",
        'gone=""',
        'if [ "$wt" = "0" ]; then',
        '  refs="$(GIT_NO_LAZY_FETCH=1 LC_ALL=C git --no-optional-locks -c core.fsmonitor=false -C "$d" for-each-ref --format=\'%(worktreepath)%09%(upstream:track)\' refs/heads 2>/dev/null)"',
        "  if [ $? -eq 0 ]; then",
        '    gone="$(printf "%s\\n" "$refs" | awk -F \'\\t\' \'$1=="" && $2=="[gone]" {c++} END {print c+0}\')"',
        "  fi",
        "fi",
        summarize,
      ].join("\n");

  const skipPattern = [...SKIP_DIRS]
    .filter((name) => name !== ".git")
    .map((name) => `*/${name}`)
    .join("|");

  const trustedDefaultsSetup = allowCrossUser
    ? [
        'xu_aclf="$(git config --global --includes --get core.autocrlf 2>/dev/null || git config --system --includes --get core.autocrlf 2>/dev/null || true)"',
        'xu_eol="$(git config --global --includes --get core.eol 2>/dev/null || git config --system --includes --get core.eol 2>/dev/null || true)"',
        'xu_aclf="$(printf "%s" "$xu_aclf" | tr \'[:upper:]\' \'[:lower:]\')"',
        'xu_eol="$(printf "%s" "$xu_eol" | tr \'[:upper:]\' \'[:lower:]\')"',
        'case "$xu_aclf" in true|false|input) ;; *) xu_aclf="" ;; esac',
        'case "$xu_eol" in lf|crlf|native) ;; *) xu_eol="" ;; esac',
        'export XU_AUTOCRLF="$xu_aclf" XU_EOL="$xu_eol" XU_EXCLUDES_SET=0 XU_EXCLUDES="" XU_ATTRS_SET=0 XU_ATTRS=""',
        "read_trusted_path() {",
        '  v="$(git config --global --includes --type=path --get "$1" 2>/dev/null)" || v="$(git config --system --includes --type=path --get "$1" 2>/dev/null)" || return 1',
        '  case "$v" in [\\\\/][\\\\/]* | \\\\\\?\\?\\\\*) return 1 ;; esac',
        '  if [ -z "$v" ] || [ -f "$v" ]; then printf "%s" "$v"; return 0; fi',
        "  return 1",
        "}",
        'if v="$(read_trusted_path core.excludesFile)"; then export XU_EXCLUDES_SET=1 XU_EXCLUDES="$v"; fi',
        'if v="$(read_trusted_path core.attributesFile)"; then export XU_ATTRS_SET=1 XU_ATTRS="$v"; fi',
      ]
    : [];

  return [
    ...trustedDefaultsSetup,
    'tmp="$(mktemp)"',
    "trap 'rm -f \"$tmp\"' EXIT",
    "count=0",
    "seen_list=''",
    "walk() {",
    '  local d="$1" depth="$2" child',
    `  [ "$count" -ge ${maxRepos} ] && return`,
    '  if [ -e "$d/.git" ]; then',
    '    case "$seen_list" in *"|$d|"*) return ;; esac',
    '    seen_list="$seen_list|$d|"',
    '    printf "%s\\0" "$d" >> "$tmp"',
    "    count=$((count + 1))",
    "    return",
    "  fi",
    `  [ "$depth" -ge ${MAX_SCAN_DEPTH} ] && return`,
    '  for child in "$d"/*; do',
    `    [ "$count" -ge ${maxRepos} ] && return`,
    '    [ -d "$child" ] && [ ! -L "$child" ] || continue',
    `    case "$child" in ${skipPattern}) continue ;; esac`,
    '    walk "$child" $((depth + 1))',
    "  done",
    "}",
    'for root in "$@"; do',
    '  if [ ! -d "$root" ] || [ -L "$root" ] || [ ! -r "$root" ]; then',
    '    printf "===UNAVAILABLE===\\t%s\\n" "$root"',
    "    continue",
    "  fi",
    '  walk "$root" 0',
    "done",
    'if [ "$count" -gt 0 ]; then',
    `  xargs -0 -P 8 -I{} sh -c ${shellSingleQuote(innerProbe)} _ {} < "$tmp"`,
    "fi",
  ].join("\n");
}

function buildPosixWorkspaceCommand(
  roots: readonly string[],
  maxRepos: number,
  osName: TargetConfig["os"],
  allowCrossUser: boolean,
  dirtyPathLimit: number | undefined,
): string {
  const script = buildPosixWorkspaceScript(maxRepos, allowCrossUser, dirtyPathLimit);
  const b64 = Buffer.from(script, "utf8").toString("base64");
  const decodeFlag = osName === "darwin" ? "-D" : "-d";
  const quotedRoots = roots.map(shellSingleQuote).join(" ");
  return `printf %s ${b64} | base64 ${decodeFlag} | sh -s -- ${quotedRoots}`;
}

function buildWindowsDirtyCountStatement(dirtyPathLimit: number | undefined): string {
  if (dirtyPathLimit === undefined) return "$dc++";
  return `$dc++; if ($dc -le ${dirtyPathLimit}) { Write-Output ("===DIRTY===\`t" + $d + "\`t" + $ln) }`;
}

function buildWindowsWorkspaceInspectFn(
  allowCrossUser: boolean,
  dirtyPathLimit: number | undefined,
): string {
  const countDirty = buildWindowsDirtyCountStatement(dirtyPathLimit);
  if (!allowCrossUser) {
    return `
function Inspect-Repo([string]$d, [string]$wt) {
  if (-not $hasGit) {
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tgit-not-found\`t\`t\`t0\`t0\`t0\`t")
    return
  }
  $global:LASTEXITCODE = 1
  $cfgRes = Split-GitOutput @(& git --no-optional-locks -C $d config --show-scope --list --includes 2>&1)
  if ($LASTEXITCODE -ne 0) {
    $kind = if ($cfgRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { 'access-denied' } else { 'config-exit-' + $LASTEXITCODE }
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`t" + $kind + "\`t\`t\`t0\`t0\`t0\`t")
    return
  }
  $cfg = $cfgRes.out -join "\`n"
  $slug = Get-OriginSlugFromCfgLines $cfgRes.out
  if ($cfg -match '(?m)^(local|worktree)\\t(filter\\.|lfs\\.extension\\.)') {
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tfilter\`t\`t\`t0\`t0\`t0\`t\`t" + $slug)
    return
  }
  $global:LASTEXITCODE = 1
  $stRes = Split-GitOutput @(& git --no-optional-locks -c core.fsmonitor=false -c core.quotePath=true -C $d status --porcelain=v2 --branch --ignore-submodules=all 2>&1)
  if ($LASTEXITCODE -ne 0) {
    $kind = if ($stRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { 'access-denied' } else { 'exit-' + $LASTEXITCODE }
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`t" + $kind + "\`t\`t\`t0\`t0\`t0\`t")
    return
  }
  $b = '(unknown)'; $u = ''; $a = 0; $bh = 0; $dc = 0
  foreach ($ln in $stRes.out) {
    if ($ln.StartsWith('# branch.head ')) { $b = $ln.Substring(14).Trim() }
    elseif ($ln.StartsWith('# branch.upstream ')) { $u = $ln.Substring(18).Trim() }
    elseif ($ln -match '^# branch\\.ab \\+(\\d+)\\s+-(\\d+)') { $a = [int]$Matches[1]; $bh = [int]$Matches[2] }
    elseif (-not $ln.StartsWith('#') -and $ln.Trim() -ne '') { ${countDirty} }
  }
  $gone = ''
  if ($wt -eq '0') {
    $global:LASTEXITCODE = 1
    $refLines = @(& git --no-optional-locks -c core.fsmonitor=false -C $d for-each-ref '--format=%(worktreepath)%09%(upstream:track)' refs/heads 2>$null)
    if ($LASTEXITCODE -eq 0) {
      $gc = 0
      foreach ($rl in $refLines) {
        if ([string]$rl -eq "\`t[gone]") { $gc++ }
      }
      $gone = [string]$gc
    }
  }
  Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tok\`t" + $b + "\`t" + $u + "\`t" + $a + "\`t" + $bh + "\`t" + $dc + "\`t" + $gone + "\`t" + $slug)
}`.trim();
  }

  return `
function Inspect-Repo([string]$d, [string]$wt) {
  if (-not $hasGit) {
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tgit-not-found\`t\`t\`t0\`t0\`t0\`t")
    return
  }
  $xu = New-CrossUserGitEnv $d
  if ($null -eq $xu) {
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tunsafe-config\`t\`t\`t0\`t0\`t0\`t")
    return
  }
  $nullDev = if ([IO.Path]::DirectorySeparatorChar -eq [char]92) { 'NUL' } else { '/dev/null' }
  try {
    $env:GIT_CONFIG_NOSYSTEM = '1'
    $env:GIT_CONFIG_GLOBAL = $nullDev
    $env:GIT_DIR = $xu.priv
    $env:GIT_OBJECT_DIRECTORY = $xu.objects
    $env:GIT_INDEX_FILE = $xu.index
    $global:LASTEXITCODE = 1
    $stRes = Split-GitOutput @(& git -c ("safe.directory=" + $xu.safeDir) --no-optional-locks -c core.fsmonitor=false -c core.quotePath=true @($script:xuExtraArgs) ('--work-tree=' + $xu.safeDir) status --porcelain=v2 --branch --ignore-submodules=all 2>&1)
    if ($LASTEXITCODE -ne 0) {
      $kind = if ($stRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { 'access-denied' } else { 'exit-' + $LASTEXITCODE }
      Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`t" + $kind + "\`t\`t\`t0\`t0\`t0\`t")
      return
    }
    $b = '(unknown)'; $u = ''; $a = 0; $bh = 0; $dc = 0
    foreach ($ln in $stRes.out) {
      if ($ln.StartsWith('# branch.head ')) { $b = $ln.Substring(14).Trim() }
      elseif ($ln.StartsWith('# branch.upstream ')) { $u = $ln.Substring(18).Trim() }
      elseif ($ln -match '^# branch\\.ab \\+(\\d+)\\s+-(\\d+)') { $a = [int]$Matches[1]; $bh = [int]$Matches[2] }
      elseif (-not $ln.StartsWith('#') -and $ln.Trim() -ne '') { ${countDirty} }
    }
    $gone = ''
    if ($wt -eq '0') {
      $global:LASTEXITCODE = 1
      $refLines = @(& git -c ("safe.directory=" + $xu.safeDir) --no-optional-locks -c core.fsmonitor=false for-each-ref '--format=%(worktreepath)%09%(upstream:track)' refs/heads 2>$null)
      if ($LASTEXITCODE -eq 0) {
        $gc = 0
        foreach ($rl in $refLines) {
          if ([string]$rl -eq "\`t[gone]") { $gc++ }
        }
        $gone = [string]$gc
      }
    }
    $slug = Get-OriginSlugFromIniFiles @((Join-Path $xu.priv 'config'), (Join-Path $xu.priv 'config.worktree'))
    Write-Output ("===REPO===\`t" + $d + "\`t" + $wt + "\`tok\`t" + $b + "\`t" + $u + "\`t" + $a + "\`t" + $bh + "\`t" + $dc + "\`t" + $gone + "\`t" + $slug)
  } finally {
    $env:GIT_CONFIG_NOSYSTEM = $null
    $env:GIT_CONFIG_GLOBAL = $null
    $env:GIT_DIR = $null
    $env:GIT_OBJECT_DIRECTORY = $null
    $env:GIT_INDEX_FILE = $null
    Remove-CrossUserGitEnv $xu.priv
  }
}`.trim();
}

function buildWindowsWorkspaceScript(
  roots: readonly string[],
  maxRepos: number,
  allowCrossUser: boolean,
  dirtyPathLimit: number | undefined,
): string {
  const literalList = roots.map(quotePowerShellLiteral).join(", ");
  const skipList = [...SKIP_DIRS].map(quotePowerShellLiteral).join(",");
  const crossUserHelper = allowCrossUser
    ? [
        buildWindowsCrossUserGuardSnippet(),
        "$script:xuCfgPrefix = ''",
        "$script:xuExtraArgs = [Collections.Generic.List[string]]::new()",
        "if ($hasGit) {",
        "  $ac = ((& git config --global --includes --get core.autocrlf 2>$null) | Select-Object -Last 1)",
        "  if ([string]::IsNullOrWhiteSpace($ac)) { $ac = ((& git config --system --includes --get core.autocrlf 2>$null) | Select-Object -Last 1) }",
        "  $eo = ((& git config --global --includes --get core.eol 2>$null) | Select-Object -Last 1)",
        "  if ([string]::IsNullOrWhiteSpace($eo)) { $eo = ((& git config --system --includes --get core.eol 2>$null) | Select-Object -Last 1) }",
        "  $pl = [Collections.Generic.List[string]]::new()",
        `  if ($null -ne $ac -and ([string]$ac).Trim() -match '(?i)^(true|false|input)$') { $pl.Add("\`tautocrlf = " + ([string]$ac).Trim().ToLowerInvariant()) }`,
        `  if ($null -ne $eo -and ([string]$eo).Trim() -match '(?i)^(lf|crlf|native)$') { $pl.Add("\`teol = " + ([string]$eo).Trim().ToLowerInvariant()) }`,
        `  if ($pl.Count -gt 0) { $script:xuCfgPrefix = "[core]\`n" + ($pl -join "\`n") + "\`n" }`,
        "  foreach ($pk in @('core.excludesFile', 'core.attributesFile')) {",
        "    $global:LASTEXITCODE = 1",
        "    $pv = @(& git config --global --includes --type=path --get $pk 2>$null)",
        "    if ($LASTEXITCODE -ne 0) { $global:LASTEXITCODE = 1; $pv = @(& git config --system --includes --type=path --get $pk 2>$null) }",
        "    if ($LASTEXITCODE -eq 0 -and $pv.Count -le 1) {",
        "      $pStr = if ($pv.Count -eq 1) { [string]$pv[0] } else { '' }",
        "      if ($pStr -eq '' -or ($pStr -notmatch '[\\r\\n\\0]' -and $pStr -notmatch '^([\\\\/]{2}|\\\\\\?\\?\\\\)' -and (Test-Path -LiteralPath $pStr -PathType Leaf))) {",
        "        $script:xuExtraArgs.Add('-c'); $script:xuExtraArgs.Add($pk + '=' + $pStr)",
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n")
    : "";
  const inspectFn = buildWindowsWorkspaceInspectFn(allowCrossUser, dirtyPathLimit);
  const slugHelper = buildWindowsOriginSlugPsHelper();
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
$env:GIT_NO_LAZY_FETCH = '1'
$env:LC_ALL = 'C'
$roots = @(${literalList})
$skip = @(${skipList})
$hasGit = $null -ne (Get-Command git -ErrorAction SilentlyContinue)
$seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$script:count = 0
${crossUserHelper}${slugHelper}
function Split-GitOutput([object[]]$raw) {
  $out = @($raw | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { [string]$_ })
  $err = @($raw | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.ToString() }) -join "\`n"
  return [pscustomobject]@{ out = $out; err = $err }
}
${inspectFn}
function Walk-Dir([string]$dir, [int]$depth) {
  if ($script:count -ge ${maxRepos}) { return }
  $gitPath = Join-Path -Path $dir -ChildPath '.git'
  if (Test-Path -LiteralPath $gitPath) {
    if ($seen.Add($dir)) {
      $script:count++
      $wt = if (Test-Path -LiteralPath $gitPath -PathType Container) { '0' } else { '1' }
      Inspect-Repo $dir $wt
    }
    return
  }
  if ($depth -ge ${MAX_SCAN_DEPTH}) { return }
  Get-ChildItem -LiteralPath $dir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    if ($script:count -ge ${maxRepos}) { return }
    if ($_.Name.StartsWith('.') -or ($skip -contains $_.Name)) { return }
    if ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return }
    Walk-Dir $_.FullName ($depth + 1)
  }
}
foreach ($root in $roots) {
  if ($script:count -ge ${maxRepos}) { break }
  if (-not (Test-Path -LiteralPath $root -PathType Container)) {
    Write-Output ("===UNAVAILABLE===\`t" + $root)
    continue
  }
  Walk-Dir $root 0
}
`.trim();
}

function collectRoots(target: TargetConfig): string[] {
  const roots: string[] = [];
  if (target.reposRoot !== undefined) roots.push(target.reposRoot);
  for (const wt of target.worktreeRoots) {
    if (!roots.includes(wt)) roots.push(wt);
  }
  return roots;
}

async function inspectLocalCrossUserRepo(
  item: RepoLocation,
  exec: ExecPort,
  timeoutMs: number,
  dirtyPathLimit: number | undefined,
  trustedDefaults?: TrustedGitLineEndingDefaults,
): Promise<GitWorkspaceSummary> {
  const safety = await checkLocalCrossUserRepoSafety(item.path);
  if (!safety.safe) {
    return makeSkippedSummary(item, UNSAFE_CROSS_USER_CONFIG_REASON);
  }
  const summary = await withPrivateCrossUserGitDir(
    safety,
    async ({ env, safeDir }) => {
      const extraStatusArgs: string[] = [];
      if (trustedDefaults?.excludesFile !== undefined) {
        extraStatusArgs.push("-c", `core.excludesFile=${trustedDefaults.excludesFile}`);
      }
      if (trustedDefaults?.attributesFile !== undefined) {
        extraStatusArgs.push("-c", `core.attributesFile=${trustedDefaults.attributesFile}`);
      }
      const res = await exec.execFile(
        "git",
        [
          "-c",
          `safe.directory=${safeDir}`,
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          ...extraStatusArgs,
          `--work-tree=${safeDir}`,
          "status",
          "--porcelain=v2",
          "--branch",
          "--ignore-submodules=all",
        ],
        { timeoutMs, env },
      );
      if (execFailed(res)) {
        return makeErrorSummary(item, formatExecError(res));
      }
      let goneBranchCount: number | undefined;
      if (!item.isWorktree) {
        const gone = await probeLocalGoneBranches(item.path, exec, timeoutMs, { safeDir, env });
        goneBranchCount = gone.ok ? gone.count : undefined;
      }
      const repoSlug = extractOriginSlugFromSanitizedConfig(
        safety.sanitizedConfig,
        safety.sanitizedWorktreeConfig,
      );
      return parsePorcelainBlock(item.path, item.isWorktree, res.stdout.split(/\r?\n/), {
        goneBranchCount,
        repoSlug,
        dirtyPathLimit,
      });
    },
    { exec, trustedDefaults },
  );
  return summary ?? makeSkippedSummary(item, UNSAFE_CROSS_USER_CONFIG_REASON);
}

interface LocalRepoInspectOptions {
  readonly exec: ExecPort;
  readonly timeoutMs: number;
  readonly allowCrossUser: boolean;
  readonly dirtyPathLimit: number | undefined;
  readonly trustedDefaults?: TrustedGitLineEndingDefaults | undefined;
}

async function inspectLocalRepo(
  item: RepoLocation,
  options: LocalRepoInspectOptions,
): Promise<GitWorkspaceSummary> {
  const { exec, timeoutMs, allowCrossUser, dirtyPathLimit, trustedDefaults } = options;
  if (allowCrossUser) {
    return await inspectLocalCrossUserRepo(item, exec, timeoutMs, dirtyPathLimit, trustedDefaults);
  }

  const cfgCheck = await checkLocalRepoConfig(item.path, exec, timeoutMs);
  if (cfgCheck.kind === "filter") {
    return makeSkippedSummary(item, FILTER_SKIP_REASON, cfgCheck.repoSlug);
  }
  if (cfgCheck.kind !== "ok") {
    return makeErrorSummary(item, `git config check failed: ${cfgCheck.detail}`);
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
    { timeoutMs, env: { GIT_NO_LAZY_FETCH: "1" } },
  );
  if (execFailed(res)) {
    return makeErrorSummary(item, formatExecError(res));
  }

  let goneBranchCount: number | undefined;
  if (!item.isWorktree) {
    const gone = await probeLocalGoneBranches(item.path, exec, timeoutMs);
    goneBranchCount = gone.ok ? gone.count : undefined;
  }
  return parsePorcelainBlock(item.path, item.isWorktree, res.stdout.split(/\r?\n/), {
    goneBranchCount,
    repoSlug: cfgCheck.repoSlug,
    dirtyPathLimit,
  });
}

function finalizeWorkspaceResult(
  target: TargetConfig,
  all: GitWorkspaceSummary[],
  unavailableRoots: readonly string[],
  meta: {
    readonly includeClean: boolean;
    readonly durationMs: number;
    readonly partial?: boolean | undefined;
    readonly error?: string | undefined;
  },
): GitWorkspacesResult {
  all.sort((a, b) => a.path.localeCompare(b.path));
  const workspaces = meta.includeClean ? all : all.filter(isInterestingWorkspace);
  const failedCount = all.filter((w) => w.error !== undefined).length;
  return {
    target: target.name,
    online: true,
    durationMs: meta.durationMs,
    ...(meta.partial ? { partial: true } : {}),
    ...(meta.error === undefined ? {} : { error: meta.error }),
    scannedCount: all.length,
    failedCount,
    ...(unavailableRoots.length === 0 ? {} : { unavailableRoots }),
    workspaces,
  };
}

async function probeLocalWorkspaces(
  target: TargetConfig,
  roots: readonly string[],
  maxRepos: number,
  options: {
    readonly exec: ExecPort;
    readonly includeClean: boolean;
    readonly startedAt: number;
    readonly dirtyPathLimit: number | undefined;
  },
): Promise<GitWorkspacesResult> {
  const state: DiscoveryState = { seen: new Set(), out: [], limit: maxRepos };
  const unavailableRoots: string[] = [];
  for (const root of roots) {
    const ok = await discoverLocalGitDirs(root, 0, state);
    if (!ok) unavailableRoots.push(root);
  }

  const all: GitWorkspaceSummary[] = [];
  const perRepoTimeout = Math.min(4000, target.timeoutMs);
  const allowCrossUser = Boolean(target.allowCrossUserGitRepos);
  const trustedDefaults =
    allowCrossUser && state.out.length > 0
      ? await readTrustedGitLineEndingDefaults(options.exec, perRepoTimeout)
      : undefined;
  let cursor = 0;
  const workerCount = Math.min(LOCAL_GIT_CONCURRENCY, state.out.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < state.out.length) {
      const index = cursor;
      cursor += 1;
      const item = state.out[index];
      if (item !== undefined) {
        all.push(
          await inspectLocalRepo(item, {
            exec: options.exec,
            timeoutMs: perRepoTimeout,
            allowCrossUser,
            dirtyPathLimit: options.dirtyPathLimit,
            trustedDefaults,
          }),
        );
      }
    }
  });
  await Promise.all(workers);

  return finalizeWorkspaceResult(target, all, unavailableRoots, {
    includeClean: options.includeClean,
    durationMs: Date.now() - options.startedAt,
  });
}

export async function probeGitWorkspaces(
  target: TargetConfig,
  options: ProbeWorkspacesOptions = {},
): Promise<GitWorkspacesResult> {
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();
  const roots = collectRoots(target);
  const maxRepos = Math.max(1, Math.min(500, options.maxRepos ?? 100));
  const includeClean = options.includeClean ?? false;
  const maxDirtyPaths = Math.max(
    1,
    Math.min(MAX_DIRTY_PATHS, options.maxDirtyPaths ?? DEFAULT_MAX_DIRTY_PATHS),
  );
  const dirtyPathLimit = options.includeDirtyPaths ? maxDirtyPaths : undefined;

  if (roots.length === 0) {
    return finalizeWorkspaceResult(target, [], [], {
      includeClean,
      durationMs: Date.now() - startedAt,
    });
  }

  if (target.transport === "local") {
    return await probeLocalWorkspaces(target, roots, maxRepos, {
      exec,
      includeClean,
      startedAt,
      dirtyPathLimit,
    });
  }

  const allowCrossUser = Boolean(target.allowCrossUserGitRepos);
  const res =
    target.transport === "wsl-interop" || target.os === "windows"
      ? await runPowerShellProbe(
          exec,
          target,
          buildWindowsWorkspaceScript(roots, maxRepos, allowCrossUser, dirtyPathLimit),
        )
      : await runRemotePosixProbe(
          exec,
          target,
          buildPosixWorkspaceCommand(roots, maxRepos, target.os, allowCrossUser, dirtyPathLimit),
        );

  const durationMs = Date.now() - startedAt;
  const parsed = parseRemoteOutput(res.stdout, dirtyPathLimit);

  const failed = execFailed(res);
  const canReturnPartial =
    (res.timedOut || res.truncated) &&
    (parsed.workspaces.length > 0 || parsed.unavailableRoots.length > 0);
  if (failed && !canReturnPartial) {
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

  return finalizeWorkspaceResult(
    target,
    parsed.workspaces.slice(0, maxRepos),
    parsed.unavailableRoots,
    {
      includeClean,
      durationMs,
      ...(failed ? { partial: true, error: formatExecError(res) } : {}),
    },
  );
}
