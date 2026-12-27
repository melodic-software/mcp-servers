import type { TargetConfig } from "../config.ts";
import { MAX_SCAN_DEPTH, SKIP_DIRS } from "./git-discovery.ts";
import {
  buildPosixCrossUserGuardSnippet,
  buildWindowsCrossUserGuardSnippet,
} from "./git-safety-scripts.ts";
import { quotePowerShellLiteral, shellSingleQuote } from "./shell-exec.ts";

export const MAX_HYGIENE_REPOS = 500;
export const JOURNAL_ERR_CAP = 1000;
const MAX_RETURNED_TASKS = 100;

export const SYSTEMD_UNIT_TYPES = ["service", "timer", "socket", "path", "scope"] as const;
export type SystemdUnitType = (typeof SYSTEMD_UNIT_TYPES)[number];
export const DEFAULT_SYSTEMD_UNIT_TYPES: readonly SystemdUnitType[] = ["service", "timer"];

export const SYSTEMD_MARKERS = {
  available: "===SYSTEMD_AVAIL===",
  unitTypes: "===SYSTEMD_UNIT_TYPES===",
  timers: "===SYSTEMD_TIMERS===",
  failed: "===SYSTEMD_FAILED===",
  recentErr: "===SYSTEMD_RECENT_ERR===",
} as const;

const SYSTEMD_JOURNAL_SINCE = "24 hours ago";
const SYSTEMD_JOURNAL_PRIORITY = "err";
const SYSTEMD_JOURNAL_OUTPUT_FORMAT = "json";
const SYSTEMD_JOURNAL_OUTPUT_FIELDS = "PRIORITY";

export function isSystemdUnitType(value: string): value is SystemdUnitType {
  return (SYSTEMD_UNIT_TYPES as readonly string[]).includes(value);
}

export function normalizeSystemdUnitTypes(
  input?: readonly SystemdUnitType[],
): readonly SystemdUnitType[] {
  if (input === undefined || input.length === 0) {
    return [...DEFAULT_SYSTEMD_UNIT_TYPES];
  }
  const selected = new Set<SystemdUnitType>(input);
  const normalized = SYSTEMD_UNIT_TYPES.filter((unitType) => selected.has(unitType));
  return normalized.length > 0 ? normalized : [...DEFAULT_SYSTEMD_UNIT_TYPES];
}

export function buildSystemdFailedUnitsArgs(
  unitTypes: readonly SystemdUnitType[],
): readonly string[] {
  const normalized = normalizeSystemdUnitTypes(unitTypes);
  return [
    "--user",
    "list-units",
    "--failed",
    `--type=${normalized.join(",")}`,
    "--no-legend",
    "--no-pager",
    "--plain",
  ];
}

export function buildJournalctlRecentErrorArgs(
  unitTypes: readonly SystemdUnitType[],
): readonly string[] {
  const normalized = normalizeSystemdUnitTypes(unitTypes);
  return [
    "--user",
    "--since",
    SYSTEMD_JOURNAL_SINCE,
    "-p",
    SYSTEMD_JOURNAL_PRIORITY,
    ...normalized.map((unitType) => `--unit=*.${unitType}`),
    "--no-pager",
    "-q",
    "-n",
    String(JOURNAL_ERR_CAP),
    "-o",
    SYSTEMD_JOURNAL_OUTPUT_FORMAT,
    `--output-fields=${SYSTEMD_JOURNAL_OUTPUT_FIELDS}`,
  ];
}

