import type { TargetConfig } from "../config.ts";
import { type ExecPort, formatExecError, nodeExecPort, runRemotePosixProbe } from "../exec.ts";
import {
  BARE_CANDIDATE,
  bareCheckoutError,
  buildPosixBareCheckoutHelper,
  buildWindowsBareCheckoutHelpers,
  crossUserBareCheckoutScope,
  GIT_FATAL_EXIT,
  localBareCheckoutScope,
} from "./bare-checkout.ts";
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
import {
  buildPosixConfigListSlugAwk,
  buildPosixIniSlugAwk,
  buildWindowsOriginSlugPsHelper,
  extractOriginSlugFromSanitizedConfig,
} from "./repo-slug.ts";
import {
  execFailed,
  quotePowerShellLiteral,
  runPowerShellProbe,
  shellSingleQuote,
} from "./shell-exec.ts";
import {
  FILTER_SKIP_REASON,
  type GitWorkspaceSummary,
  isInterestingWorkspace,
  makeErrorSummary,
  makeSkippedSummary,
  parsePorcelainBlock,
  parseRemoteOutput,
  TRUNCATED_MARKER,
} from "./workspace-summary.ts";

export const DEFAULT_MAX_REPOS = 250;
export const MAX_REPOS_LIMIT = 500;

