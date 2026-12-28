import {
  MAX_CONFIG_BYTES,
  MAX_PACKED_REFS_BYTES,
  MAX_POINTER_BYTES,
  MAX_SHALLOW_BYTES,
} from "./git-safety.ts";

export function buildPosixCrossUserGuardSnippet(): string {
  const awkCheck = [
    'BEGIN{bad=0; sec="other"}',
    "{",
    '  sub(/\\r$/, "")',
    '  if (NR==1) sub(/^\\357\\273\\277/, "")',
    '  out=""; inq=0; insec=0; atstart=1; len=length($0)',
    "  for (i=1; i<=len; i++) {",
    "    ch = substr($0, i, 1)",
    '    if (ch == "\\\\") {',
    "      if (i < len) { out = out ch substr($0, i+1, 1); atstart=0; i++; continue }",
    "      bad=1; exit 1",
    "    }",
    '    if (!inq && (ch == "#" || ch == ";")) break',
    '    if (ch == "\\"") { inq = !inq; atstart=0; out = out ch; continue }',
    '    if (insec && !inq && ch == "]") { out = out "]\\n"; insec=0; atstart=1; continue }',
    '    if (atstart && ch != " " && ch != "\\t") { if (ch == "[") insec=1; atstart=0 }',
    "    out = out ch",
    "  }",
    '  n = split(out, arr, "\\n")',
    "  for (j=1; j<=n; j++) {",
    '    s = arr[j]; sub(/^[ \\t]+/, "", s); sub(/[ \\t]+$/, "", s)',
    '    if (s == "") continue',
    "    ls = tolower(s)",
    '    if (substr(ls, 1, 1) == "[") {',
    '      if (ls ~ /^\\[[ \\t]*(filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)([ \\t"\\].]|$)/ || ls ~ /^\\[[ \\t]*lfs([ \\t]*\\.[ \\t]*|[ \\t]+")extension([."\\]]|[ \\t]|$)/) { bad=1; exit 1 }',
    '      if (ls ~ /^\\[[ \\t]*core[ \\t]*\\]$/) { sec="core"; if (emit) print s }',
    '      else if (ls ~ /^\\[[ \\t]*extensions[ \\t]*\\]$/) { sec="extensions"; if (emit) print s }',
    '      else if (ls ~ /^\\[[ \\t]*remote[ \\t]+"([^"\\\\]|\\\\.)+"[ \\t]*\\]$/) { sec="remote"; if (emit) print s }',
    '      else if (ls ~ /^\\[[ \\t]*branch[ \\t]+"([^"\\\\]|\\\\.)+"[ \\t]*\\]$/) { sec="branch"; if (emit) print s }',
    '      else { sec="other" }',
    "      continue",
    "    }",
    '    eq = index(ls, "=")',
    '    k = (eq > 0 ? substr(ls, 1, eq - 1) : ls); sub(/[ \\t]+$/, "", k)',
    '    v = (eq > 0 ? substr(ls, eq + 1) : ""); sub(/^[ \\t]+/, "", v); sub(/[ \\t]+$/, "", v)',
    "    if (k ~ /^([a-z0-9.-]*\\.)?(fsmonitor|sshcommand|hookspath|pager|external|credential|uploadpack|receivepack|alias|filter|gitproxy|askpass|editor|textconv|driver|clean|smudge|process|extension|alternaterefscommand|program|cmd|command|helper|worktree|excludesfile|attributesfile)$/ || k ~ /(^|\\.)lfs\\.extension(\\.|$)/) { bad=1; exit 1 }",
    '    if (sec=="extensions" && k=="refstorage" && (eq == 0 || v !~ /^(files|reftable|"files"|"reftable")$/)) { bad=1; exit 1 }',
    '    if (sec=="extensions" && k=="objectformat" && (eq == 0 || v !~ /^(sha1|sha256|"sha1"|"sha256")$/)) { bad=1; exit 1 }',
    '    if (sec=="extensions" && k=="worktreeconfig" && eq > 0 && v !~ /^(true|false|yes|no|on|off|1|0|"true"|"false"|"yes"|"no"|"on"|"off"|"1"|"0")$/) { bad=1; exit 1 }',
    '    if (emit && ((sec=="core" && k ~ /^(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|symlinks|eol|safecrlf|quotepath|longpaths)$/) || (sec=="extensions" && k ~ /^(objectformat|refstorage|worktreeconfig)$/) || (sec=="remote" && k ~ /^(url|fetch)$/) || (sec=="branch" && k ~ /^(remote|merge)$/))) { print "\\t" s }',
    "  }",
    "}",
    "END{if (bad) exit 1}",
  ].join("\n");

  return [
    "check_cfg_file() {",
    '  f="$1" req="$2" dest="$3"',
    '  if [ ! -e "$f" ] && [ ! -L "$f" ]; then [ "$req" = "0" ] && return 0 || return 1; fi',
    '  [ ! -L "$f" ] && [ -f "$f" ] && [ -r "$f" ] || return 1',
    `  sz="$(wc -c < "$f" 2>/dev/null || echo 999999)"; [ "$sz" -le ${MAX_CONFIG_BYTES} ] || return 1`,
    '  LC_ALL=C tr -d "\\000" < "$f" | wc -c | awk -v s="$sz" \'$1 != s { exit 1 }\' || return 1',
    '  if [ -n "$dest" ]; then',
    `    LC_ALL=C awk -v emit=1 '${awkCheck}' "$f" >> "$dest" || return 1`,
    "  else",
    `    LC_ALL=C awk -v emit=0 '${awkCheck}' "$f" || return 1`,
    "  fi",
    "}",
    "init_priv_config() {",
    '  : > "$1"',
    '  if [ -n "$XU_AUTOCRLF" ] || [ -n "$XU_EOL" ]; then',
    '    printf "[core]\\n" > "$1"',
    '    case "$XU_AUTOCRLF" in true|false|input) printf "\\tautocrlf = %s\\n" "$XU_AUTOCRLF" >> "$1" ;; esac',
    '    case "$XU_EOL" in lf|crlf|native) printf "\\teol = %s\\n" "$XU_EOL" >> "$1" ;; esac',
    "  fi",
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
    "prepare_cross_user_gitdir() {",
    '  rd="$1" priv="$2" is_wt=0',
    '  [ -n "$priv" ] && [ -d "$priv" ] || return 1',
    '  [ ! -L "$rd/.git" ] || return 1',
    '  init_priv_config "$priv/config" || return 1',
    '  if [ -d "$rd/.git" ]; then',
    '    [ ! -e "$rd/.git/commondir" ] && [ ! -L "$rd/.git/commondir" ] || return 1',
    '    gd="$rd/.git"; cm="$rd/.git"',
    '    check_cfg_file "$cm/config" 1 "$priv/config" || return 1',
    '    check_cfg_file "$gd/config.worktree" 0 "$priv/config.worktree" || return 1',
    "  else",
    '    gd_line="$(read_ptr_line "$rd/.git")" || return 1',
    '    case "$gd_line" in gitdir:*) ;; *) return 1 ;; esac',
    '    raw_gd="$(printf "%s" "$gd_line" | sed \'s/^gitdir:[[:space:]]*//; s/[[:space:]]*$//\')"',
    '    [ -n "$raw_gd" ] || return 1',
    '    case "$raw_gd" in [\\\\/][\\\\/]* | \\\\\\?\\?\\\\*) return 1 ;; esac',
    '    case "/$raw_gd/" in *"/../"*) return 1 ;; esac',
    '    case "$raw_gd" in /*) gd="$raw_gd" ;; *) gd="$rd/$raw_gd" ;; esac',
    '    [ ! -L "$gd" ] && [ -d "$gd" ] || return 1',
    '    if [ -e "$gd/commondir" ] || [ -L "$gd/commondir" ]; then',
    '      raw_cm="$(read_ptr_line "$gd/commondir")" || return 1',
    '      [ -n "$raw_cm" ] || return 1',
    '      gd_abs="$(cd "$gd" 2>/dev/null && pwd -P)" || return 1',
    '      cm_abs="$(cd "$gd" 2>/dev/null && cd "$raw_cm" 2>/dev/null && pwd -P)" || return 1',
    '      case "$gd_abs" in "$cm_abs"/*) ;; *) return 1 ;; esac',
    '      [ ! -L "$cm_abs" ] && [ -d "$cm_abs" ] || return 1',
    '      cm="$cm_abs"; is_wt=1',
    '      check_cfg_file "$cm/config" 1 "$priv/config" || return 1',
    '      check_cfg_file "$gd/config" 0 "" || return 1',
    '      check_cfg_file "$gd/config.worktree" 0 "$priv/config.worktree" || return 1',
    "    else",
    '      cm="$gd"',
    '      check_cfg_file "$cm/config" 1 "$priv/config" || return 1',
    '      check_cfg_file "$gd/config.worktree" 0 "$priv/config.worktree" || return 1',
    "    fi",
    "  fi",
    '  if [ "$is_wt" = "1" ] && { [ -e "$cm/reftable" ] || [ -L "$cm/reftable" ] || [ -e "$gd/reftable" ] || [ -L "$gd/reftable" ]; }; then return 1; fi',
    '  [ ! -L "$gd/HEAD" ] && [ -f "$gd/HEAD" ] && [ -r "$gd/HEAD" ] || return 1',
    `  hsz="$(wc -c < "$gd/HEAD" 2>/dev/null)" || return 1; [ "$hsz" -le ${MAX_POINTER_BYTES} ] || return 1`,
    '  [ ! -L "$cm/objects" ] && [ -d "$cm/objects" ] && [ ! -L "$cm/refs" ] && [ -d "$cm/refs" ] || return 1',
    '  if [ -e "$cm/objects/info" ] || [ -L "$cm/objects/info" ]; then',
    '    [ ! -L "$cm/objects/info" ] && [ -d "$cm/objects/info" ] || return 1',
    '    [ ! -e "$cm/objects/info/alternates" ] && [ ! -L "$cm/objects/info/alternates" ] || return 1',
    "  fi",
    '  cp "$gd/HEAD" "$priv/HEAD" 2>/dev/null || return 1',
    '  ln -s "$cm/refs" "$priv/refs" 2>/dev/null || return 1',
    '  if [ -e "$cm/reftable" ] || [ -L "$cm/reftable" ]; then',
    '    [ ! -L "$cm/reftable" ] && [ -d "$cm/reftable" ] || return 1',
    '    ln -s "$cm/reftable" "$priv/reftable" 2>/dev/null || return 1',
    "  fi",
    '  if [ -e "$cm/packed-refs" ] || [ -L "$cm/packed-refs" ]; then',
    '    [ ! -L "$cm/packed-refs" ] && [ -f "$cm/packed-refs" ] || return 1',
    `    pksz="$(wc -c < "$cm/packed-refs" 2>/dev/null)" || return 1; [ "$pksz" -le ${MAX_PACKED_REFS_BYTES} ] || return 1`,
    '    cp "$cm/packed-refs" "$priv/packed-refs" 2>/dev/null || return 1',
    "  fi",
    '  if [ -e "$cm/shallow" ] || [ -L "$cm/shallow" ]; then',
    '    [ ! -L "$cm/shallow" ] && [ -f "$cm/shallow" ] || return 1',
    `    shsz="$(wc -c < "$cm/shallow" 2>/dev/null)" || return 1; [ "$shsz" -le ${MAX_SHALLOW_BYTES} ] || return 1`,
    '    cp "$cm/shallow" "$priv/shallow" 2>/dev/null || return 1',
    "  fi",
    '  if [ -e "$cm/info" ] || [ -L "$cm/info" ]; then',
    '    [ ! -L "$cm/info" ] && [ -d "$cm/info" ] || return 1',
    "    for inf in exclude attributes; do",
    '      if [ -e "$cm/info/$inf" ] || [ -L "$cm/info/$inf" ]; then',
    '        [ ! -L "$cm/info/$inf" ] && [ -f "$cm/info/$inf" ] || return 1',
    `        insz="$(wc -c < "$cm/info/$inf" 2>/dev/null)" || return 1; [ "$insz" -le ${MAX_CONFIG_BYTES} ] || return 1`,
    '        mkdir -p "$priv/info" 2>/dev/null && cp "$cm/info/$inf" "$priv/info/$inf" 2>/dev/null || return 1',
    "      fi",
    "    done",
    "  fi",
    '  if [ -e "$cm/worktrees" ] || [ -L "$cm/worktrees" ]; then',
    '    [ ! -L "$cm/worktrees" ] && [ -d "$cm/worktrees" ] || return 1',
    '    ln -s "$cm/worktrees" "$priv/worktrees" 2>/dev/null || return 1',
    "  fi",
    '  if [ -e "$gd/index" ] || [ -L "$gd/index" ]; then',
    '    [ ! -L "$gd/index" ] && [ -f "$gd/index" ] || return 1',
    '    XU_INDEX="$gd/index"',
    "  else",
    '    XU_INDEX="$priv/index"',
    "  fi",
    '  XU_OBJECTS="$cm/objects"',
    "}",
  ].join("\n");
}

