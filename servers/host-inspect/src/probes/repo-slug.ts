const VALID_SLUG_SEGMENT = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const ALLOWED_REMOTE_PROTOCOLS = new Set(["https:", "http:", "ssh:", "git:"]);
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
const SCP_SSH_REMOTE_PATTERN = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9._-]*):([^\s]+)$/;
const LOCAL_ORIGIN_CONFIG_LINE = /^(?:local|worktree)\tremote\.origin\.url=(.+)$/i;
const ORIGIN_SECTION_HEADER = /^\[\s*remote\s+"origin"\s*\]$/i;
const INI_URL_LINE = /^\s*url\s*=\s*(.+)$/i;

function isSafeSlugSegment(value: string): boolean {
  return value !== "." && value !== ".." && VALID_SLUG_SEGMENT.test(value);
}

export function isValidRepoSlug(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "" || /[\0\r\n\t\s]/.test(trimmed)) return false;
  const parts = trimmed.split("/");
  if (parts.length !== 2) return false;
  return isSafeSlugSegment(parts[0] ?? "") && isSafeSlugSegment(parts[1] ?? "");
}

function unquoteConfigValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function extractSlugFromRemotePath(rawPath: string): string | undefined {
  if (rawPath.includes("\\")) return undefined;
  const trimmed = rawPath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (trimmed === "") return undefined;
  const segments = trimmed.split("/");
  if (segments.length < 2) return undefined;
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return undefined;
  }
  const owner = segments.at(-2) ?? "";
  const repo = segments.at(-1) ?? "";
  if (!isSafeSlugSegment(owner) || !isSafeSlugSegment(repo)) {
    return undefined;
  }
  return `${owner}/${repo}`;
}

export function deriveRepoSlugFromRemoteUrl(rawUrl: string): string | undefined {
  if (/[\0\r\n]/.test(rawUrl)) {
    return undefined;
  }
  const trimmed = unquoteConfigValue(rawUrl);
  if (trimmed === "" || /[\t\s]/.test(trimmed) || WINDOWS_DRIVE_PREFIX.test(trimmed)) {
    return undefined;
  }
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      if (!ALLOWED_REMOTE_PROTOCOLS.has(parsed.protocol.toLowerCase()) || parsed.hostname === "") {
        return undefined;
      }
      return extractSlugFromRemotePath(parsed.pathname);
    } catch {
      return undefined;
    }
  }
  const scp = SCP_SSH_REMOTE_PATTERN.exec(trimmed);
  const scpPath = scp?.[2];
  if (scpPath === undefined || scpPath.startsWith("//")) {
    return undefined;
  }
  return extractSlugFromRemotePath(scpPath);
}

export function extractOriginSlugFromGitConfigList(stdout: string): string | undefined {
  let firstLocal: string | undefined;
  let firstWorktree: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const match = LOCAL_ORIGIN_CONFIG_LINE.exec(line);
    if (match?.[1] === undefined) continue;
    const scope = line.slice(0, line.indexOf("\t")).toLowerCase();
    if (scope === "worktree") {
      firstWorktree ??= match[1];
    } else if (scope === "local") {
      firstLocal ??= match[1];
    }
  }
  const winningUrl = firstWorktree ?? firstLocal;
  return winningUrl === undefined ? undefined : deriveRepoSlugFromRemoteUrl(winningUrl);
}

function findFirstOriginUrlInIni(body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  let inOrigin = false;
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inOrigin = ORIGIN_SECTION_HEADER.test(trimmed);
      continue;
    }
    if (!inOrigin) continue;
    const match = INI_URL_LINE.exec(trimmed);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

export function extractOriginSlugFromSanitizedConfig(
  sanitizedConfig: string,
  sanitizedWorktreeConfig?: string,
): string | undefined {
  const winningUrl =
    findFirstOriginUrlInIni(sanitizedWorktreeConfig) ?? findFirstOriginUrlInIni(sanitizedConfig);
  return winningUrl === undefined ? undefined : deriveRepoSlugFromRemoteUrl(winningUrl);
}

const POSIX_URL_TO_SLUG_AWK = [
  "function url_to_slug(u, p, n, a, i, o, r) {",
  '  sub(/^[ \\t]+/, "", u); sub(/[ \\t]+$/, "", u)',
  '  if (u ~ /^".*"$/) { u = substr(u, 2, length(u) - 2); sub(/^[ \\t]+/, "", u); sub(/[ \\t]+$/, "", u) }',
  '  if (u == "" || u ~ /[ \\t\\r\\n]/ || u ~ /^[A-Za-z]:[\\\\\\/]/) return ""',
  '  if (index(u, "://") > 0) {',
  '    if (tolower(u) !~ /^(https?|ssh|git):\\/\\//) return ""',
  '    sub(/^[A-Za-z][A-Za-z0-9+.-]*:\\/\\//, "", u)',
  '    sub(/[?#].*$/, "", u)',
  '    sub(/^[^\\/]*@/, "", u)',
  '    if (index(u, "/") == 0 || substr(u, 1, 1) == "/") return ""',
  '    p = substr(u, index(u, "/") + 1)',
  "  } else if (u ~ /^([A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*:[^ \\t\\r\\n]+$/) {",
  '    p = substr(u, index(u, ":") + 1)',
  '    if (substr(p, 1, 2) == "//") return ""',
  "  } else {",
  '    return ""',
  "  }",
  '  if (index(p, "\\\\") > 0) return ""',
  '  sub(/^\\/+/, "", p); sub(/\\/+$/, "", p); sub(/\\.[Gg][Ii][Tt]$/, "", p); sub(/\\/+$/, "", p)',
  '  if (p == "") return ""',
  '  n = split(p, a, "/")',
  '  if (n < 2) return ""',
  '  for (i = 1; i <= n; i++) { if (a[i] == "" || a[i] == "." || a[i] == "..") return "" }',
  "  o = a[n - 1]; r = a[n]",
  '  if (o !~ /^[A-Za-z0-9._][A-Za-z0-9._-]*$/ || r !~ /^[A-Za-z0-9._][A-Za-z0-9._-]*$/) return ""',
  '  return o "/" r',
  "}",
].join("\n");

