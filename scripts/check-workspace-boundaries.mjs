import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".worktrees"]);
const SOURCE_EXTENSIONS = /\.(?:[cm]?js|[cm]?ts)$/;
const TEST_FILE_PATTERN = /\.test\.(?:[cm]?js|[cm]?ts)$/;

const IMPORT_SPECIFIER_PATTERNS = [
  /(?:^|[^\w$])import\s+(['"])([^'"]+)\1/gm,
  /(?:^|[^\w$])(?:import|export)\s+(?:type\s+)?[\w$*{},\s]+(?<=\s|\})from\s*(['"])([^'"]+)\1/gm,
  /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/gm,
];

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function extractImportSpecifiers(source) {
  const cleaned = stripComments(source);
  const specifiers = [];
  for (const pattern of IMPORT_SPECIFIER_PATTERNS) {
    for (const match of cleaned.matchAll(pattern)) {
      if (match[2] !== undefined) specifiers.push(match[2]);
    }
  }
  return specifiers;
}

function collectSourceFiles(dir, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  )) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collectSourceFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXTENSIONS.test(entry.name)) {
      out.push(full);
    }
  }
}

function readWorkspaceMember(group, groupDir, dirName) {
  const memberRoot = join(groupDir, dirName);
  const pkgPath = join(memberRoot, "package.json");
  if (!existsSync(pkgPath)) return undefined;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  return {
    group,
    dirName,
    relRoot: `${group}/${dirName}`,
    absRoot: memberRoot,
    packageName: typeof pkg.name === "string" ? pkg.name : `${group}/${dirName}`,
    dependencies: new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]),
  };
}

function listWorkspaceMembers(repoRoot) {
  const members = [];
  for (const group of ["packages", "servers"]) {
    const groupDir = join(repoRoot, group);
    if (!existsSync(groupDir)) continue;
    const entries = readdirSync(groupDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const member = readWorkspaceMember(group, groupDir, entry.name);
      if (member !== undefined) members.push(member);
    }
  }
  return members;
}

function workspacePackageName(specifier) {
  const parts = specifier.split("/");
  if (specifier.startsWith("@") && parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0] ?? specifier;
}

function checkRelativeEscape(member, relFile, specifier) {
  if (!specifier.startsWith(".")) return undefined;
  const resolved = posix.normalize(posix.join(posix.dirname(relFile), specifier));
  const prefix = `${member.relRoot}/`;
  if (resolved !== member.relRoot && !resolved.startsWith(prefix)) {
    return `${relFile} imports "${specifier}" (${resolved}), escaping workspace boundary ${member.relRoot}/`;
  }
  return undefined;
}

function checkWorkspaceDependency(member, relFile, specifier, membersByPackage) {
  if (specifier.startsWith(".") || specifier.startsWith("#") || specifier.startsWith("node:")) {
    return undefined;
  }
  const pkgName = workspacePackageName(specifier);
  const target = membersByPackage.get(pkgName);
  if (target === undefined || target.packageName === member.packageName) return undefined;

  if (member.group === "packages" && target.group === "servers") {
    return `${relFile} imports server package "${pkgName}"; shared packages under packages/ must not depend on servers/`;
  }
  if (member.group === "servers" && target.group === "servers") {
    return `${relFile} imports sibling server package "${pkgName}"; servers/ must share code via packages/, not cross-import sibling servers`;
  }
  if (!TEST_FILE_PATTERN.test(relFile) && !member.dependencies.has(pkgName)) {
    return `${relFile} imports workspace package "${pkgName}" without declaring it in ${member.relRoot}/package.json`;
  }
  return undefined;
}

export function checkWorkspaceBoundaries(repoRoot) {
  const resolvedRoot = resolve(repoRoot);
  const members = listWorkspaceMembers(resolvedRoot);
  const membersByPackage = new Map(members.map((m) => [m.packageName, m]));
  const violations = [];
  let scannedFiles = 0;

  for (const member of members) {
    const files = [];
    collectSourceFiles(join(member.absRoot, "src"), files);
    for (const absFile of files) {
      scannedFiles += 1;
      const relFile = relative(resolvedRoot, absFile).replaceAll("\\", "/");
      const source = readFileSync(absFile, "utf8");
      for (const specifier of extractImportSpecifiers(source)) {
        const escapeProblem = checkRelativeEscape(member, relFile, specifier);
        if (escapeProblem) violations.push(escapeProblem);
        const depProblem = checkWorkspaceDependency(member, relFile, specifier, membersByPackage);
        if (depProblem) violations.push(depProblem);
      }
    }
  }

  return { workspaces: members.length, scannedFiles, violations };
}

function main() {
  const repoRoot = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
  const result = checkWorkspaceBoundaries(repoRoot);
  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      process.stderr.write(`workspace-boundaries: ${violation}\n`);
    }
    process.stderr.write(
      `workspace-boundaries: found ${result.violations.length} violation(s) across ${result.scannedFiles} file(s) in ${result.workspaces} workspace(s).\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `workspace-boundaries: OK (${result.scannedFiles} files across ${result.workspaces} workspaces, 0 violations).\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
