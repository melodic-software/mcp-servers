import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_SCAN_TARGETS = Object.freeze([
  "packages",
  "servers",
  "docs",
  "scripts",
  "README.md",
]);

const SKIP_DIR_NAMES = new Set(["node_modules", "dist", ".git", ".worktrees"]);
const SKIP_FIXTURE_MARKER = "/fixtures/agnostic-negative/";
const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".ico",
  ".webp",
  ".pdf",
  ".zip",
  ".gz",
  ".7z",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
]);

export const BANNED_PATTERNS = Object.freeze([
  Object.freeze({
    rule: "harness-claude-plugin-env",
    regex: /\bCLAUDE_PLUGIN_[A-Z0-9_]*/g,
    message: "hardcodes Claude Code plugin environment variable",
  }),
  Object.freeze({
    rule: "harness-claude-config-env",
    regex: /\bCLAUDE_CONFIG_DIR\b/g,
    message: "hardcodes Claude Code config directory environment variable",
  }),
  Object.freeze({
    rule: "harness-codex-env",
    regex: /\bCODEX_[A-Z0-9_]+\b/g,
    message: "hardcodes Codex-specific environment variable",
  }),
  Object.freeze({
    rule: "harness-antigravity-env",
    regex: /\bANTIGRAVITY_[A-Z0-9_]+\b/g,
    message: "hardcodes Antigravity-specific environment variable",
  }),
  Object.freeze({
    rule: "harness-agy-env",
    regex: /\bAGY_[A-Z0-9_]+\b/g,
    message: "hardcodes Antigravity CLI environment variable",
  }),
  Object.freeze({
    rule: "harness-cursor-env",
    regex: /\bCURSOR_[A-Z0-9_]+\b/g,
    message: "hardcodes Cursor-specific environment variable",
  }),
  Object.freeze({
    rule: "path-linux-home",
    regex: /\/home\/[A-Za-z0-9._-]*/g,
    message: "hardcodes a Linux /home/ path",
    ignoreHttpUrls: true,
  }),
  Object.freeze({
    rule: "path-macos-users",
    regex: /(?<!\b[A-Za-z]:)\/Users\/[A-Za-z0-9._-]+/g,
    message: "hardcodes a macOS /Users/ path",
    ignoreHttpUrls: true,
  }),
  Object.freeze({
    rule: "path-windows-users",
    regex: /\b[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}/gi,
    message: "hardcodes a Windows Users home path",
  }),
  Object.freeze({
    rule: "path-wsl-mount",
    regex: /\/mnt\/[a-z]\//g,
    message: "hardcodes a WSL /mnt/<drive>/ mount path",
    ignoreHttpUrls: true,
  }),
]);

const BUILTIN_RULE_IDS = Object.freeze(BANNED_PATTERNS.map((pattern) => pattern.rule));

const HARNESS_CONFIG_ENV_RULES = Object.freeze([
  "harness-claude-config-env",
  "harness-codex-env",
  "harness-antigravity-env",
  "harness-agy-env",
  "harness-cursor-env",
]);

export const DEFAULT_ALLOWLIST = Object.freeze([
  Object.freeze({
    pathPrefix: "packages/harness-registrar/",
    rules: HARNESS_CONFIG_ENV_RULES,
    reason: "Harness registration adapters may reference harness config environment variables.",
  }),
  Object.freeze({
    path: "servers/sql-server/skills/setup/scripts/deny-set.mjs",
    rules: Object.freeze(["harness-claude-config-env"]),
    reason: "SQL Server setup inspects user harness settings via CLAUDE_CONFIG_DIR.",
  }),
  Object.freeze({
    path: "servers/sql-server/skills/setup/scripts/register.mjs",
    rules: Object.freeze(["harness-claude-config-env"]),
    reason: "SQL Server setup locates user harness registrations via CLAUDE_CONFIG_DIR.",
  }),
  Object.freeze({
    path: "servers/sql-server/integration/setup-connect.mjs",
    rules: Object.freeze(["harness-claude-config-env"]),
    reason: "SQL Server setup integration test isolates harness config via CLAUDE_CONFIG_DIR.",
  }),
  Object.freeze({
    path: "servers/sql-server/test/setup.test.mjs",
    rules: Object.freeze(["harness-claude-config-env"]),
    reason: "SQL Server setup tests isolate harness config via CLAUDE_CONFIG_DIR.",
  }),
  Object.freeze({
    pathPrefix: "servers/sql-server/test/setup/",
    rules: Object.freeze(["harness-claude-config-env"]),
    reason: "SQL Server setup tests isolate harness config via CLAUDE_CONFIG_DIR.",
  }),
  Object.freeze({
    path: "scripts/check-agnostic.mjs",
    rules: BUILTIN_RULE_IDS,
    reason: "Scanner defines built-in rules and messages; external extra patterns still apply.",
  }),
  Object.freeze({
    path: "scripts/check-agnostic.test.mjs",
    rules: BUILTIN_RULE_IDS,
    reason:
      "Scanner tests contain synthetic fixtures for built-in rules; extra patterns still apply.",
  }),
]);

