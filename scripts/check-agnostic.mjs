import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SCAN_DIRS = Object.freeze(["packages", "servers"]);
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

/**
 * Banned patterns representing personal/host/org/tool-lock-in literals that must never leak into
 * public, vendor-agnostic packages or servers.
 */
export const BANNED_PATTERNS = Object.freeze([
  { rule: "tool-ghq", regex: /\bghq\b/g, message: "references personal ghq layout" },
  { rule: "tool-vault-exec", regex: /vault-exec/g, message: "hardcodes vault-exec wrapper" },
  {
    rule: "harness-claude-plugin-env",
    regex: /CLAUDE_PLUGIN_/g,
    message: "hardcodes Claude Code plugin environment variable",
  },
  {
    rule: "host-melo-desk",
    regex: /\bmelo-desk\b/gi,
    message: "references personal host melo-desk",
  },
  {
    rule: "host-melo-lap",
    regex: /\bmelo-lap\b/gi,
    message: "references personal host melo-lap",
  },
  {
    rule: "host-melo-prefix",
    regex: /\bmelo-[a-z0-9-]+\b/gi,
    message: "references org/machine-specific melo-* identifier",
  },
  {
    rule: "path-linux-home",
    regex: /\/home\/[A-Za-z0-9._-]*/g,
    message: "hardcodes a Linux /home/ path",
  },
  {
    rule: "path-windows-users",
    regex: /C:\\{1,2}Users\\{1,2}/gi,
    message: "hardcodes a Windows C:\\Users\\ path",
  },
]);

/**
 * @typedef {{ file: string; line: number; rule: string; match: string; message: string }} AgnosticViolation
 */

/**
 * Scans text content line-by-line for banned vendor/host/user literals.
 *
 * @param {string} text
 * @param {string} file
 * @returns {AgnosticViolation[]}
 */
export function scanText(text, file) {
  /** @type {AgnosticViolation[]} */
  const violations = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? "";
    const seen = new Set();
    for (const pattern of BANNED_PATTERNS) {
      const matcher = new RegExp(pattern.regex.source, pattern.regex.flags);
      let hit = matcher.exec(lineText);
      while (hit !== null) {
        const key = `${index + 1}:${hit.index}:${hit[0]}`;
        if (!seen.has(key)) {
          seen.add(key);
          violations.push({
            file,
            line: index + 1,
            rule: pattern.rule,
            match: hit[0],
            message: pattern.message,
          });
        }
        hit = matcher.exec(lineText);
      }
    }
  }
  return violations;
}

function isBinaryBuffer(bytes) {
  const sampleLength = Math.min(bytes.length, 4096);
  for (let i = 0; i < sampleLength; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

function collectFiles(rootDir, currentDir, results) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      collectFiles(rootDir, join(currentDir, entry.name), results);
      continue;
    }
    if (!entry.isFile()) continue;
    const fullPath = join(currentDir, entry.name);
    const posixRel = `/${relative(rootDir, fullPath).replaceAll("\\", "/")}`;
    if (posixRel.includes(SKIP_FIXTURE_MARKER)) continue;
    if (BINARY_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
    results.push(fullPath);
  }
}

/**
 * Scans target subdirectories (`packages/`, `servers/` by default) under `repoRoot`.
 *
 * @param {string} repoRoot
 * @param {{ scanDirs?: readonly string[] }} [options]
 * @returns {{ scannedFiles: number; violations: AgnosticViolation[] }}
 */
export function scanRepository(repoRoot, { scanDirs = DEFAULT_SCAN_DIRS } = {}) {
  const resolvedRoot = resolve(repoRoot);
  /** @type {string[]} */
  const files = [];
  for (const dirName of scanDirs) {
    const targetDir = join(resolvedRoot, dirName);
    try {
      if (!statSync(targetDir).isDirectory()) continue;
    } catch {
      continue;
    }
    collectFiles(resolvedRoot, targetDir, files);
  }

  /** @type {AgnosticViolation[]} */
  const violations = [];
  let scannedFiles = 0;
  for (const filePath of files) {
    const bytes = readFileSync(filePath);
    if (isBinaryBuffer(bytes)) continue;
    scannedFiles += 1;
    const relPath = relative(resolvedRoot, filePath).replaceAll("\\", "/");
    violations.push(...scanText(bytes.toString("utf8"), relPath));
  }
  return { scannedFiles, violations };
}

function main() {
  const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const { scannedFiles, violations } = scanRepository(repoRoot);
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
