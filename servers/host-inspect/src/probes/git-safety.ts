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
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import { join, resolve, sep, win32 as win32Path } from "node:path";

import { type ExecPort, nodeExecPort } from "../exec.ts";

const WINDOWS_SID_PATTERN = /\b(S-\d+(?:-\d+)+)\b/;
const ALLOWED_REFSTORAGE_VALUE = /^(?:files|reftable|"files"|"reftable")$/i;
const ALLOWED_OBJECTFORMAT_VALUE = /^(?:sha1|sha256|"sha1"|"sha256")$/i;
const ALLOWED_BOOL_VALUE =
  /^(?:true|false|yes|no|on|off|1|0|"true"|"false"|"yes"|"no"|"on"|"off"|"1"|"0")$/i;
const ALLOWED_AUTOCRLF_VALUE = /^(?:true|false|input)$/i;
const ALLOWED_EOL_VALUE = /^(?:lf|crlf|native)$/i;

export interface TrustedGitLineEndingDefaults {
  readonly autocrlf?: "true" | "false" | "input";
  readonly eol?: "lf" | "crlf" | "native";
  readonly excludesFile?: string;
  readonly attributesFile?: string;
}

export interface PrivateCrossUserOptions {
  readonly exec?: ExecPort | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly trustedDefaults?: TrustedGitLineEndingDefaults | undefined;
}

export const UNSAFE_CROSS_USER_CONFIG_REASON =
  "Repository .git/config contains disallowed execution/include directives or symlinked config; skipped for cross-user read-only safety.";

export const MAX_CONFIG_BYTES = 262_144;
export const MAX_POINTER_BYTES = 4096;
export const MAX_SHALLOW_BYTES = 1024 * 1024;
export const MAX_PACKED_REFS_BYTES = 16 * 1024 * 1024;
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

function splitConfigSegments(line: string): string[] {
  const parts: string[] = [];
  let inQuote = false;
  let inSection = false;
  let start = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && ch === "[" && line.slice(start, i).trim() === "") {
      inSection = true;
    } else if (inSection && !inQuote && ch === "]") {
      parts.push(line.slice(start, i + 1).trim());
      start = i + 1;
      inSection = false;
    }
  }
  const tail = line.slice(start).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