function normalizeRelPath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function ensureGlobalRegExp(regex) {
  if (regex.global) return regex;
  return new RegExp(regex.source, `${regex.flags}g`);
}

function normalizeExtraPattern(entry, index) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`extra pattern at index ${index} must be an object`);
  }
  const { rule, pattern, flags = "g", message } = entry;
  if (typeof rule !== "string" || rule.trim().length === 0) {
    throw new Error(`extra pattern at index ${index} requires a non-empty string "rule"`);
  }
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error(`extra pattern "${rule}" requires a non-empty string "pattern"`);
  }
  if (typeof message !== "string" || message.trim().length === 0) {
    throw new Error(`extra pattern "${rule}" requires a non-empty string "message"`);
  }
  if (typeof flags !== "string") {
    throw new Error(`extra pattern "${rule}" must specify "flags" as a string`);
  }
  const uniqueFlags = Array.from(new Set([...flags, "g"])).join("");
  try {
    return Object.freeze({
      rule: rule.trim(),
      regex: new RegExp(pattern, uniqueFlags),
      message: message.trim(),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`extra pattern "${rule}" has an invalid regular expression: ${detail}`);
  }
}

export function loadExtraPatterns(filePath) {
  const resolvedPath = resolve(filePath);
  const rawText = readFileSync(resolvedPath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to parse extra patterns file ${resolvedPath}: ${detail}`);
  }
  const entries = Array.isArray(parsed) ? parsed : parsed?.patterns;
  if (!Array.isArray(entries)) {
    throw new Error(
      `extra patterns file ${resolvedPath} must be a JSON array or an object with a "patterns" array`,
    );
  }
  return Object.freeze(entries.map((entry, index) => normalizeExtraPattern(entry, index)));
}

export function isRuleAllowed(file, rule, allowlist = DEFAULT_ALLOWLIST) {
  const relPath = normalizeRelPath(file);
  for (const entry of allowlist) {
    if (!entry.rules.includes(rule)) continue;
    if (entry.path && relPath === entry.path) return true;
    if (entry.pathPrefix && relPath.startsWith(entry.pathPrefix)) return true;
  }
  return false;
}

const HTTP_URL_REGEX = /\bhttps?:\/\/[^\s"'`<>()]+/gi;

function findHttpUrlRanges(lineText) {
  const ranges = [];
  for (const hit of lineText.matchAll(HTTP_URL_REGEX)) {
    ranges.push([hit.index, hit.index + hit[0].length]);
  }
  return ranges;
}

function isInsideRanges(index, ranges) {
  return ranges.some(([start, end]) => index >= start && index < end);
}

function scanLine(lineText, lineNumber, file, activePatterns) {
  const violations = [];
  const seen = new Set();
  const httpUrlRanges = findHttpUrlRanges(lineText);
  for (const pattern of activePatterns) {
    for (const hit of lineText.matchAll(pattern.regex)) {
      if (pattern.ignoreHttpUrls && isInsideRanges(hit.index, httpUrlRanges)) continue;
      const key = `${hit.index}:${hit[0]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({
        file,
        line: lineNumber,
        rule: pattern.rule,
        match: hit[0],
        message: pattern.message,
      });
    }
  }
  return violations;
}

export function scanText(text, file, { extraPatterns = [], allowlist = DEFAULT_ALLOWLIST } = {}) {
  const activeBuiltinPatterns = BANNED_PATTERNS.filter(
    (pattern) => !isRuleAllowed(file, pattern.rule, allowlist),
  );
  const activePatterns = [...activeBuiltinPatterns, ...extraPatterns].map((pattern) => ({
    rule: pattern.rule,
    regex: ensureGlobalRegExp(pattern.regex),
    message: pattern.message,
    ignoreHttpUrls: Boolean(pattern.ignoreHttpUrls),
  }));

  if (activePatterns.length === 0) return [];

  const violations = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    violations.push(...scanLine(lines[index] ?? "", index + 1, file, activePatterns));
  }
  return violations;
}

function isBinaryBuffer(bytes) {
  return bytes.subarray(0, 4096).includes(0);
}

function shouldCollectFile(rootDir, fullPath) {
  const posixRel = `/${relative(rootDir, fullPath).replaceAll("\\", "/")}`;
  if (posixRel.includes(SKIP_FIXTURE_MARKER)) return false;
  return !BINARY_EXTENSIONS.has(extname(fullPath).toLowerCase());
}

function collectFiles(rootDir, currentDir, results) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      collectFiles(rootDir, fullPath, results);
      continue;
    }
    if (entry.isFile() && shouldCollectFile(rootDir, fullPath)) {
      results.add(fullPath);
    }
  }
}

function collectTarget(resolvedRoot, targetName, results) {
  const targetPath = join(resolvedRoot, targetName);
  let stats;
  try {
    stats = statSync(targetPath);
  } catch {
    return;
  }
  if (stats.isDirectory()) {
    collectFiles(resolvedRoot, targetPath, results);
    return;
  }
  if (stats.isFile() && shouldCollectFile(resolvedRoot, targetPath)) {
    results.add(targetPath);
  }
}

export function scanRepository(repoRoot, options = {}) {
  const {
    scanTargets = options.scanDirs ?? DEFAULT_SCAN_TARGETS,
    extraPatterns = [],
    allowlist = DEFAULT_ALLOWLIST,
  } = options;
  const resolvedRoot = resolve(repoRoot);
  const files = new Set();
  for (const targetName of scanTargets) {
    collectTarget(resolvedRoot, targetName, files);
  }

  const violations = [];
  let scannedFiles = 0;
  for (const filePath of files) {
    const bytes = readFileSync(filePath);
    if (isBinaryBuffer(bytes)) continue;
    scannedFiles += 1;
    const relPath = relative(resolvedRoot, filePath).replaceAll("\\", "/");
    violations.push(
      ...scanText(bytes.toString("utf8"), relPath, {
        extraPatterns,
        allowlist,
      }),
    );
  }
  return { scannedFiles, violations };
}

export function parseCliArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "extra-patterns": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  const cliFile = values["extra-patterns"];
  if (cliFile !== undefined && cliFile.trim().length === 0) {
    throw new Error("--extra-patterns requires a non-empty file path");
  }
  const envFile = env.AGNOSTIC_EXTRA_PATTERNS_FILE?.trim();
  return {
    help: Boolean(values.help),
    extraPatternsFile: cliFile ? cliFile.trim() : envFile || undefined,
  };
}

const USAGE_TEXT = [
  "Usage: node scripts/check-agnostic.mjs [--extra-patterns <file>]",
  "",
  "Scans packages/, servers/, docs/, scripts/, and README.md for consumer-specific",
  "paths and harness-specific environment variables.",
  "",
  "Options:",
  "  --extra-patterns <file>  Load additional JSON deny patterns (or set AGNOSTIC_EXTRA_PATTERNS_FILE).",
  "  -h, --help               Show this help message.",
  "",
].join("\n");

function main() {
  let options;
  try {
    options = parseCliArgs(process.argv.slice(2), process.env);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`check-agnostic: ${detail}\n`);
    process.exitCode = 2;
    return;
  }

  if (options.help) {
    process.stdout.write(USAGE_TEXT);
    return;
  }

  let extraPatterns = [];
  if (options.extraPatternsFile) {
    try {
      extraPatterns = loadExtraPatterns(options.extraPatternsFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`check-agnostic: ${detail}\n`);
      process.exitCode = 2;
      return;
    }
  }

  const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { scannedFiles, violations } = scanRepository(repoRoot, { extraPatterns });
  if (violations.length > 0) {
    for (const violation of violations) {
      process.stderr.write(
        `${violation.file}:${violation.line}: [${violation.rule}] ${violation.message} (matched ${JSON.stringify(violation.match)})\n`,
      );
    }
    process.stderr.write(
      `check-agnostic: found ${violations.length} violation(s) across ${scannedFiles} file(s).\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`check-agnostic: OK (${scannedFiles} files scanned, 0 violations).\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