function buildPosixSystemdSnippet(
  unitTypes: readonly SystemdUnitType[] = DEFAULT_SYSTEMD_UNIT_TYPES,
): string {
  const normalized = normalizeSystemdUnitTypes(unitTypes);
  const unitTypesCsv = normalized.join(",");
  const journalUnitFlags = normalized
    .map((unitType) => `--unit=${shellSingleQuote(`*.${unitType}`)}`)
    .join(" ");

  return [
    'if [ -z "$XDG_RUNTIME_DIR" ] && [ -d "/run/user/$(id -u)" ]; then',
    '  export XDG_RUNTIME_DIR="/run/user/$(id -u)"',
    "fi",
    "if command -v systemctl >/dev/null 2>&1; then",
    '  timer_err="$(mktemp)"',
    '  timer_out="$(systemctl --user list-timers --all --no-legend --no-pager 2>"$timer_err")"',
    "  trc=$?",
    '  if [ "$trc" -eq 0 ]; then',
    `    printf "${SYSTEMD_MARKERS.available}\\t1\\n"`,
    `    printf "${SYSTEMD_MARKERS.unitTypes}\\t%s\\n" ${shellSingleQuote(unitTypesCsv)}`,
    '    tcount="$(printf "%s\\n" "$timer_out" | awk \'NF>0{c++} END{print c+0}\')"',
    `    printf "${SYSTEMD_MARKERS.timers}\\t%s\\n" "$tcount"`,
    `    systemctl --user list-units --failed --type=${unitTypesCsv} --no-legend --no-pager --plain 2>/dev/null | awk 'NF>0{printf "${SYSTEMD_MARKERS.failed}\\t%s\\n", $1}'`,
    "    if command -v journalctl >/dev/null 2>&1; then",
    `      jout="$(journalctl --user --since ${shellSingleQuote(SYSTEMD_JOURNAL_SINCE)} -p ${SYSTEMD_JOURNAL_PRIORITY} ${journalUnitFlags} --no-pager -q -n ${JOURNAL_ERR_CAP} -o ${SYSTEMD_JOURNAL_OUTPUT_FORMAT} --output-fields=${SYSTEMD_JOURNAL_OUTPUT_FIELDS} 2>/dev/null)"`,
    "      if [ $? -eq 0 ]; then",
    '        jcount="$(printf "%s\\n" "$jout" | awk \'NF>0{c++} END{print c+0}\')"',
    `        printf "${SYSTEMD_MARKERS.recentErr}\\t%s\\n" "$jcount"`,
    "      fi",
    "    fi",
    "  else",
    "    tnote=\"$(head -n 1 \"$timer_err\" 2>/dev/null | tr '\\t\\r\\n' '   ')\"",
    `    printf "${SYSTEMD_MARKERS.available}\\t0\\t%s\\n" "$tnote"`,
    "  fi",
    '  rm -f "$timer_err"',
    "else",
    `  printf "${SYSTEMD_MARKERS.available}\\t0\\tsystemctl not found\\n"`,
    "fi",
  ].join("\n");
}

