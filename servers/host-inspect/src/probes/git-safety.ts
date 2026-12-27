import type { Stats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";

export const UNSAFE_CROSS_USER_CONFIG_REASON =
  "Repository .git/config contains disallowed execution/include directives or symlinked config; skipped for cross-user read-only safety.";

const MAX_CONFIG_BYTES = 262_144;
const MAX_POINTER_BYTES = 4096;
const PARENT_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

const DANGEROUS_SECTION_PATTERN =
  /^\[\s*(?:filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)(?:[\s"\].]|$)/i;
const DANGEROUS_LFS_SECTION_PATTERN = /^\[\s*lfs\b.*extension/i;
const DANGEROUS_KEY_PATTERN =
  /^(?:[a-z0-9.-]*\.)?(?:fsmonitor|sshcommand|hookspath|pager|external|credential|uploadpack|receivepack|alias|filter|gitproxy|askpass|editor|textconv|driver|clean|smudge|process|extension|alternaterefscommand|program|cmd|command|helper)$/i;
const DANGEROUS_LFS_KEY_PATTERN = /(?:^|\.)lfs\.extension(?:\.|$)/i;

function isDangerousConfigLine(trimmed: string): boolean {
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) {
    return false;
  }
  if (trimmed.startsWith("[")) {
    return DANGEROUS_SECTION_PATTERN.test(trimmed) || DANGEROUS_LFS_SECTION_PATTERN.test(trimmed);
  }
  const eqIndex = trimmed.indexOf("=");
  const key = (eqIndex >= 0 ? trimmed.slice(0, eqIndex) : trimmed).trim();
  return DANGEROUS_KEY_PATTERN.test(key) || DANGEROUS_LFS_KEY_PATTERN.test(key);
}

export function hasDangerousGitConfigContent(raw: string): boolean {
  if (raw.includes("\0") || Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) {
    return true;
  }
  const normalized = raw
    .replace(/^\uFEFF/, "")
    .replace(/\\\r?\n/g, "")
    .replace(/\](?=[^\r\n])/g, "]\n");
  for (const line of normalized.split(/\r?\n/)) {
    if (isDangerousConfigLine(line.trim())) {
      return true;
    }
  }
  return false;
}

async function safeLstat(targetPath: string): Promise<Stats | undefined> {
  try {
    return await lstat(targetPath);
  } catch {
    return undefined;
  }
}

async function inspectPlainConfigFile(filePath: string, required: boolean): Promise<boolean> {
  const st = await safeLstat(filePath);
  if (st === undefined) {
    return !required;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) {
    return false;
  }
  try {
    const content = await readFile(filePath, "utf8");
    return !hasDangerousGitConfigContent(content);
  } catch {
    return false;
  }
}

async function readSmallPointerFile(filePath: string): Promise<string | undefined> {
  const st = await safeLstat(filePath);
  if (st === undefined || st.isSymbolicLink() || !st.isFile() || st.size > MAX_POINTER_BYTES) {
    return undefined;
  }
  try {
    const content = await readFile(filePath, "utf8");
    return content.includes("\0") ? undefined : content.trim();
  } catch {
    return undefined;
  }
}

async function resolveWorktreeGitDirs(
  repoPath: string,
): Promise<
  | { readonly ok: true; readonly gitDir: string; readonly commonDir?: string | undefined }
  | { readonly ok: false }
> {
  const rawPointer = await readSmallPointerFile(join(repoPath, ".git"));
  if (rawPointer === undefined || /[\r\n]/.test(rawPointer)) {
    return { ok: false };
  }
  const match = /^gitdir:\s*(.+)$/.exec(rawPointer);
  const rawTarget = match?.[1]?.trim();
  if (rawTarget === undefined || rawTarget === "" || PARENT_TRAVERSAL_PATTERN.test(rawTarget)) {
    return { ok: false };
  }
  const gitDir = resolve(repoPath, rawTarget);
  const gitDirStat = await safeLstat(gitDir);
  if (gitDirStat === undefined || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
    return { ok: false };
  }

  const commonFile = join(gitDir, "commondir");
  const commonStat = await safeLstat(commonFile);
  if (commonStat === undefined) {
    return { ok: true, gitDir };
  }
  const rawCommon = await readSmallPointerFile(commonFile);
  if (rawCommon === undefined || rawCommon === "" || /[\r\n]/.test(rawCommon)) {
    return { ok: false };
  }
  const commonDir = resolve(gitDir, rawCommon);
  const commonPrefix = commonDir.endsWith(sep) ? commonDir : `${commonDir}${sep}`;
  if (!gitDir.startsWith(commonPrefix)) {
    return { ok: false };
  }
  const commonDirStat = await safeLstat(commonDir);
  if (
    commonDirStat === undefined ||
    commonDirStat.isSymbolicLink() ||
    !commonDirStat.isDirectory()
  ) {
    return { ok: false };
  }
  return { ok: true, gitDir, commonDir };
}

function normalizeSafeDirectory(repoPath: string): string {
  const normalized = resolve(repoPath).replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized === "" ? "/" : normalized;
}

export async function checkLocalCrossUserRepoSafety(
  repoPath: string,
): Promise<{ readonly safe: true; readonly safeDir: string } | { readonly safe: false }> {
  const gitPath = join(repoPath, ".git");
  const gitStat = await safeLstat(gitPath);
  if (gitStat === undefined || gitStat.isSymbolicLink()) {
    return { safe: false };
  }

  if (gitStat.isDirectory()) {
    const mainSafe = await inspectPlainConfigFile(join(gitPath, "config"), true);
    const wtSafe = await inspectPlainConfigFile(join(gitPath, "config.worktree"), false);
    if (!mainSafe || !wtSafe) {
      return { safe: false };
    }
    return { safe: true, safeDir: normalizeSafeDirectory(repoPath) };
  }

  if (!gitStat.isFile()) {
    return { safe: false };
  }

  const resolved = await resolveWorktreeGitDirs(repoPath);
  if (!resolved.ok) {
    return { safe: false };
  }
  const gitCfgSafe = await inspectPlainConfigFile(
    join(resolved.gitDir, "config"),
    resolved.commonDir === undefined,
  );
  const wtCfgSafe = await inspectPlainConfigFile(join(resolved.gitDir, "config.worktree"), false);
  const commonCfgSafe =
    resolved.commonDir === undefined
      ? true
      : await inspectPlainConfigFile(join(resolved.commonDir, "config"), true);
  if (!gitCfgSafe || !wtCfgSafe || !commonCfgSafe) {
    return { safe: false };
  }
  return { safe: true, safeDir: normalizeSafeDirectory(repoPath) };
}

export function buildPosixCrossUserGuardSnippet(): string {
  const awkCheck = [
    'BEGIN{bad=0; buf=""}',
    "{",
    '  sub(/\\r$/, "")',
    '  if (NR==1) sub(/^\\357\\273\\277/, "")',
    '  if (sub(/\\\\$/, "")) { buf = buf $0; next }',
    '  line = buf $0; buf = ""',
    '  gsub(/\\]/, "]\\n", line)',
    '  n = split(line, arr, "\\n")',
    "  for (i=1; i<=n; i++) {",
    '    s = arr[i]; sub(/^[ \\t]+/, "", s); sub(/[ \\t]+$/, "", s)',
    '    if (s == "" || s ~ /^[#;]/) continue',
    "    ls = tolower(s)",
    '    if (substr(ls, 1, 1) == "[") {',
    '      if (ls ~ /^\\[[ \\t]*(filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)([ \\t"\\].]|$)/ || ls ~ /^\\[[ \\t]*lfs([^a-z0-9_]|$).*extension/) { bad=1; exit 1 }',
    "      continue",
    "    }",
    '    k = ls; sub(/=.*/, "", k); sub(/[ \\t]+$/, "", k)',
    "    if (k ~ /^([a-z0-9.-]*\\.)?(fsmonitor|sshcommand|hookspath|pager|external|credential|uploadpack|receivepack|alias|filter|gitproxy|askpass|editor|textconv|driver|clean|smudge|process|extension|alternaterefscommand|program|cmd|command|helper)$/ || k ~ /(^|\\.)lfs\\.extension(\\.|$)/) { bad=1; exit 1 }",
    "  }",
    "}",
    'END{if (buf != "" || bad) exit 1}',
  ].join("\n");

  return [
    "check_cfg_file() {",
    '  f="$1" req="$2"',
    '  if [ ! -e "$f" ] && [ ! -L "$f" ]; then [ "$req" = "0" ] && return 0 || return 1; fi',
    '  [ ! -L "$f" ] && [ -f "$f" ] && [ -r "$f" ] || return 1',
    `  sz="$(wc -c < "$f" 2>/dev/null || echo 999999)"; [ "$sz" -le ${MAX_CONFIG_BYTES} ] || return 1`,
    '  LC_ALL=C tr -d "\\000" < "$f" | wc -c | awk -v s="$sz" \'$1 != s { exit 1 }\' || return 1',
    `  LC_ALL=C awk '${awkCheck}' "$f" || return 1`,
    "}",
    "read_ptr_line() {",
    '  pf="$1"',
    '  [ ! -L "$pf" ] && [ -f "$pf" ] && [ -r "$pf" ] || return 1',
    `  psz="$(wc -c < "$pf" 2>/dev/null || echo 999999)"; [ "$psz" -le ${MAX_POINTER_BYTES} ] || return 1`,
    '  LC_ALL=C tr -d "\\000" < "$pf" | wc -c | awk -v s="$psz" \'$1 != s { exit 1 }\' || return 1',
    '  lcnt="$(awk \'END{print NR}\' "$pf" 2>/dev/null || echo 9)"',
    '  [ "$lcnt" -eq 1 ] || return 1',
    '  head -n 1 "$pf" | tr -d "\\r"',
    "}",
    "check_cross_user_repo() {",
    '  rd="$1"',
    '  [ ! -L "$rd/.git" ] || return 1',
    '  if [ -d "$rd/.git" ]; then',
    '    check_cfg_file "$rd/.git/config" 1 || return 1',
    '    check_cfg_file "$rd/.git/config.worktree" 0 || return 1',
    "    return 0",
    "  fi",
    '  gd_line="$(read_ptr_line "$rd/.git")" || return 1',
    '  case "$gd_line" in gitdir:*) ;; *) return 1 ;; esac',
    '  raw_gd="$(printf "%s" "$gd_line" | sed \'s/^gitdir:[[:space:]]*//; s/[[:space:]]*$//\')"',
    '  [ -n "$raw_gd" ] || return 1',
    '  case "/$raw_gd/" in *"/../"*) return 1 ;; esac',
    '  case "$raw_gd" in /*) gd="$raw_gd" ;; *) gd="$rd/$raw_gd" ;; esac',
    '  [ ! -L "$gd" ] && [ -d "$gd" ] || return 1',
    '  if [ -e "$gd/commondir" ] || [ -L "$gd/commondir" ]; then',
    '    raw_cm="$(read_ptr_line "$gd/commondir")" || return 1',
    '    [ -n "$raw_cm" ] || return 1',
    '    gd_abs="$(cd "$gd" 2>/dev/null && pwd -P)" || return 1',
    '    cm_abs="$(cd "$gd" 2>/dev/null && cd "$raw_cm" 2>/dev/null && pwd -P)" || return 1',
    '    case "$gd_abs" in "$cm_abs"/*) ;; *) return 1 ;; esac',
    '    [ ! -L "$cm_abs" ] && [ -d "$cm_abs" ] || return 1',
    '    check_cfg_file "$cm_abs/config" 1 || return 1',
    '    check_cfg_file "$gd/config" 0 || return 1',
    '    check_cfg_file "$gd/config.worktree" 0 || return 1',
    "  else",
    '    check_cfg_file "$gd/config" 1 || return 1',
    '    check_cfg_file "$gd/config.worktree" 0 || return 1',
    "  fi",
    "}",
  ].join("\n");
}

export function buildWindowsCrossUserGuardSnippet(): string {
  return `
function Test-PlainGitConfig([string]$filePath, [bool]$required) {
  if (-not (Test-Path -LiteralPath $filePath)) { return (-not $required) }
  try {
    $fi = Get-Item -LiteralPath $filePath -Force -ErrorAction Stop
    if ($fi.PSIsContainer -or ($fi.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $fi.Length -gt ${MAX_CONFIG_BYTES}) { return $false }
    $bytes = [IO.File]::ReadAllBytes($fi.FullName)
    if ($bytes -contains [byte]0) { return $false }
    $txt = [Text.Encoding]::UTF8.GetString($bytes)
    if ($txt.Length -gt 0 -and $txt[0] -eq [char]0xFEFF) { $txt = $txt.Substring(1) }
    $txt = [regex]::Replace($txt, '\\\\\\r?\\n', '')
    $txt = [regex]::Replace($txt, '\\](?=[^\\r\\n])', "]\`n")
    foreach ($ln in ($txt -split '\\r?\\n')) {
      $t = $ln.Trim()
      if ($t -eq '' -or $t.StartsWith('#') -or $t.StartsWith(';')) { continue }
      if ($t.StartsWith('[')) {
        if ($t -match '(?i)^\\[\\s*(filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)([\\s"\\].]|$)' -or $t -match '(?i)^\\[\\s*lfs\\b.*extension') { return $false }
        continue
      }
      $eq = $t.IndexOf('=')
      $k = if ($eq -ge 0) { $t.Substring(0, $eq).Trim() } else { $t }
      if ($k -match '(?i)^([a-z0-9.-]*\\.)?(fsmonitor|sshcommand|hookspath|pager|external|credential|uploadpack|receivepack|alias|filter|gitproxy|askpass|editor|textconv|driver|clean|smudge|process|extension|alternaterefscommand|program|cmd|command|helper)$' -or $k -match '(?i)(^|\\.)lfs\\.extension(\\.|$)') { return $false }
    }
    return $true
  } catch { return $false }
}
function Test-SafeCrossUserRepo([string]$d) {
  try {
    $gp = Join-Path -Path $d -ChildPath '.git'
    $gi = Get-Item -LiteralPath $gp -Force -ErrorAction Stop
    if ($gi.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $null }
    if ($gi.PSIsContainer) {
      if (-not (Test-PlainGitConfig (Join-Path $gp 'config') $true)) { return $null }
      if (-not (Test-PlainGitConfig (Join-Path $gp 'config.worktree') $false)) { return $null }
    } else {
      if ($gi.Length -gt ${MAX_POINTER_BYTES}) { return $null }
      $raw = ([IO.File]::ReadAllText($gi.FullName, [Text.Encoding]::UTF8)).Trim()
      if ($raw.Contains([char]0) -or $raw -match '[\\r\\n]' -or $raw -notmatch '^gitdir:\\s*(.+)$') { return $null }
      $rawGd = $Matches[1].Trim()
      if ($rawGd -eq '' -or $rawGd -match '(^|[\\\\/])\\.\\.([\\\\/]|$)') { return $null }
      $gd = if ([IO.Path]::IsPathRooted($rawGd)) { [IO.Path]::GetFullPath($rawGd) } else { [IO.Path]::GetFullPath((Join-Path $d $rawGd)) }
      $gdi = Get-Item -LiteralPath $gd -Force -ErrorAction Stop
      if (-not $gdi.PSIsContainer -or ($gdi.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $null }
      $cmFile = Join-Path $gd 'commondir'
      if (Test-Path -LiteralPath $cmFile) {
        $cmi = Get-Item -LiteralPath $cmFile -Force -ErrorAction Stop
        if ($cmi.PSIsContainer -or ($cmi.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $cmi.Length -gt ${MAX_POINTER_BYTES}) { return $null }
        $rawCm = ([IO.File]::ReadAllText($cmi.FullName, [Text.Encoding]::UTF8)).Trim()
        if ($rawCm -eq '' -or $rawCm.Contains([char]0) -or $rawCm -match '[\\r\\n]') { return $null }
        $cmDir = [IO.Path]::GetFullPath((Join-Path $gd $rawCm)).TrimEnd('\\', '/')
        $gdNorm = $gd.TrimEnd('\\', '/')
        if (-not $gdNorm.StartsWith($cmDir + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { return $null }
        $cmDi = Get-Item -LiteralPath $cmDir -Force -ErrorAction Stop
        if (-not $cmDi.PSIsContainer -or ($cmDi.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $null }
        if (-not (Test-PlainGitConfig (Join-Path $cmDir 'config') $true)) { return $null }
        if (-not (Test-PlainGitConfig (Join-Path $gd 'config') $false)) { return $null }
      } else {
        if (-not (Test-PlainGitConfig (Join-Path $gd 'config') $true)) { return $null }
      }
      if (-not (Test-PlainGitConfig (Join-Path $gd 'config.worktree') $false)) { return $null }
    }
    return ([IO.Path]::GetFullPath($d).TrimEnd('\\', '/').Replace('\\', '/'))
  } catch { return $null }
}
`.trim();
}