function classifySafeSection(header: string): AllowedSection | undefined {
  if (DANGEROUS_SECTION_PATTERN.test(header) || DANGEROUS_LFS_SECTION_PATTERN.test(header)) {
    return undefined;
  }
  if (/^\[\s*core\s*\]$/i.test(header)) return "core";
  if (/^\[\s*extensions\s*\]$/i.test(header)) return "extensions";
  if (/^\[\s*remote\s+"(?:[^"\\]|\\.)+"\s*\]$/i.test(header)) return "remote";
  if (/^\[\s*branch\s+"(?:[^"\\]|\\.)+"\s*\]$/i.test(header)) return "branch";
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
    for (const part of splitConfigSegments(stripped.text)) {
      if (!validateAndSanitizePart(part, state)) {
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

function formatTrustedDefaultsPrefix(defaults?: TrustedGitLineEndingDefaults): string {
  const lines: string[] = [];
  if (defaults?.autocrlf !== undefined) {
    lines.push(`\tautocrlf = ${defaults.autocrlf}`);
  }
  if (defaults?.eol !== undefined) {
    lines.push(`\teol = ${defaults.eol}`);
  }
  return lines.length === 0 ? "" : `[core]\n${lines.join("\n")}\n`;
}

async function readTrustedGitKey(
  exec: ExecPort,
  key: string,
  timeoutMs: number,
): Promise<string | undefined> {
  for (const scope of ["--global", "--system"] as const) {
    const res = await exec.execFile("git", ["config", scope, "--includes", "--get", key], {
      timeoutMs,
    });
    if (res.exitCode === 0 && !res.timedOut && !(res.truncated ?? false)) {
      const value = res.stdout.trim().toLowerCase();
      if (value !== "") return value;
    }
  }
  return undefined;
}

async function validateTrustedGitPathValue(rawStdout: string): Promise<string | undefined> {
  const value = rawStdout.replace(/[\r\n]+$/, "");
  if (/[\r\n\0]/.test(value)) return undefined;
  if (value === "") return "";
  if (UNC_OR_DEVICE_PREFIX_PATTERN.test(value)) return undefined;
  try {
    const st = await stat(value);
    return st.isFile() ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readTrustedGitPathKey(
  exec: ExecPort,
  key: string,
  timeoutMs: number,
): Promise<string | undefined> {
  for (const scope of ["--global", "--system"] as const) {
    const res = await exec.execFile(
      "git",
      ["config", scope, "--includes", "--type=path", "--get", key],
      { timeoutMs },
    );
    if (res.exitCode === 0 && !res.timedOut && !(res.truncated ?? false)) {
      return await validateTrustedGitPathValue(res.stdout);
    }
  }
  return undefined;
}

export async function readTrustedGitLineEndingDefaults(
  exec: ExecPort,
  timeoutMs: number,
): Promise<TrustedGitLineEndingDefaults> {
  const [rawAutocrlf, rawEol, excludesFile, attributesFile] = await Promise.all([
    readTrustedGitKey(exec, "core.autocrlf", timeoutMs),
    readTrustedGitKey(exec, "core.eol", timeoutMs),
    readTrustedGitPathKey(exec, "core.excludesFile", timeoutMs),
    readTrustedGitPathKey(exec, "core.attributesFile", timeoutMs),
  ]);
  const autocrlf =
    rawAutocrlf !== undefined && ALLOWED_AUTOCRLF_VALUE.test(rawAutocrlf)
      ? (rawAutocrlf as "true" | "false" | "input")
      : undefined;
  const eol =
    rawEol !== undefined && ALLOWED_EOL_VALUE.test(rawEol)
      ? (rawEol as "lf" | "crlf" | "native")
      : undefined;
  return {
    ...(autocrlf === undefined ? {} : { autocrlf }),
    ...(eol === undefined ? {} : { eol }),
    ...(excludesFile === undefined ? {} : { excludesFile }),
    ...(attributesFile === undefined ? {} : { attributesFile }),
  };
}

async function populatePrivateGitDir(
  validated: ValidatedCrossUserRepo,
  privDir: string,
  trustedDefaults?: TrustedGitLineEndingDefaults,
): Promise<boolean> {
  const configBody = `${formatTrustedDefaultsPrefix(trustedDefaults)}${validated.sanitizedConfig}`;
  await writeFile(join(privDir, "config"), configBody, "utf8");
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

function resolveTrustedWindowsSystemRoot(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (
    trimmed === "" ||
    !win32Path.isAbsolute(trimmed) ||
    UNC_OR_DEVICE_PREFIX_PATTERN.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed;
}

async function applyWindowsPrivateAcl(
  privDir: string,
  exec: ExecPort,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    const systemRoot = resolveTrustedWindowsSystemRoot(env);
    if (systemRoot === undefined) return false;
    const whoamiExe = win32Path.join(systemRoot, "System32", "whoami.exe");
    const icaclsExe = win32Path.join(systemRoot, "System32", "icacls.exe");
    const whoRes = await exec.execFile(whoamiExe, ["/user"], { timeoutMs: 5000 });
    if (whoRes.exitCode !== 0 || whoRes.timedOut || (whoRes.truncated ?? false)) {
      return false;
    }
    const sid = WINDOWS_SID_PATTERN.exec(whoRes.stdout)?.[1];
    if (sid === undefined) return false;
    const aclRes = await exec.execFile(
      icaclsExe,
      [privDir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F"],
      { timeoutMs: 5000 },
    );
    if (aclRes.exitCode !== 0 || aclRes.timedOut || (aclRes.truncated ?? false)) {
      return false;
    }
    const st = await safeLstat(privDir);
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return false;
    return (await readdir(privDir)).length === 0;
  } catch {
    return false;
  }
}

async function createAndPopulatePrivateDir(
  validated: ValidatedCrossUserRepo,
  options?: PrivateCrossUserOptions,
): Promise<string | undefined> {
  const exec = options?.exec ?? nodeExecPort;
  const env = options?.env ?? process.env;
  let privDir: string | undefined;
  try {
    privDir = await mkdtemp(join(os.tmpdir(), "host-inspect-git-"));
    if (process.platform === "win32") {
      if (!(await applyWindowsPrivateAcl(privDir, exec, env))) {
        await rm(privDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
        return undefined;
      }
    } else {
      await chmod(privDir, 0o700);
    }
    if (!(await populatePrivateGitDir(validated, privDir, options?.trustedDefaults))) {
      await rm(privDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      return undefined;
    }
    return privDir;
  } catch {
    if (privDir !== undefined) {
      await rm(privDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
    return undefined;
  }
}

export async function withPrivateCrossUserGitDir<T>(
  validated: ValidatedCrossUserRepo,
  run: (ctx: PrivateGitEnv) => Promise<T>,
  options?: PrivateCrossUserOptions,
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

  const privDir = await createAndPopulatePrivateDir(validated, options);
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
    await rm(privDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