function buildPosixGoneBranchSnippet(allowCrossUser: boolean): string {
  const innerProbe = allowCrossUser
    ? [
        'd="$1"',
        buildPosixCrossUserGuardSnippet(),
        'priv="$(mktemp -d)" && [ -n "$priv" ] && [ -d "$priv" ] || { printf "===GONE===\\t%s\\tfailed\\t0\\n" "$d"; exit 0; }',
        'chmod 700 "$priv" 2>/dev/null || true',
        'errf="$(mktemp)" && [ -n "$errf" ] && [ -f "$errf" ] || { rm -rf "$priv"; printf "===GONE===\\t%s\\tfailed\\t0\\n" "$d"; exit 0; }',
        'trap \'rm -rf "$priv" "$errf"\' EXIT',
        'if ! prepare_cross_user_gitdir "$d" "$priv"; then',
        '  printf "===GONE===\\t%s\\tfilter\\t0\\n" "$d"',
        "  exit 0",
        "fi",
        'safe_dir="$(cd "$d" 2>/dev/null && pwd -P)"',
        'if [ -z "$safe_dir" ]; then',
        '  printf "===GONE===\\t%s\\tfilter\\t0\\n" "$d"',
        "  exit 0",
        "fi",
        'refs="$(GIT_NO_LAZY_FETCH=1 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null LC_ALL=C GIT_DIR="$priv" GIT_OBJECT_DIRECTORY="$XU_OBJECTS" git -c "safe.directory=$safe_dir" --no-optional-locks -c core.fsmonitor=false for-each-ref --format=\'%(worktreepath)%09%(upstream:track)\' refs/heads 2>"$errf")"',
        "rrc=$?",
        'if [ "$rrc" -ne 0 ]; then',
        '  if grep -Eiq "dubious ownership|safe\\.directory|permission denied|access is denied" "$errf"; then',
        '    printf "===GONE===\\t%s\\taccess-denied\\t0\\n" "$d"',
        "  else",
        '    printf "===GONE===\\t%s\\tfailed\\t0\\n" "$d"',
        "  fi",
        "  exit 0",
        "fi",
        'gone="$(printf "%s\\n" "$refs" | awk -F \'\\t\' \'$1=="" && $2=="[gone]" {c++} END {print c+0}\')"',
        'printf "===GONE===\\t%s\\tok\\t%s\\n" "$d" "$gone"',
      ].join("\n")
    : [
        'd="$1"',
        'errf="$(mktemp)"',
        "trap 'rm -f \"$errf\"' EXIT",
        'cfg="$(GIT_NO_LAZY_FETCH=1 git --no-optional-locks -C "$d" config --show-scope --list --includes 2>"$errf")"',
        "crc=$?",
        'if [ "$crc" -ne 0 ]; then',
        '  if grep -Eiq "dubious ownership|safe\\.directory|permission denied|access is denied" "$errf"; then',
        '    printf "===GONE===\\t%s\\taccess-denied\\t0\\n" "$d"',
        "  else",
        '    printf "===GONE===\\t%s\\tfailed\\t0\\n" "$d"',
        "  fi",
        "  exit 0",
        "fi",
        'printf "%s\\n" "$cfg" | LC_ALL=C grep -Eq "^(local|worktree)[[:space:]]+(filter\\.|lfs\\.extension\\.)"',
        "grc=$?",
        'if [ "$grc" -eq 0 ]; then',
        '  printf "===GONE===\\t%s\\tfilter\\t0\\n" "$d"',
        "  exit 0",
        "fi",
        'if [ "$grc" -gt 1 ]; then',
        '  printf "===GONE===\\t%s\\tfailed\\t0\\n" "$d"',
        "  exit 0",
        "fi",
        'refs="$(GIT_NO_LAZY_FETCH=1 LC_ALL=C git --no-optional-locks -c core.fsmonitor=false -C "$d" for-each-ref --format=\'%(worktreepath)%09%(upstream:track)\' refs/heads 2>"$errf")"',
        "rrc=$?",
        'if [ "$rrc" -ne 0 ]; then',
        '  if grep -Eiq "dubious ownership|safe\\.directory|permission denied|access is denied" "$errf"; then',
        '    printf "===GONE===\\t%s\\taccess-denied\\t0\\n" "$d"',
        "  else",
        '    printf "===GONE===\\t%s\\tfailed\\t0\\n" "$d"',
        "  fi",
        "  exit 0",
        "fi",
        'gone="$(printf "%s\\n" "$refs" | awk -F \'\\t\' \'$1=="" && $2=="[gone]" {c++} END {print c+0}\')"',
        'printf "===GONE===\\t%s\\tok\\t%s\\n" "$d" "$gone"',
      ].join("\n");

  const skipPattern = [...SKIP_DIRS]
    .filter((name) => name !== ".git")
    .map((name) => `*/${name}`)
    .join("|");

  return [
    'root="$1"',
    'if [ -n "$root" ]; then',
    '  if [ ! -d "$root" ] || [ -L "$root" ] || [ ! -r "$root" ]; then',
    '    printf "===UNAVAILABLE===\\t%s\\n" "$root"',
    "  else",
    '    tmp="$(mktemp)"',
    "    trap 'rm -f \"$tmp\"' EXIT",
    "    count=0",
    "    seen_list=''",
    "    walk() {",
    '      local d="$1" depth="$2" child',
    `      [ "$count" -ge ${MAX_HYGIENE_REPOS} ] && return`,
    '      if [ -e "$d/.git" ]; then',
    '        if [ -d "$d/.git" ]; then',
    '          case "$seen_list" in *"|$d|"*) return ;; esac',
    '          seen_list="$seen_list|$d|"',
    '          printf "%s\\0" "$d" >> "$tmp"',
    "          count=$((count + 1))",
    "        fi",
    "        return",
    "      fi",
    `      [ "$depth" -ge ${MAX_SCAN_DEPTH} ] && return`,
    '      for child in "$d"/*; do',
    `        [ "$count" -ge ${MAX_HYGIENE_REPOS} ] && return`,
    '        [ -d "$child" ] && [ ! -L "$child" ] || continue',
    `        case "$child" in ${skipPattern}) continue ;; esac`,
    '        walk "$child" $((depth + 1))',
    "      done",
    "    }",
    '    walk "$root" 0',
    '    if [ "$count" -gt 0 ]; then',
    `      xargs -0 -P 8 -I{} sh -c ${shellSingleQuote(innerProbe)} _ {} < "$tmp"`,
    "    fi",
    "  fi",
    "fi",
  ].join("\n");
}

export interface PosixHygieneCommandOptions {
  readonly systemdUnitTypes?: readonly SystemdUnitType[] | undefined;
}