export function buildWindowsCrossUserGuardSnippet(): string {
  return `
$script:rpAttr = [IO.FileAttributes]::ReparsePoint
function Get-NoLink([string]$p, [bool]$isDir) {
  $i = Get-Item -LiteralPath $p -Force -ErrorAction Stop
  if (($i.Attributes -band $script:rpAttr) -or ($i.PSIsContainer -ne $isDir)) { return $null }
  return $i
}
function Read-SafePlainCfg([string]$filePath, [bool]$required) {
  if (-not (Test-Path -LiteralPath $filePath)) { return $(if ($required) { $null } else { '' }) }
  try {
    $fi = Get-NoLink $filePath $false
    if ($null -eq $fi -or $fi.Length -gt ${MAX_CONFIG_BYTES}) { return $null }
    $bytes = [IO.File]::ReadAllBytes($fi.FullName)
    if ($bytes -contains [byte]0) { return $null }
    $txt = [Text.Encoding]::UTF8.GetString($bytes)
    if ($txt.Length -gt 0 -and $txt[0] -eq [char]0xFEFF) { $txt = $txt.Substring(1) }
    $sec = 'other'
    $san = [Collections.Generic.List[string]]::new()
    foreach ($phys in ($txt -split '\\r?\\n')) {
      $sb = [Text.StringBuilder]::new()
      $inq = $false; $insec = $false; $atstart = $true
      for ($i = 0; $i -lt $phys.Length; $i++) {
        $ch = $phys[$i]
        if ($ch -eq [char]92) {
          if (($i + 1) -lt $phys.Length) { [void]$sb.Append($ch).Append($phys[$i + 1]); $atstart = $false; $i++; continue }
          return $null
        }
        if (-not $inq -and ($ch -eq '#' -or $ch -eq ';')) { break }
        if ($ch -eq '"') { $inq = -not $inq; $atstart = $false; [void]$sb.Append($ch); continue }
        if ($insec -and -not $inq -and $ch -eq ']') { [void]$sb.Append("]\`n"); $insec = $false; $atstart = $true; continue }
        if ($atstart -and $ch -ne ' ' -and $ch -ne "\`t") { if ($ch -eq '[') { $insec = $true }; $atstart = $false }
        [void]$sb.Append($ch)
      }
      foreach ($ln in ($sb.ToString() -split '\\n')) {
        $t = $ln.Trim()
        if ($t -eq '') { continue }
        if ($t.StartsWith('[')) {
          if ($t -match '(?i)^\\[\\s*(filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)([\\s"\\].]|$)' -or $t -match '(?i)^\\[\\s*lfs(\\s*\\.\\s*|\\s+")extension([."\\]]|\\s|$)') { return $null }
          if ($t -match '(?i)^\\[\\s*core\\s*\\]$') { $sec = 'core'; $san.Add($t) }
          elseif ($t -match '(?i)^\\[\\s*extensions\\s*\\]$') { $sec = 'extensions'; $san.Add($t) }
          elseif ($t -match '(?i)^\\[\\s*remote\\s+"([^"\\\\]|\\\\.)+"\\s*\\]$') { $sec = 'remote'; $san.Add($t) }
          elseif ($t -match '(?i)^\\[\\s*branch\\s+"([^"\\\\]|\\\\.)+"\\s*\\]$') { $sec = 'branch'; $san.Add($t) }
          else { $sec = 'other' }
          continue
        }
        $eq = $t.IndexOf('=')
        $k = if ($eq -ge 0) { $t.Substring(0, $eq).Trim() } else { $t }
        $v = if ($eq -ge 0) { $t.Substring($eq + 1).Trim() } else { '' }
        if ($k -match '(?i)^([a-z0-9.-]*\\.)?(fsmonitor|sshcommand|hookspath|pager|external|credential|uploadpack|receivepack|alias|filter|gitproxy|askpass|editor|textconv|driver|clean|smudge|process|extension|alternaterefscommand|program|cmd|command|helper|worktree|excludesfile|attributesfile)$' -or $k -match '(?i)(^|\\.)lfs\\.extension(\\.|$)') { return $null }
        if ($sec -eq 'extensions' -and $k -match '(?i)^refstorage$' -and ($eq -lt 0 -or $v -notmatch '(?i)^(files|reftable|"files"|"reftable")$')) { return $null }
        if ($sec -eq 'extensions' -and $k -match '(?i)^objectformat$' -and ($eq -lt 0 -or $v -notmatch '(?i)^(sha1|sha256|"sha1"|"sha256")$')) { return $null }
        if ($sec -eq 'extensions' -and $k -match '(?i)^worktreeconfig$' -and $eq -ge 0 -and $v -notmatch '(?i)^(true|false|yes|no|on|off|1|0|"true"|"false"|"yes"|"no"|"on"|"off"|"1"|"0")$') { return $null }
        $keep = ($sec -eq 'core' -and $k -match '(?i)^(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|symlinks|eol|safecrlf|quotepath|longpaths)$') -or ($sec -eq 'extensions' -and $k -match '(?i)^(objectformat|refstorage|worktreeconfig)$') -or ($sec -eq 'remote' -and $k -match '(?i)^(url|fetch)$') -or ($sec -eq 'branch' -and $k -match '(?i)^(remote|merge)$')
        if ($keep) { $san.Add("\`t" + $t) }
      }
    }
    return (($san -join "\`n") + "\`n")
  } catch { return $null }
}
function Read-SmallPtr([string]$p) {
  $fi = Get-NoLink $p $false
  if ($null -eq $fi -or $fi.Length -gt ${MAX_POINTER_BYTES}) { return $null }
  $v = ([IO.File]::ReadAllText($fi.FullName, [Text.Encoding]::UTF8)).Trim()
  if ($v -eq '' -or $v.Contains([char]0) -or $v -match '[\\r\\n]') { return $null }
  return $v
}
function New-CrossUserGitEnv([string]$d) {
  try {
    $isWt = $false
    $gp = Join-Path $d '.git'
    $gi = Get-Item -LiteralPath $gp -Force -ErrorAction Stop
    if ($gi.Attributes -band $script:rpAttr) { return $null }
    if ($gi.PSIsContainer) {
      if (Test-Path -LiteralPath (Join-Path $gp 'commondir')) { return $null }
      $gd = $gp; $cm = $gp
      $san = Read-SafePlainCfg (Join-Path $cm 'config') $true
      $wtSan = Read-SafePlainCfg (Join-Path $gd 'config.worktree') $false
      if ($null -eq $san -or $null -eq $wtSan) { return $null }
    } else {
      $raw = Read-SmallPtr $gp
      if ($null -eq $raw -or $raw -notmatch '^gitdir:\\s*(.+)$') { return $null }
      $rg = $Matches[1].Trim()
      if ($rg -eq '' -or $rg -match '^([\\\\/]{2}|\\\\\\?\\?\\\\)' -or $rg -match '(^|[\\\\/])\\.\\.([\\\\/]|$)') { return $null }
      $gd = [IO.Path]::GetFullPath($(if ([IO.Path]::IsPathRooted($rg)) { $rg } else { Join-Path $d $rg }))
      if ($gd -match '^([\\\\/]{2}|\\\\\\?\\?\\\\)' -or $null -eq (Get-NoLink $gd $true)) { return $null }
      $cmf = Join-Path $gd 'commondir'
      if (Test-Path -LiteralPath $cmf) {
        $rc = Read-SmallPtr $cmf
        if ($null -eq $rc) { return $null }
        $cm = [IO.Path]::GetFullPath((Join-Path $gd $rc)).TrimEnd('\\', '/')
        if (-not $gd.TrimEnd('\\', '/').StartsWith($cm + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { return $null }
        if ($null -eq (Get-NoLink $cm $true)) { return $null }
        $isWt = $true
        $san = Read-SafePlainCfg (Join-Path $cm 'config') $true
        if ($null -eq $san -or $null -eq (Read-SafePlainCfg (Join-Path $gd 'config') $false)) { return $null }
      } else {
        $cm = $gd
        $san = Read-SafePlainCfg (Join-Path $cm 'config') $true
        if ($null -eq $san) { return $null }
      }
      $wtSan = Read-SafePlainCfg (Join-Path $gd 'config.worktree') $false
      if ($null -eq $wtSan) { return $null }
    }
    if ($isWt -and ((Test-Path -LiteralPath (Join-Path $cm 'reftable')) -or (Test-Path -LiteralPath (Join-Path $gd 'reftable')))) { return $null }
    $head = Get-NoLink (Join-Path $gd 'HEAD') $false
    $objs = Get-NoLink (Join-Path $cm 'objects') $true
    $refs = Get-NoLink (Join-Path $cm 'refs') $true
    if ($null -eq $head -or $head.Length -gt ${MAX_POINTER_BYTES} -or $null -eq $objs -or $null -eq $refs) { return $null }
    $objInfo = Join-Path $objs.FullName 'info'
    if (Test-Path -LiteralPath $objInfo) {
      if ($null -eq (Get-NoLink $objInfo $true)) { return $null }
      if (Test-Path -LiteralPath (Join-Path $objInfo 'alternates')) { return $null }
    }
    $idxPath = Join-Path $gd 'index'
    $hasIdx = Test-Path -LiteralPath $idxPath
    if ($hasIdx -and $null -eq (Get-NoLink $idxPath $false)) { return $null }
    $priv = Join-Path ([IO.Path]::GetTempPath()) ('hi-git-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($priv)
    try {
      if ([IO.Path]::DirectorySeparatorChar -eq [char]92) {
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $acl.SetAccessRuleProtection($true, $false)
        $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $sys = New-Object Security.Principal.SecurityIdentifier([Security.Principal.WellKnownSidType]::LocalSystemSid, $null)
        $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
        $prop = [Security.AccessControl.PropagationFlags]::None
        $allow = [Security.AccessControl.AccessControlType]::Allow
        $full = [Security.AccessControl.FileSystemRights]::FullControl
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me, $full, $inherit, $prop, $allow)))
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sys, $full, $inherit, $prop, $allow)))
        Set-Acl -LiteralPath $priv -AclObject $acl -ErrorAction Stop
        if (-not (Get-Acl -LiteralPath $priv -ErrorAction Stop).AreAccessRulesProtected) { throw 'acl not protected' }
        if ($null -eq (Get-NoLink $priv $true) -or @(Get-ChildItem -LiteralPath $priv -Force).Count -ne 0) { throw 'bad priv' }
      }
      $cfgBody = $(if ($null -ne $script:xuCfgPrefix) { $script:xuCfgPrefix } else { '' }) + $san
      [IO.File]::WriteAllText((Join-Path $priv 'config'), $cfgBody, [Text.UTF8Encoding]::new($false))
      if ($wtSan -ne '') {
        [IO.File]::WriteAllText((Join-Path $priv 'config.worktree'), $wtSan, [Text.UTF8Encoding]::new($false))
      }
      [IO.File]::Copy($head.FullName, (Join-Path $priv 'HEAD'), $true)
      $pk = Join-Path $cm 'packed-refs'
      if (Test-Path -LiteralPath $pk) {
        $pkFi = Get-NoLink $pk $false
        if ($null -eq $pkFi -or $pkFi.Length -gt ${MAX_PACKED_REFS_BYTES}) { throw 'bad packed-refs' }
        [IO.File]::Copy($pkFi.FullName, (Join-Path $priv 'packed-refs'), $true)
      }
      $sh = Join-Path $cm 'shallow'
      if (Test-Path -LiteralPath $sh) {
        $shFi = Get-NoLink $sh $false
        if ($null -eq $shFi -or $shFi.Length -gt ${MAX_SHALLOW_BYTES}) { throw 'bad shallow' }
        [IO.File]::Copy($shFi.FullName, (Join-Path $priv 'shallow'), $true)
      }
      $infoDir = Join-Path $cm 'info'
      if (Test-Path -LiteralPath $infoDir) {
        if ($null -eq (Get-NoLink $infoDir $true)) { throw 'bad info' }
        foreach ($inf in @('exclude', 'attributes')) {
          $srcInf = Join-Path $infoDir $inf
          if (Test-Path -LiteralPath $srcInf) {
            $infFi = Get-NoLink $srcInf $false
            if ($null -eq $infFi -or $infFi.Length -gt ${MAX_CONFIG_BYTES}) { throw 'bad info file' }
            $privInfo = Join-Path $priv 'info'
            [void](New-Item -ItemType Directory -Path $privInfo -Force)
            [IO.File]::Copy($infFi.FullName, (Join-Path $privInfo $inf), $true)
          }
        }
      }
      $lt = if ([IO.Path]::DirectorySeparatorChar -eq [char]92) { 'Junction' } else { 'SymbolicLink' }
      [void](New-Item -ItemType $lt -Path (Join-Path $priv 'refs') -Target $refs.FullName)
      $rt = Join-Path $cm 'reftable'
      if (Test-Path -LiteralPath $rt) {
        $rtDi = Get-NoLink $rt $true
        if ($null -eq $rtDi) { throw 'bad reftable' }
        [void](New-Item -ItemType $lt -Path (Join-Path $priv 'reftable') -Target $rtDi.FullName)
      }
      $wts = Join-Path $cm 'worktrees'
      if (Test-Path -LiteralPath $wts) {
        $wtDi = Get-NoLink $wts $true
        if ($null -eq $wtDi) { throw 'bad worktrees' }
        [void](New-Item -ItemType $lt -Path (Join-Path $priv 'worktrees') -Target $wtDi.FullName)
      }
      return [pscustomobject]@{
        priv = $priv
        linked = $isWt
        config = @($san, $wtSan)
        safeDir = ([IO.Path]::GetFullPath($d).TrimEnd('\\', '/').Replace('\\', '/'))
        objects = $objs.FullName
        index = $(if ($hasIdx) { $idxPath } else { Join-Path $priv 'index' })
      }
    } catch {
      Remove-CrossUserGitEnv $priv
      return $null
    }
  } catch { return $null }
}
function Remove-CrossUserGitEnv([string]$priv) {
  if ([string]::IsNullOrWhiteSpace($priv) -or -not (Test-Path -LiteralPath $priv)) { return }
  foreach ($lk in @('refs', 'reftable', 'worktrees')) {
    $lp = Join-Path $priv $lk
    if (Test-Path -LiteralPath $lp) {
      try {
        if ([IO.Path]::DirectorySeparatorChar -eq [char]92) { [IO.Directory]::Delete($lp, $false) }
        else { Remove-Item -LiteralPath $lp -Force -ErrorAction SilentlyContinue }
      } catch {}
    }
  }
  try { [IO.Directory]::Delete($priv, $true) } catch { Remove-Item -LiteralPath $priv -Recurse -Force -ErrorAction SilentlyContinue }
}
`.trim();
}
