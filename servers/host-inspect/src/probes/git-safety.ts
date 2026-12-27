import { execFile as execFileCallback } from "node:child_process";
import type { Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCallback);
const WINDOWS_SID_PATTERN = /\b(S-\d+(?:-\d+)+)\b/;
const ALLOWED_REFSTORAGE_VALUE = /^(?:files|reftable|"files"|"reftable")$/i;
const ALLOWED_OBJECTFORMAT_VALUE = /^(?:sha1|sha256|"sha1"|"sha256")$/i;
const ALLOWED_BOOL_VALUE =
  /^(?:true|false|yes|no|on|off|1|0|"true"|"false"|"yes"|"no"|"on"|"off"|"1"|"0")$/i;

export const UNSAFE_CROSS_USER_CONFIG_REASON =
  "Repository .git/config contains disallowed execution/include directives or symlinked config; skipped for cross-user read-only safety.";

const MAX_CONFIG_BYTES = 262_144;
const MAX_POINTER_BYTES = 4096;
const MAX_SHALLOW_BYTES = 1024 * 1024;
const MAX_PACKED_REFS_BYTES = 16 * 1024 * 1024;
const PARENT_TRAVERSAL_PATTERN = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const UNC_OR_DEVICE_PREFIX_PATTERN = /^(?:[\\/]{2}|\\\?\?\\)/;