export function buildPosixHygieneCommand(
  target: TargetConfig,
  options: PosixHygieneCommandOptions = {},
): string {
  const parts: string[] = [];
  if (target.os === "linux") {
    parts.push(buildPosixSystemdSnippet(normalizeSystemdUnitTypes(options.systemdUnitTypes)));
  }
  if (target.reposRoot !== undefined) {
    parts.push(buildPosixGoneBranchSnippet(Boolean(target.allowCrossUserGitRepos)));
  }
  const script = parts.length > 0 ? parts.join("\n") : ":";
  const b64 = Buffer.from(script, "utf8").toString("base64");
  const decodeFlag = target.os === "darwin" ? "-D" : "-d";
  const rootArg = target.reposRoot === undefined ? "" : ` ${shellSingleQuote(target.reposRoot)}`;
  return `printf %s ${b64} | base64 ${decodeFlag} | sh -s --${rootArg}`;
}

export interface WindowsHostHygieneScriptOptions {
  readonly taskAuthor?: string | undefined;
  readonly includeHealthyTasks: boolean;
  readonly vhdxSearchRoots?: readonly string[] | undefined;
}

function buildWindowsGoneCheckFn(allowCrossUser: boolean): string {
  if (!allowCrossUser) {
    return `
function Check-GoneRepo([string]$d) {
  if (-not $hasGit) {
    $script:failed++
    return
  }
  $global:LASTEXITCODE = 1
  $cfgRes = Split-GitOut @(& git --no-optional-locks -C $d config --show-scope --list --includes 2>&1)
  if ($LASTEXITCODE -ne 0) {
    if ($cfgRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { $script:accessDenied++ } else { $script:failed++ }
    return
  }
  $cfg = $cfgRes.out -join "\`n"
  if ($cfg -match '(?m)^(local|worktree)\\t(filter\\.|lfs\\.extension\\.)') {
    $script:skipped++
    return
  }
  $global:LASTEXITCODE = 1
  $refRes = Split-GitOut @(& git --no-optional-locks -c core.fsmonitor=false -C $d for-each-ref '--format=%(worktreepath)%09%(upstream:track)' refs/heads 2>&1)
  if ($LASTEXITCODE -ne 0) {
    if ($refRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { $script:accessDenied++ } else { $script:failed++ }
    return
  }
  $script:scanned++
  $gc = 0
  foreach ($rl in $refRes.out) {
    if ($rl -eq "\`t[gone]") { $gc++ }
  }
  if ($gc -gt 0) {
    $script:totalGone += $gc
    $goneRepos.Add([pscustomobject]@{ path = $d; goneCount = $gc })
  }
}`.trim();
  }

  return `
function Check-GoneRepo([string]$d) {
  if (-not $hasGit) {
    $script:failed++
    return
  }
  $xu = New-CrossUserGitEnv $d
  if ($null -eq $xu) {
    $script:skipped++
    return
  }
  $nullDev = if ([IO.Path]::DirectorySeparatorChar -eq [char]92) { 'NUL' } else { '/dev/null' }
  try {
    $env:GIT_CONFIG_NOSYSTEM = '1'
    $env:GIT_CONFIG_GLOBAL = $nullDev
    $env:GIT_DIR = $xu.priv
    $env:GIT_OBJECT_DIRECTORY = $xu.objects
    $global:LASTEXITCODE = 1
    $refRes = Split-GitOut @(& git -c ("safe.directory=" + $xu.safeDir) --no-optional-locks -c core.fsmonitor=false for-each-ref '--format=%(worktreepath)%09%(upstream:track)' refs/heads 2>&1)
    if ($LASTEXITCODE -ne 0) {
      if ($refRes.err -match 'dubious ownership|safe\\.directory|permission denied|access is denied') { $script:accessDenied++ } else { $script:failed++ }
      return
    }
    $script:scanned++
    $gc = 0
    foreach ($rl in $refRes.out) {
      if ($rl -eq "\`t[gone]") { $gc++ }
    }
    if ($gc -gt 0) {
      $script:totalGone += $gc
      $goneRepos.Add([pscustomobject]@{ path = $d; goneCount = $gc })
    }
  } finally {
    $env:GIT_CONFIG_NOSYSTEM = $null
    $env:GIT_CONFIG_GLOBAL = $null
    $env:GIT_DIR = $null
    $env:GIT_OBJECT_DIRECTORY = $null
    Remove-CrossUserGitEnv $xu.priv
  }
}`.trim();
}