export function buildPosixConfigListSlugAwk(): string {
  return [
    POSIX_URL_TO_SLUG_AWK,
    'BEGIN { loc = ""; wt = "" }',
    '{ s = tolower($1); kv = $2; if (tolower(kv) ~ /^remote\\.origin\\.url=/) { u = substr(kv, index(kv, "=") + 1); if (s == "worktree" && wt == "") wt = u; else if (s == "local" && loc == "") loc = u } }',
    'END { chosen = (wt != "" ? wt : loc); if (chosen != "") printf "%s", url_to_slug(chosen) }',
  ].join("\n");
}

export function buildPosixIniSlugAwk(): string {
  return [
    POSIX_URL_TO_SLUG_AWK,
    'BEGIN { fidx = 0; ino = 0; m = ""; w = "" }',
    "FNR == 1 { fidx++; ino = 0 }",
    "{",
    '  t = $0; sub(/^[ \\t]+/, "", t); sub(/[ \\t\\r]+$/, "", t)',
    '  if (substr(t, 1, 1) == "[") { ino = (tolower(t) ~ /^\\[[ \\t]*remote[ \\t]+"origin"[ \\t]*\\]$/) ? 1 : 0; next }',
    '  if (ino && tolower(t) ~ /^url[ \\t]*=/) { u = substr(t, index(t, "=") + 1); if (fidx == 1 && m == "") m = u; else if (fidx > 1 && w == "") w = u }',
    "}",
    'END { chosen = (w != "" ? w : m); if (chosen != "") printf "%s", url_to_slug(chosen) }',
  ].join("\n");
}

export function buildWindowsOriginSlugPsHelper(): string {
  return `
function Get-OriginSlug([string]$raw) {
  if ([string]::IsNullOrWhiteSpace($raw)) { return '' }
  $u = $raw.Trim()
  if ($u.Length -ge 2 -and $u.StartsWith('"') -and $u.EndsWith('"')) { $u = $u.Substring(1, $u.Length - 2).Trim() }
  if ($u -eq '' -or $u -match '[\\s\\0]' -or $u -match '^[A-Za-z]:[\\\\/]') { return '' }
  $p = ''
  if ($u.Contains('://')) {
    if ($u -notmatch '^(?i)(https?|ssh|git)://([^/?#]+)/([^?#]+)') { return '' }
    $p = $Matches[3]
  } elseif ($u -match '^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9][A-Za-z0-9._-]*:([^\\s]+)$') {
    $p = $Matches[1]
    if ($p.StartsWith('//')) { return '' }
  } else {
    return ''
  }
  if ($p.Contains('\\')) { return '' }
  $p = ($p -replace '^/+', '' -replace '/+$', '' -replace '(?i)\\.git$', '' -replace '/+$', '')
  if ($p -eq '') { return '' }
  $segs = $p.Split('/')
  if ($segs.Length -lt 2) { return '' }
  foreach ($sg in $segs) { if ($sg -eq '' -or $sg -eq '.' -or $sg -eq '..') { return '' } }
  $o = $segs[$segs.Length - 2]; $r = $segs[$segs.Length - 1]
  if ($o -notmatch '^[A-Za-z0-9._][A-Za-z0-9._-]*$' -or $r -notmatch '^[A-Za-z0-9._][A-Za-z0-9._-]*$') { return '' }
  return ($o + '/' + $r)
}
function Get-OriginSlugFromCfgLines([string[]]$lines) {
  $loc = ''; $wt = ''
  foreach ($ln in $lines) {
    if ($ln -match '^(?i)(local|worktree)\\tremote\\.origin\\.url=(.+)$') {
      if ($Matches[1].ToLowerInvariant() -eq 'worktree') { if ($wt -eq '') { $wt = $Matches[2] } }
      elseif ($loc -eq '') { $loc = $Matches[2] }
    }
  }
  $chosen = if ($wt -ne '') { $wt } else { $loc }
  return (Get-OriginSlug $chosen)
}
function Get-OriginSlugFromIniFiles([string[]]$paths) {
  $chosen = ''
  foreach ($fp in $paths) {
    if (-not (Test-Path -LiteralPath $fp -PathType Leaf)) { continue }
    $ino = $false
    foreach ($ln in ([IO.File]::ReadAllLines($fp, [Text.Encoding]::UTF8))) {
      $t = $ln.Trim()
      if ($t.StartsWith('[')) { $ino = ($t -match '(?i)^\\[\\s*remote\\s+"origin"\\s*\\]$'); continue }
      if ($ino -and $t -match '(?i)^url\\s*=\\s*(.+)$') { $chosen = $Matches[1]; break }
    }
  }
  return (Get-OriginSlug $chosen)
}`.trim();
}