const DANGEROUS_SECTION_PATTERN =
  /^\[\s*(?:filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)(?:[\s"\].]|$)/i;
const DANGEROUS_LFS_SECTION_PATTERN = /^\[\s*lfs(?:\s*\.\s*|\s+")extension(?:[."\]]|\s|$)/i;
const DANGEROUS_KEY_PATTERN =
  /^(?:[a-z0-9.-]*\.)?(?:fsmonitor|sshcommand|hookspath|pager|external|credential|uploadpack|receivepack|alias|filter|gitproxy|askpass|editor|textconv|driver|clean|smudge|process|extension|alternaterefscommand|program|cmd|command|helper|worktree|excludesfile|attributesfile)$/i;
const DANGEROUS_LFS_KEY_PATTERN = /(?:^|\.)lfs\.extension(?:\.|$)/i;

type AllowedSection = "core" | "extensions" | "remote" | "branch" | "other";

const ALLOWED_KEYS_BY_SECTION: Readonly<
  Record<Exclude<AllowedSection, "other">, ReadonlySet<string>>
> = {
  core: new Set([
    "repositoryformatversion",
    "filemode",
    "bare",
    "logallrefupdates",
    "ignorecase",
    "precomposeunicode",
    "autocrlf",
    "symlinks",
    "eol",
    "safecrlf",
    "quotepath",
    "longpaths",
  ]),
  extensions: new Set(["objectformat", "refstorage", "worktreeconfig"]),
  remote: new Set(["url", "fetch"]),
  branch: new Set(["remote", "merge"]),
};

function stripCommentAndCheckContinuation(
  phys: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false } {
  let inQuote = false;
  let out = "";
  for (let i = 0; i < phys.length; i += 1) {
    const ch = phys[i];
    if (ch === "\\") {
      if (i + 1 < phys.length) {
        out += `\\${phys[i + 1]}`;
        i += 1;
        continue;
      }
      return { ok: false };
    }
    if (!inQuote && (ch === "#" || ch === ";")) {
      return { ok: true, text: out };
    }
    if (ch === '"') {
      inQuote = !inQuote;
    }
    out += ch;
  }
  return { ok: true, text: out };
}

function classifySafeSection(header: string): AllowedSection | undefined {
  if (DANGEROUS_SECTION_PATTERN.test(header) || DANGEROUS_LFS_SECTION_PATTERN.test(header)) {
    return undefined;
  }
  if (/^\[\s*core\s*\]$/i.test(header)) return "core";
  if (/^\[\s*extensions\s*\]$/i.test(header)) return "extensions";
  if (/^\[\s*remote\s+"[^"]+"\s*\]$/i.test(header)) return "remote";
  if (/^\[\s*branch\s+"[^"]+"\s*\]$/i.test(header)) return "branch";
  return "other";
}

function isValidExtensionDirective(lowerKey: string, eqIndex: number, trimmed: string): boolean {
  if (lowerKey === "worktreeconfig") {
    return eqIndex < 0 || ALLOWED_BOOL_VALUE.test(trimmed.slice(eqIndex + 1).trim());
  }
  if (lowerKey !== "refstorage" && lowerKey !== "objectformat") return true;
  if (eqIndex < 0) return false;
  const val = trimmed.slice(eqIndex + 1).trim();
  return lowerKey === "refstorage"
    ? ALLOWED_REFSTORAGE_VALUE.test(val)
    : ALLOWED_OBJECTFORMAT_VALUE.test(val);
}

function validateAndSanitizePart(
  trimmed: string,
  state: { section: AllowedSection; readonly out: string[] },
): boolean {
  if (trimmed === "") return true;
  if (trimmed.startsWith("[")) {
    const next = classifySafeSection(trimmed);
    if (next === undefined) return false;
    state.section = next;
    if (next !== "other") {
      state.out.push(trimmed);
    }
    return true;
  }
  const eqIndex = trimmed.indexOf("=");
  const key = (eqIndex >= 0 ? trimmed.slice(0, eqIndex) : trimmed).trim();
  if (DANGEROUS_KEY_PATTERN.test(key) || DANGEROUS_LFS_KEY_PATTERN.test(key)) {
    return false;
  }
  const lowerKey = key.toLowerCase();
  if (state.section === "extensions" && !isValidExtensionDirective(lowerKey, eqIndex, trimmed)) {
    return false;
  }
  if (state.section !== "other" && ALLOWED_KEYS_BY_SECTION[state.section].has(lowerKey)) {
    state.out.push(`\t${trimmed}`);
  }
  return true;
}

function sanitizeCrossUserGitConfig(raw: string): string | undefined {
  if (raw.includes("\0") || Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) {
    return undefined;
  }
  const state: { section: AllowedSection; readonly out: string[] } = {
    section: "other",
    out: [],
  };
  for (const phys of raw.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const stripped = stripCommentAndCheckContinuation(phys);
    if (!stripped.ok) return undefined;
    const splitSections = stripped.text.replace(/\](?=[^\r\n])/g, "]\n");
    for (const part of splitSections.split("\n")) {
      if (!validateAndSanitizePart(part.trim(), state)) {
        return undefined;
      }
    }
  }
  return `${state.out.join("\n")}\n`;
}

export function hasDangerousGitConfigContent(raw: string): boolean {
  return sanitizeCrossUserGitConfig(raw) === undefined;
}

async function safeLstat(targetPath: string): Promise<Stats | undefined> {
  try {
    return await lstat(targetPath);
  } catch {
    return undefined;
  }
}

async function readAndSanitizeConfigFile(
  filePath: string,
  required: boolean,
): Promise<{ readonly ok: true; readonly sanitized?: string } | { readonly ok: false }> {
  const st = await safeLstat(filePath);
  if (st === undefined) {
    return required ? { ok: false } : { ok: true };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) {
    return { ok: false };
  }
  try {
    const content = await readFile(filePath, "utf8");
    const sanitized = sanitizeCrossUserGitConfig(content);
    return sanitized === undefined ? { ok: false } : { ok: true, sanitized };
  } catch {
    return { ok: false };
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
  | { readonly ok: true; readonly gitDir: string; readonly commonDir: string }
  | { readonly ok: false }
> {
  const rawPointer = await readSmallPointerFile(join(repoPath, ".git"));
  if (rawPointer === undefined || /[\r\n]/.test(rawPointer)) {
    return { ok: false };
  }
  const match = /^gitdir:\s*(.+)$/.exec(rawPointer);
  const rawTarget = match?.[1]?.trim();
  if (
    rawTarget === undefined ||
    rawTarget === "" ||
    UNC_OR_DEVICE_PREFIX_PATTERN.test(rawTarget) ||
    PARENT_TRAVERSAL_PATTERN.test(rawTarget)
  ) {
    return { ok: false };
  }
  const gitDir = resolve(repoPath, rawTarget);
  if (UNC_OR_DEVICE_PREFIX_PATTERN.test(gitDir)) {
    return { ok: false };
  }
  const gitDirStat = await safeLstat(gitDir);
  if (gitDirStat === undefined || gitDirStat.isSymbolicLink() || !gitDirStat.isDirectory()) {
    return { ok: false };
  }

  const commonFile = join(gitDir, "commondir");
  const commonStat = await safeLstat(commonFile);
  if (commonStat === undefined) {
    return { ok: true, gitDir, commonDir: gitDir };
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

async function resolveSafeDirectoryRealpath(repoPath: string): Promise<string | undefined> {
  try {
    const physical = await realpath(repoPath);
    const normalized = physical.replaceAll("\\", "/").replace(/\/+$/, "");
    return normalized === "" ? "/" : normalized;
  } catch {
    return undefined;
  }
}

export interface ValidatedCrossUserRepo {
  readonly safe: true;
  readonly safeDir: string;
  readonly gitDir: string;
  readonly commonDir: string;
  readonly sanitizedConfig: string;
  readonly sanitizedWorktreeConfig?: string;
}

async function hasReftableDir(commonDir: string, gitDir: string): Promise<boolean> {
  return (
    (await safeLstat(join(commonDir, "reftable"))) !== undefined ||
    (await safeLstat(join(gitDir, "reftable"))) !== undefined
  );
}

async function validateDirectoryGitRepo(
  safeDir: string,
  gitPath: string,
): Promise<ValidatedCrossUserRepo | { readonly safe: false }> {
  if ((await safeLstat(join(gitPath, "commondir"))) !== undefined) {
    return { safe: false };
  }
  const mainCfg = await readAndSanitizeConfigFile(join(gitPath, "config"), true);
  const wtCfg = await readAndSanitizeConfigFile(join(gitPath, "config.worktree"), false);
  if (!mainCfg.ok || mainCfg.sanitized === undefined || !wtCfg.ok) {
    return { safe: false };
  }
  return {
    safe: true,
    safeDir,
    gitDir: gitPath,
    commonDir: gitPath,
    sanitizedConfig: mainCfg.sanitized,
    ...(wtCfg.sanitized === undefined ? {} : { sanitizedWorktreeConfig: wtCfg.sanitized }),
  };
}

async function validateLinkedWorktreeRepo(
  repoPath: string,
  safeDir: string,
): Promise<ValidatedCrossUserRepo | { readonly safe: false }> {
  const resolved = await resolveWorktreeGitDirs(repoPath);
  if (!resolved.ok) {
    return { safe: false };
  }
  const hasSeparateCommon = resolved.commonDir !== resolved.gitDir;
  if (hasSeparateCommon && (await hasReftableDir(resolved.commonDir, resolved.gitDir))) {
    return { safe: false };
  }
  const commonCfg = await readAndSanitizeConfigFile(join(resolved.commonDir, "config"), true);
  const gitCfg = hasSeparateCommon
    ? await readAndSanitizeConfigFile(join(resolved.gitDir, "config"), false)
    : { ok: true as const };
  const wtCfg = await readAndSanitizeConfigFile(join(resolved.gitDir, "config.worktree"), false);
  if (!commonCfg.ok || commonCfg.sanitized === undefined || !gitCfg.ok || !wtCfg.ok) {
    return { safe: false };
  }
  return {
    safe: true,
    safeDir,
    gitDir: resolved.gitDir,
    commonDir: resolved.commonDir,
    sanitizedConfig: commonCfg.sanitized,
    ...(wtCfg.sanitized === undefined ? {} : { sanitizedWorktreeConfig: wtCfg.sanitized }),
  };
}

export async function checkLocalCrossUserRepoSafety(
  repoPath: string,
): Promise<ValidatedCrossUserRepo | { readonly safe: false }> {
  const safeDir = await resolveSafeDirectoryRealpath(repoPath);
  if (safeDir === undefined) {
    return { safe: false };
  }

  const gitPath = join(repoPath, ".git");
  const gitStat = await safeLstat(gitPath);
  if (gitStat === undefined || gitStat.isSymbolicLink()) {
    return { safe: false };
  }

  if (gitStat.isDirectory()) {
    return await validateDirectoryGitRepo(safeDir, gitPath);
  }

  if (!gitStat.isFile()) {
    return { safe: false };
  }

  return await validateLinkedWorktreeRepo(repoPath, safeDir);
}

export interface PrivateGitEnv {
  readonly env: Readonly<Record<string, string>>;
  readonly safeDir: string;
}

async function linkOptionalSubdir(
  source: string,
  dest: string,
  required: boolean,
): Promise<boolean> {
  const st = await safeLstat(source);
  if (st === undefined) return !required;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  await symlink(source, dest, process.platform === "win32" ? "junction" : "dir");
  return true;
}

async function copyOptionalRegularFile(
  source: string,
  dest: string,
  maxBytes: number,
): Promise<boolean> {
  const st = await safeLstat(source);
  if (st === undefined) return true;
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return false;
  await copyFile(source, dest);
  return true;
}

async function copyOptionalInfoFiles(commonDir: string, privDir: string): Promise<boolean> {
  const infoDir = join(commonDir, "info");
  const infoStat = await safeLstat(infoDir);
  if (infoStat === undefined) return true;
  if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return false;
  const privInfo = join(privDir, "info");
  for (const name of ["exclude", "attributes"] as const) {
    const src = join(infoDir, name);
    const st = await safeLstat(src);
    if (st === undefined) continue;
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_CONFIG_BYTES) {
      return false;
    }
    await mkdir(privInfo, { recursive: true });
    await copyFile(src, join(privInfo, name));
  }
  return true;
}

async function hasSafeObjectsDir(commonDir: string): Promise<boolean> {
  const objectsDir = join(commonDir, "objects");
  const objStat = await safeLstat(objectsDir);
  if (objStat === undefined || objStat.isSymbolicLink() || !objStat.isDirectory()) {
    return false;
  }
  const infoDir = join(objectsDir, "info");
  const infoStat = await safeLstat(infoDir);
  if (infoStat === undefined) return true;
  if (infoStat.isSymbolicLink() || !infoStat.isDirectory()) return false;
  return (await safeLstat(join(infoDir, "alternates"))) === undefined;
}

async function populatePrivateGitDir(
  validated: ValidatedCrossUserRepo,
  privDir: string,
): Promise<boolean> {
  await writeFile(join(privDir, "config"), validated.sanitizedConfig, "utf8");
  if (validated.sanitizedWorktreeConfig !== undefined) {
    await writeFile(join(privDir, "config.worktree"), validated.sanitizedWorktreeConfig, "utf8");
  }
  await copyFile(join(validated.gitDir, "HEAD"), join(privDir, "HEAD"));

  const packedOk = await copyOptionalRegularFile(
    join(validated.commonDir, "packed-refs"),
    join(privDir, "packed-refs"),
    MAX_PACKED_REFS_BYTES,
  );
  const shallowOk = await copyOptionalRegularFile(
    join(validated.commonDir, "shallow"),
    join(privDir, "shallow"),
    MAX_SHALLOW_BYTES,
  );
  const infoOk = await copyOptionalInfoFiles(validated.commonDir, privDir);
  const refsOk = await linkOptionalSubdir(
    join(validated.commonDir, "refs"),
    join(privDir, "refs"),
    true,
  );
  if (
    validated.gitDir !== validated.commonDir &&
    (await hasReftableDir(validated.commonDir, validated.gitDir))
  ) {
    return false;
  }
  const reftableOk = await linkOptionalSubdir(
    join(validated.commonDir, "reftable"),
    join(privDir, "reftable"),
    false,
  );
  const wtsOk = await linkOptionalSubdir(
    join(validated.commonDir, "worktrees"),
    join(privDir, "worktrees"),
    false,
  );
  return packedOk && shallowOk && infoOk && refsOk && reftableOk && wtsOk;
}

async function applyWindowsPrivateAcl(privDir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("whoami", ["/user"], {
      timeout: 5000,
    });
    const sid = WINDOWS_SID_PATTERN.exec(stdout)?.[1];
    if (sid === undefined) return false;
    await execFileAsync(
      "icacls",
      [privDir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"],
      { timeout: 5000 },
    );
    const st = await safeLstat(privDir);
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
    return (await readdir(privDir)).length === 0;
  } catch {
    return false;
  }
}

async function createAndPopulatePrivateDir(
  validated: ValidatedCrossUserRepo,
): Promise<string | undefined> {
  let privDir: string | undefined;
  try {
    privDir = await mkdtemp(join(os.tmpdir(), "host-inspect-git-"));
    if (process.platform === "win32") {
      if (!(await applyWindowsPrivateAcl(privDir))) {
        await rm(privDir, { recursive: true, force: true });
        return undefined;
      }
    } else {
      await chmod(privDir, 0o700);
    }
    if (!(await populatePrivateGitDir(validated, privDir))) {
      await rm(privDir, { recursive: true, force: true });
      return undefined;
    }
    return privDir;
  } catch {
    if (privDir !== undefined) {
      await rm(privDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return undefined;
  }
}

export async function withPrivateCrossUserGitDir<T>(
  validated: ValidatedCrossUserRepo,
  run: (ctx: PrivateGitEnv) => Promise<T>,
): Promise<T | undefined> {
  const headStat = await safeLstat(join(validated.gitDir, "HEAD"));
  if (
    headStat === undefined ||
    headStat.isSymbolicLink() ||
    !headStat.isFile() ||
    headStat.size > MAX_POINTER_BYTES ||
    !(await hasSafeObjectsDir(validated.commonDir))
  ) {
    return undefined;
  }

  const indexSource = join(validated.gitDir, "index");
  const indexStat = await safeLstat(indexSource);
  if (indexStat !== undefined && (indexStat.isSymbolicLink() || !indexStat.isFile())) {
    return undefined;
  }

  const privDir = await createAndPopulatePrivateDir(validated);
  if (privDir === undefined) {
    return undefined;
  }

  try {
    const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
    const env: Record<string, string> = {
      GIT_NO_LAZY_FETCH: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: nullDevice,
      GIT_DIR: privDir,
      GIT_OBJECT_DIRECTORY: join(validated.commonDir, "objects"),
      GIT_INDEX_FILE: indexStat === undefined ? join(privDir, "index") : indexSource,
    };
    return await run({ env, safeDir: validated.safeDir });
  } finally {
    await rm(privDir, { recursive: true, force: true });
  }
}

export function buildPosixCrossUserGuardSnippet(): string {
  const awkCheck = [
    'BEGIN{bad=0; sec="other"}',
    "{",
    '  sub(/\\r$/, "")',
    '  if (NR==1) sub(/^\\357\\273\\277/, "")',
    '  out=""; inq=0; len=length($0)',
    "  for (i=1; i<=len; i++) {",
    "    ch = substr($0, i, 1)",
    '    if (ch == "\\\\") {',
    "      if (i < len) { out = out ch substr($0, i+1, 1); i++; continue }",
    "      bad=1; exit 1",
    "    }",
    '    if (!inq && (ch == "#" || ch == ";")) break',
    '    if (ch == "\\"") inq = !inq',
    "    out = out ch",
    "  }",
    '  gsub(/\\]/, "]\\n", out)',
    '  n = split(out, arr, "\\n")',
    "  for (j=1; j<=n; j++) {",
    '    s = arr[j]; sub(/^[ \\t]+/, "", s); sub(/[ \\t]+$/, "", s)',
    '    if (s == "") continue',
    "    ls = tolower(s)",
    '    if (substr(ls, 1, 1) == "[") {',
    '      if (ls ~ /^\\[[ \\t]*(filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)([ \\t"\\].]|$)/ || ls ~ /^\\[[ \\t]*lfs([ \\t]*\\.[ \\t]*|[ \\t]+")extension([."\\]]|[ \\t]|$)/) { bad=1; exit 1 }',
    '      if (ls ~ /^\\[[ \\t]*core[ \\t]*\\]$/) { sec="core"; if (emit) print s }',
    '      else if (ls ~ /^\\[[ \\t]*extensions[ \\t]*\\]$/) { sec="extensions"; if (emit) print s }',
    '      else if (ls ~ /^\\[[ \\t]*remote[ \\t]+"[^"]+"[ \\t]*\\]$/) { sec="remote"; if (emit) print s }',
    '      else if (ls ~ /^\\[[ \\t]*branch[ \\t]+"[^"]+"[ \\t]*\\]$/) { sec="branch"; if (emit) print s }',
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
    `    LC_ALL=C awk -v emit=1 '${awkCheck}' "$f" > "$dest" || return 1`,
    "  else",
    `    LC_ALL=C awk -v emit=0 '${awkCheck}' "$f" || return 1`,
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
      $inq = $false
      for ($i = 0; $i -lt $phys.Length; $i++) {
        $ch = $phys[$i]
        if ($ch -eq [char]92) {
          if (($i + 1) -lt $phys.Length) { [void]$sb.Append($ch).Append($phys[$i + 1]); $i++; continue }
          return $null
        }
        if (-not $inq -and ($ch -eq '#' -or $ch -eq ';')) { break }
        if ($ch -eq '"') { $inq = -not $inq }
        [void]$sb.Append($ch)
      }
      foreach ($ln in ([regex]::Replace($sb.ToString(), '\\](?=[^\\r\\n])', "]\`n") -split '\\n')) {
        $t = $ln.Trim()
        if ($t -eq '') { continue }
        if ($t.StartsWith('[')) {
          if ($t -match '(?i)^\\[\\s*(filter|include|includeif|credential|alias|difftool|mergetool|gpg|pager|uploadpack|receivepack)([\\s"\\].]|$)' -or $t -match '(?i)^\\[\\s*lfs(\\s*\\.\\s*|\\s+")extension([."\\]]|\\s|$)') { return $null }
          if ($t -match '(?i)^\\[\\s*core\\s*\\]$') { $sec = 'core'; $san.Add($t) }
          elseif ($t -match '(?i)^\\[\\s*extensions\\s*\\]$') { $sec = 'extensions'; $san.Add($t) }
          elseif ($t -match '(?i)^\\[\\s*remote\\s+"[^"]+"\\s*\\]$') { $sec = 'remote'; $san.Add($t) }
          elseif ($t -match '(?i)^\\[\\s*branch\\s+"[^"]+"\\s*\\]$') { $sec = 'branch'; $san.Add($t) }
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
        Set-Acl -LiteralPath $priv -AclObject $acl
        if ($null -eq (Get-NoLink $priv $true) -or @(Get-ChildItem -LiteralPath $priv -Force).Count -ne 0) { throw 'bad priv' }
      }
      [IO.File]::WriteAllText((Join-Path $priv 'config'), $san, [Text.UTF8Encoding]::new($false))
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