export function buildWindowsGoneBranchesScript(reposRoot: string, allowCrossUser = false): string {
  const rootLiteral = quotePowerShellLiteral(reposRoot);
  const skipList = [...SKIP_DIRS].map(quotePowerShellLiteral).join(",");
  const crossUserHelper = allowCrossUser ? `${buildWindowsCrossUserGuardSnippet()}\n` : "";
  const checkFn = buildWindowsGoneCheckFn(allowCrossUser);
  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
$env:GIT_NO_LAZY_FETCH = '1'
$env:LC_ALL = 'C'
$reposRoot = ${rootLiteral}
$skip = @(${skipList})
$goneRepos = [System.Collections.Generic.List[object]]::new()
$script:scanned = 0
$script:totalGone = 0
$script:skipped = 0
$script:accessDenied = 0
$script:failed = 0
$script:walkCount = 0
$unavailableRoot = $null
$seenRepos = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$hasGit = $null -ne (Get-Command git -ErrorAction SilentlyContinue)
${crossUserHelper}function Split-GitOut([object[]]$raw) {
  $out = @($raw | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] } | ForEach-Object { [string]$_ })
  $err = @($raw | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.ToString() }) -join "\`n"
  return [pscustomobject]@{ out = $out; err = $err }
}
${checkFn}
function Walk-HygieneDir([string]$dir, [int]$depth) {
  if ($script:walkCount -ge ${MAX_HYGIENE_REPOS}) { return }
  $gitPath = Join-Path -Path $dir -ChildPath '.git'
  if (Test-Path -LiteralPath $gitPath) {
    if ((Test-Path -LiteralPath $gitPath -PathType Container) -and $seenRepos.Add($dir)) {
      $script:walkCount++
      Check-GoneRepo $dir
    }
    return
  }
  if ($depth -ge ${MAX_SCAN_DEPTH}) { return }
  Get-ChildItem -LiteralPath $dir -Directory -ErrorAction SilentlyContinue | ForEach-Object {
    if ($script:walkCount -ge ${MAX_HYGIENE_REPOS}) { return }
    if ($_.Name.StartsWith('.') -or ($skip -contains $_.Name)) { return }
    if ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return }
    Walk-HygieneDir $_.FullName ($depth + 1)
  }
}
if (-not (Test-Path -LiteralPath $reposRoot -PathType Container)) {
  $unavailableRoot = $reposRoot
} else {
  Walk-HygieneDir $reposRoot 0
}
[pscustomobject]@{
  scannedCount = $script:scanned
  totalGoneBranches = $script:totalGone
  skippedCount = $script:skipped
  accessDeniedCount = $script:accessDenied
  failedCount = $script:failed
  unavailableRoot = $unavailableRoot
  repos = @($goneRepos.ToArray())
} | ConvertTo-Json -Depth 4 -Compress
`.trim();
}

export function buildWindowsHostHygieneScript(options: WindowsHostHygieneScriptOptions): string {
  const authorB64 = Buffer.from(options.taskAuthor ?? "", "utf8").toString("base64");
  const extraRootsB64 = Buffer.from(JSON.stringify(options.vhdxSearchRoots ?? []), "utf8").toString(
    "base64",
  );
  const includeHealthy = options.includeHealthyTasks ? "$true" : "$false";

  return `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Continue'