export interface GitWorkspacesResult {
  readonly target: string;
  readonly online: boolean;
  readonly durationMs: number;
  readonly partial?: boolean | undefined;
  readonly error?: string | undefined;
  readonly truncated: boolean;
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
  const checkBareCheckout = buildPosixBareCheckoutHelper(allowCrossUser);
  const summarize = `printf "%s\\n" "$out" | ${buildPosixStatusSummaryAwk(dirtyPathLimit)}`;
  const innerProbe = allowCrossUser
    ? [
        'd="$1"',
        "wt=0",
        '[ -f "$d/.git" ] && wt=1',
        buildPosixCrossUserGuardSnippet(),
        checkBareCheckout,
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
        'set -- "$priv/config"',
        '[ -f "$priv/config.worktree" ] && set -- "$@" "$priv/config.worktree"',
        `slug="$(LC_ALL=C awk '${buildPosixIniSlugAwk()}' "$@" 2>/dev/null)"`,
        'export GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_DIR="$priv" GIT_OBJECT_DIRECTORY="$XU_OBJECTS" GIT_INDEX_FILE="$XU_INDEX"',
        `if LC_ALL=C grep -Eiq '${BARE_CANDIDATE}' "$@"; then`,
        '  check_bare_checkout -c "safe.directory=$safe_dir" --no-optional-locks',
        "fi",
        'set -- -c "safe.directory=$safe_dir" --no-optional-locks -c core.fsmonitor=false',
        '[ "$XU_EXCLUDES_SET" = "1" ] && set -- "$@" -c "core.excludesFile=$XU_EXCLUDES"',
        '[ "$XU_ATTRS_SET" = "1" ] && set -- "$@" -c "core.attributesFile=$XU_ATTRS"',
        'out="$(git "$@" --work-tree="$safe_dir" status --porcelain=v2 --branch --ignore-submodules=all 2>/dev/null)"',
        "rc=$?",
        'if [ "$rc" -ne 0 ]; then',
        '  printf "===REPO===\\t%s\\t%s\\texit-%s\\t\\t\\t0\\t0\\t0\\t\\n" "$d" "$wt" "$rc"',
        "  exit 0",
        "fi",
        'gone=""',
        'if [ "$wt" = "0" ]; then',
        '  refs="$(LC_ALL=C git -c "safe.directory=$safe_dir" --no-optional-locks -c core.fsmonitor=false for-each-ref --format=\'%(worktreepath)%09%(upstream:track)\' refs/heads 2>/dev/null)"',
        "  if [ $? -eq 0 ]; then",
        '    gone="$(printf "%s\\n" "$refs" | awk -F \'\\t\' \'$1=="" && $2=="[gone]" {c++} END {print c+0}\')"',
        "  fi",
        "fi",
        summarize,
      ].join("\n")
    : [
        'd="$1"',
        "wt=0",
        '[ -f "$d/.git" ] && wt=1',
        checkBareCheckout,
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
        `  if [ "$rc" -eq ${GIT_FATAL_EXIT} ]; then check_bare_checkout --no-optional-locks -C "$d"; fi`,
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
    `max_repos=${maxRepos}`,
    "count=0",
    "seen_list=''",
    "walk() {",
    '  local d="$1" depth="$2" child',
    '  [ "$count" -gt "$max_repos" ] && return',
    '  if [ -e "$d/.git" ]; then',
    '    case "$seen_list" in *"|$d|"*) return ;; esac',
    '    seen_list="$seen_list|$d|"',
    "    count=$((count + 1))",
    `    if [ "$count" -gt "$max_repos" ]; then printf "${TRUNCATED_MARKER}\\n"; return; fi`,
    '    printf "%s\\0" "$d" >> "$tmp"',
    "    return",
    "  fi",
    `  [ "$depth" -ge ${MAX_SCAN_DEPTH} ] && return`,
    `  for child in "\${d%/}"/*; do`,
    '    [ "$count" -gt "$max_repos" ] && return',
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
    $kind = 'exit-' + $LASTEXITCODE
    if ($stRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { $kind = 'access-denied' }
    elseif ($LASTEXITCODE -eq ${GIT_FATAL_EXIT}) {
      $scope = Get-BareScope -C $d
      if ($scope) { Write-BareCheckout $scope; return }
    }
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
    $slug = Get-OriginSlugFromIni $xu.config
    if ($xu.config -match '(?m)${BARE_CANDIDATE}') {
      $scope = Get-BareScope -c ("safe.directory=" + $xu.safeDir)
      if ($scope -and (!$xu.linked -or $scope -eq 'worktree')) { Write-BareCheckout $scope; return }
    }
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
        `$script:xuCfgPrefix = "[core]\`n"`,
        "$script:xuExtraArgs = @()",
        "if ($hasGit) {",
        "  $defaults = @{ autocrlf = '^(true|false|input)$'; eol = '^(lf|crlf|native)$' }",
        "  foreach ($key in $defaults.Keys) {",
        '    $v = @(& git config --global --includes --get "core.$key" 2>$null)[-1]',
        '    if ([string]::IsNullOrWhiteSpace($v)) { $v = @(& git config --system --includes --get "core.$key" 2>$null)[-1] }',
        "    $v = ([string]$v).Trim().ToLowerInvariant()",
        `    if ($v -match $defaults[$key]) { $script:xuCfgPrefix += "$key = $v\`n" }`,
        "  }",
        "  foreach ($pk in @('core.excludesFile', 'core.attributesFile')) {",
        "    $global:LASTEXITCODE = 1",
        "    $pv = @(& git config --global --includes --type=path --get $pk 2>$null)",
        "    if ($LASTEXITCODE -ne 0) { $global:LASTEXITCODE = 1; $pv = @(& git config --system --includes --type=path --get $pk 2>$null) }",
        "    if ($LASTEXITCODE -eq 0 -and $pv.Count -le 1) {",
        "      $pStr = if ($pv.Count -eq 1) { [string]$pv[0] } else { '' }",
        "      if ($pStr -eq '' -or ($pStr -notmatch '[\\r\\n\\0]' -and $pStr -notmatch '^([\\\\/]{2}|\\\\\\?\\?\\\\)' -and (Test-Path -LiteralPath $pStr -PathType Leaf))) {",
        '        $script:xuExtraArgs += "-c", "$pk=$pStr"',
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n")
    : "";
  const inspectFn = buildWindowsWorkspaceInspectFn(allowCrossUser, dirtyPathLimit);
  const slugHelper = buildWindowsOriginSlugPsHelper(allowCrossUser ? "ini" : "list");
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
$env:GIT_NO_LAZY_FETCH = '1'
$env:LC_ALL = 'C'
$roots = @(${literalList})
$skip = @(${skipList})
$maxRepos = ${maxRepos}
$repos = [ordered]@{}
function Walk-Dir([string]$dir, [int]$depth) {
  $gitPath = Join-Path $dir '.git'
  if (Test-Path -LiteralPath $gitPath) {
    $repos[$dir] = [int](Test-Path -LiteralPath $gitPath -PathType Leaf)
    return
  }
  if ($depth -ge ${MAX_SCAN_DEPTH}) { return }
  foreach ($child in Get-ChildItem -LiteralPath $dir -Directory -ErrorAction SilentlyContinue) {
    if ($repos.Count -gt $maxRepos) { break }
    if ($child.Name.StartsWith('.') -or $skip -contains $child.Name -or $child.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    Walk-Dir $child.FullName ($depth + 1)
  }
}
foreach ($root in $roots) {
  if ($repos.Count -gt $maxRepos) { break }
  if (-not (Test-Path -LiteralPath $root -PathType Container)) {
    Write-Output ("===UNAVAILABLE===\`t" + $root)
    continue
  }
  Walk-Dir $root 0
}
if ($repos.Count -gt $maxRepos) {
  Write-Output '${TRUNCATED_MARKER}'
  $repos.RemoveAt($maxRepos)
}
$hasGit = $null -ne (Get-Command git -ErrorAction SilentlyContinue)
${crossUserHelper}${slugHelper}
function Split-GitOutput([object[]]$raw) {
  $out, $err = $raw.Where({ $_ -is [string] }, 'Split')
  return @{ out = $out; err = $err -join "\`n" }
}
${buildWindowsBareCheckoutHelpers()}
${inspectFn}
foreach ($dir in $repos.Keys) { Inspect-Repo $dir $repos[$dir] }
`.trim();
}

function collectRoots(target: TargetConfig): string[] {
  const roots = new Set<string>();
  for (const root of [target.reposRoot, ...target.worktreeRoots]) {
    if (root === undefined) continue;
    const trimmed = root.replace(/[\\/]+$/, "");
    roots.add(
      trimmed === "" || /^[A-Za-z]:$/.test(trimmed) ? root.slice(0, trimmed.length + 1) : trimmed,
    );
  }
  return [...roots];
}

function buildCrossUserStatusArgs(
  safeDir: string,
  trustedDefaults?: TrustedGitLineEndingDefaults,
): string[] {
  const args = [
    "-c",
    `safe.directory=${safeDir}`,
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
  ];
  if (trustedDefaults?.excludesFile !== undefined)
    args.push("-c", `core.excludesFile=${trustedDefaults.excludesFile}`);
  if (trustedDefaults?.attributesFile !== undefined)
    args.push("-c", `core.attributesFile=${trustedDefaults.attributesFile}`);
  args.push(
    `--work-tree=${safeDir}`,
    "status",
    "--porcelain=v2",
    "--branch",
    "--ignore-submodules=all",
  );
  return args;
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
    async (privateGit) => {
      const { env, safeDir } = privateGit;
      const repoSlug = extractOriginSlugFromSanitizedConfig(
        safety.sanitizedConfig,
        safety.sanitizedWorktreeConfig,
      );
      const bareScope = await crossUserBareCheckoutScope(item, safety, privateGit, exec, timeoutMs);
      if (bareScope !== undefined) {
        return makeErrorSummary(item, bareCheckoutError(bareScope), repoSlug);
      }
      const res = await exec.execFile("git", buildCrossUserStatusArgs(safeDir, trustedDefaults), {
        timeoutMs,
        env,
      });
      if (execFailed(res)) {
        return makeErrorSummary(item, formatExecError(res));
      }
      const gone = item.isWorktree
        ? undefined
        : await probeLocalGoneBranches(item.path, exec, timeoutMs, { safeDir, env });
      return parsePorcelainBlock(item.path, item.isWorktree, res.stdout.split(/\r?\n/), {
        goneBranchCount: gone?.ok ? gone.count : undefined,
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

  const execOptions = { timeoutMs, env: { GIT_NO_LAZY_FETCH: "1" } };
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
    execOptions,
  );
  if (res.exitCode === GIT_FATAL_EXIT && !res.timedOut && !res.truncated) {
    const scope = await localBareCheckoutScope(item, exec, timeoutMs);
    if (scope !== undefined) {
      return makeErrorSummary(item, bareCheckoutError(scope), cfgCheck.repoSlug);
    }
  }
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
    readonly truncated: boolean;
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
    ...(meta.truncated || meta.error !== undefined ? { partial: true } : {}),
    ...(meta.error === undefined ? {} : { error: meta.error }),
    truncated: meta.truncated,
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
  const state: DiscoveryState = { seen: new Set(), out: [], limit: maxRepos + 1 };
  const unavailableRoots: string[] = [];
  for (const root of roots) {
    const ok = await discoverLocalGitDirs(root, 0, state);
    if (!ok) unavailableRoots.push(root);
  }

  const repos = state.out.slice(0, maxRepos);
  const all: GitWorkspaceSummary[] = [];
  const perRepoTimeout = Math.min(4000, target.timeoutMs);
  const allowCrossUser = Boolean(target.allowCrossUserGitRepos);
  const trustedDefaults =
    allowCrossUser && repos.length > 0
      ? await readTrustedGitLineEndingDefaults(options.exec, perRepoTimeout)
      : undefined;
  let cursor = 0;
  const workerCount = Math.min(LOCAL_GIT_CONCURRENCY, repos.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < repos.length) {
      const index = cursor;
      cursor += 1;
      const item = repos[index];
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
    truncated: state.out.length > maxRepos,
  });
}

export async function probeGitWorkspaces(
  target: TargetConfig,
  options: ProbeWorkspacesOptions = {},
): Promise<GitWorkspacesResult> {
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();
  const roots = collectRoots(target);
  const maxRepos = Math.max(1, Math.min(MAX_REPOS_LIMIT, options.maxRepos ?? DEFAULT_MAX_REPOS));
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
      truncated: false,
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
  const parsed = parseRemoteOutput(res.stdout, maxRepos, dirtyPathLimit);

  const failed = execFailed(res);
  const canReturnPartial =
    (res.timedOut || res.truncated) &&
    (parsed.truncated || parsed.workspaces.length > 0 || parsed.unavailableRoots.length > 0);
  if (failed && !canReturnPartial) {
    return {
      target: target.name,
      online: false,
      durationMs,
      error: formatExecError(res),
      truncated: false,
      scannedCount: 0,
      failedCount: 0,
      workspaces: [],
    };
  }

  return finalizeWorkspaceResult(target, parsed.workspaces, parsed.unavailableRoots, {
    includeClean,
    durationMs,
    truncated: parsed.truncated,
    ...(failed ? { error: formatExecError(res) } : {}),
  });
}