$vhdxSeen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$vhdxFiles = [System.Collections.Generic.List[object]]::new()
function Add-Vhdx([string]$fullPath, [string]$label) {
  if ([string]::IsNullOrWhiteSpace($fullPath)) { return }
  try {
    $resolved = [IO.Path]::GetFullPath($fullPath)
    if (-not $vhdxSeen.Add($resolved)) { return }
    $item = Get-Item -LiteralPath $resolved -Force -ErrorAction Stop
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
    $sparse = [bool]($item.Attributes -band [IO.FileAttributes]::SparseFile)
    $vhdxFiles.Add([pscustomobject]@{
      label = $label
      fileName = $item.Name
      sizeGb = [math]::Round($item.Length / 1GB, 2)
      sparse = $sparse
    })
  } catch {}
}
function Scan-VhdxDir([string]$dir, [int]$depth, [string]$labelPrefix, [bool]$allowRootReparse = $false) {
  if ([string]::IsNullOrWhiteSpace($dir) -or $depth -gt 3) { return }
  try {
    $di = Get-Item -LiteralPath $dir -Force -ErrorAction Stop
    if (-not $di.PSIsContainer) { return }
    if (($di.Attributes -band [IO.FileAttributes]::ReparsePoint) -and -not ($allowRootReparse -and $depth -eq 0)) { return }
    foreach ($f in @(Get-ChildItem -LiteralPath $di.FullName -Filter '*.vhdx' -File -ErrorAction SilentlyContinue)) {
      if ($f.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
      Add-Vhdx $f.FullName $labelPrefix
    }
    if ($depth -lt 3) {
      foreach ($sub in @(Get-ChildItem -LiteralPath $di.FullName -Directory -ErrorAction SilentlyContinue)) {
        if ($sub.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        $nextLabel = if ($labelPrefix -ne '') { $labelPrefix + '/' + $sub.Name } else { $sub.Name }
        Scan-VhdxDir $sub.FullName ($depth + 1) $nextLabel $false
      }
    }
  } catch {}
}
try {
  Get-ChildItem -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss' -ErrorAction SilentlyContinue | ForEach-Object {
    $props = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
    if ($null -ne $props -and -not [string]::IsNullOrWhiteSpace($props.BasePath)) {
      $bp = ([string]$props.BasePath) -replace '^\\\\\\\\\\?\\\\', ''
      $dist = if (-not [string]::IsNullOrWhiteSpace($props.DistributionName)) { [string]$props.DistributionName } else { $_.PSChildName }
      $cand = Join-Path -Path $bp -ChildPath 'ext4.vhdx'
      if (Test-Path -LiteralPath $cand -PathType Leaf) { Add-Vhdx $cand $dist }
    }
  }
} catch {}
if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
  foreach ($rel in @('wsl', 'Docker\\wsl')) {
    $base = Join-Path -Path $env:LOCALAPPDATA -ChildPath $rel
    Scan-VhdxDir $base 0 ($rel -replace '\\\\', '/') $true
  }
}
if ('${extraRootsB64}' -ne 'W10=') {
  $parsedVhdxRoots = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${extraRootsB64}')) | ConvertFrom-Json
  foreach ($xr in @($parsedVhdxRoots)) {
    $xrStr = [string]$xr
    if (-not [string]::IsNullOrWhiteSpace($xrStr)) {
      $leaf = Split-Path -Path $xrStr.TrimEnd('\\', '/') -Leaf
      Scan-VhdxDir $xrStr 0 $leaf $false
    }
  }
}
$authorFilter = if ('${authorB64}' -ne '') { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${authorB64}')) } else { '' }
$includeHealthy = ${includeHealthy}
$healthyCodes = @(0, 267008, 267009, 267010, 267011)
$tasksAvailable = $true
$tasksNote = $null
$taskTotal = 0
$taskRunning = 0
$taskUnhealthy = 0
$taskList = [System.Collections.Generic.List[object]]::new()
try {
  $allTasks = @(Get-ScheduledTask -ErrorAction Stop)
  foreach ($t in $allTasks) {
    $author = if ($null -ne $t.Author) { [string]$t.Author } else { '' }
    if ($authorFilter -ne '' -and $author.IndexOf($authorFilter, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
    $taskTotal++
    $state = [string]$t.State
    $lastResult = [int64]0
    $lastRun = $null
    try {
      $info = Get-ScheduledTaskInfo -InputObject $t -ErrorAction Stop
      $lastResult = [int64]$info.LastTaskResult
      if ($null -ne $info.LastRunTime -and $info.LastRunTime.Year -gt 1999) {
        $lastRun = $info.LastRunTime.ToUniversalTime().ToString('o')
      }
    } catch {}
    $isRunning = ($state -eq 'Running') -or ($lastResult -eq 267009)
    if ($isRunning) { $taskRunning++ }
    $isUnhealthy = (-not $isRunning) -and ($healthyCodes -notcontains $lastResult)
    if ($isUnhealthy) { $taskUnhealthy++ }
    if (($includeHealthy -or $isUnhealthy) -and $taskList.Count -lt ${MAX_RETURNED_TASKS}) {
      $taskList.Add([pscustomobject]@{
        name = [string]$t.TaskName
        path = [string]$t.TaskPath
        state = $state
        lastTaskResult = $lastResult
        lastRunTime = $lastRun
        author = if ($author -ne '') { $author } else { $null }
      })
    }
  }
} catch {
  $tasksAvailable = $false
  $tasksNote = $_.Exception.Message
}
[pscustomobject]@{
  vhdx = @($vhdxFiles.ToArray())
  scheduledTasks = [pscustomobject]@{
    available = $tasksAvailable
    totalCount = $taskTotal
    runningCount = $taskRunning
    unhealthyCount = $taskUnhealthy
    tasks = @($taskList.ToArray())
    note = $tasksNote
  }
} | ConvertTo-Json -Depth 5 -Compress
`.trim();
}
