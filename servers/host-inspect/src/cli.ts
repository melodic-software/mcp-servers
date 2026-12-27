import {
  type ConfigEnvPort,
  type ConfigFsPort,
  loadHostInspectConfig,
  type ResolvedHostInspectConfig,
  type TargetConfig,
} from "./config.ts";
import { type ExecPort, nodeExecPort } from "./exec.ts";
import { type GitWorkspacesResult, probeGitWorkspaces } from "./probes/workspaces.ts";

export const CLI_VERSION = "0.1.0";
export const WORKSPACE_PROBE_SCHEMA_VERSION = "preflight.workspace-probe.v1";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

export interface RunCliOptions {
  readonly config?: ResolvedHostInspectConfig | undefined;
  readonly fs?: ConfigFsPort | undefined;
  readonly env?: ConfigEnvPort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly io?: CliIo | undefined;
}

export interface PreflightWorkspaceEntry {
  readonly host: string;
  readonly path: string;
  readonly repoSlug?: string | undefined;
  readonly branch: string;
  readonly upstream?: string | undefined;
  readonly ahead: number;
  readonly behind: number;
  readonly dirtyCount: number;
  readonly isWorktree: boolean;
  readonly isDetached?: boolean | undefined;
  readonly error?: string | undefined;
}

export interface PreflightProbeFailure {
  readonly source: string;
  readonly reason: string;
}

export interface PreflightWorkspaceProbeResponse {
  readonly schemaVersion: typeof WORKSPACE_PROBE_SCHEMA_VERSION;
  readonly workspaces: readonly PreflightWorkspaceEntry[];
  readonly failures: readonly PreflightProbeFailure[];
}

interface ParsedFlags {
  readonly singles: ReadonlyMap<string, string>;
  readonly booleans: ReadonlySet<string>;
}

export const HELP_TEXT = `host-inspect-cli ${CLI_VERSION} — Harness-agnostic read-only JSON CLI for host workspace inspection

Usage:
  host-inspect-cli <command> [options]

Global options:
  --config <path>          Explicit config file (overrides HOST_INSPECT_CONFIG)
  -V, --version            Show version
  -h, --help               Show this help text

Commands:
  targets
  workspaces     [--format preflight-v1|json] [--target <name>] [--repo-slug <owner/repo>]
                 [--include-clean] [--max-repos <n>] [--timeout-ms <ms>]
`;

const BOOLEAN_FLAGS = new Set(["help", "version", "include-clean"]);
const ALLOWED_FLAGS_BY_COMMAND: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  targets: new Set(["config", "help", "version"]),
  workspaces: new Set([
    "config",
    "help",
    "version",
    "format",
    "target",
    "repo-slug",
    "include-clean",
    "max-repos",
    "timeout-ms",
  ]),
});

const REPO_SLUG_PATH_PATTERN =
  /(?:^|[/\\])(?:github\.com|gitlab\.com|bitbucket\.org)[/\\]([A-Za-z0-9._-]+)[/\\]([A-Za-z0-9._-]+)(?:[/\\]|$)/i;

const defaultIo: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

class CliUsageError extends Error {}

function normalizeFlagName(raw: string): string {
  if (raw === "-h" || raw === "--help") return "help";
  if (raw === "-V" || raw === "--version") return "version";
  if (!raw.startsWith("--") || raw.length <= 2) {
    throw new CliUsageError(`Unknown argument "${raw}". Run with --help for usage.`);
  }
  return raw.slice(2);
}

interface FlagParseState {
  readonly command: string;
  readonly allowed: ReadonlySet<string>;
  readonly singles: Map<string, string>;
  readonly booleans: Set<string>;
}

function parseSingleFlagToken(
  args: readonly string[],
  index: number,
  state: FlagParseState,
): number {
  const token = args[index] ?? "";
  const eqIdx = token.startsWith("--") ? token.indexOf("=") : -1;
  const rawFlag = eqIdx > 0 ? token.slice(0, eqIdx) : token;
  const name = normalizeFlagName(rawFlag);
  if (!state.allowed.has(name)) {
    throw new CliUsageError(`Unknown flag "--${name}" for command "${state.command}".`);
  }
  if (BOOLEAN_FLAGS.has(name)) {
    if (eqIdx > 0) {
      throw new CliUsageError(`Flag "--${name}" does not take a value.`);
    }
    state.booleans.add(name);
    return index;
  }
  const value = eqIdx > 0 ? token.slice(eqIdx + 1) : args[index + 1];
  if (value === undefined || value.trim() === "") {
    throw new CliUsageError(`Flag "--${name}" requires a non-empty value.`);
  }
  state.singles.set(name, value);
  return eqIdx > 0 ? index : index + 1;
}

function parseCommandFlags(command: string, args: readonly string[]): ParsedFlags {
  const allowed = ALLOWED_FLAGS_BY_COMMAND[command];
  if (allowed === undefined) {
    throw new CliUsageError(`Unknown command "${command}". Run with --help for usage.`);
  }
  const state: FlagParseState = {
    command,
    allowed,
    singles: new Map<string, string>(),
    booleans: new Set<string>(),
  };

  for (let i = 0; i < args.length; i += 1) {
    i = parseSingleFlagToken(args, i, state);
  }

  return { singles: state.singles, booleans: state.booleans };
}

function parseBoundedInt(
  raw: string | undefined,
  flagName: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new CliUsageError(
      `Invalid --${flagName} "${raw}": must be an integer between ${min} and ${max}.`,
    );
  }
  return parsed;
}

export function deriveRepoSlugFromPath(workspacePath: string): string | undefined {
  const match = REPO_SLUG_PATH_PATTERN.exec(workspacePath);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return `${match[1]}/${match[2]}`;
}

type RepoSlugMatchResult = "match" | "mismatch" | "underivable";

function normalizeSlashPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

function relativeSegmentsUnderRoots(
  workspacePath: string,
  configuredRoots: readonly string[] | undefined,
): readonly string[] | undefined {
  const normalizedPath = normalizeSlashPath(workspacePath);
  if (configuredRoots !== undefined && configuredRoots.length > 0) {
    let bestRoot = "";
    for (const root of configuredRoots) {
      const normalizedRoot = normalizeSlashPath(root);
      if (
        normalizedRoot.length > bestRoot.length &&
        (normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`))
      ) {
        bestRoot = normalizedRoot;
      }
    }
    if (bestRoot === "") return undefined;
    const rel = normalizedPath.slice(bestRoot.length).replace(/^\/+/, "");
    return rel === "" ? [] : rel.split("/");
  }
  const allSegments = normalizedPath.split("/").filter((segment) => segment !== "");
  return allSegments.slice(-2);
}

function classifyRepoSlugMatch(
  workspacePath: string,
  derivedSlug: string | undefined,
  filterSlug: string,
  configuredRoots?: readonly string[],
): RepoSlugMatchResult {
  const normalizedFilter = filterSlug.trim().toLowerCase();
  if (normalizedFilter === "") return "match";
  if (derivedSlug !== undefined) {
    return derivedSlug.toLowerCase() === normalizedFilter ? "match" : "mismatch";
  }
  const repoName = normalizedFilter.split("/").at(-1) ?? "";
  if (repoName === "") return "mismatch";
  const relSegments = relativeSegmentsUnderRoots(workspacePath, configuredRoots);
  if (relSegments === undefined || relSegments.length === 0) return "underivable";
  if (relSegments.length >= 2) {
    return relSegments[0] === repoName ? "match" : "mismatch";
  }
  return relSegments[0] === repoName ? "match" : "underivable";
}

function collectTargetFailures(result: GitWorkspacesResult): PreflightProbeFailure[] {
  if (!result.online) {
    return [{ source: result.target, reason: result.error ?? "target offline" }];
  }
  const failures: PreflightProbeFailure[] = [];
  if (result.unavailableRoots !== undefined && result.unavailableRoots.length > 0) {
    failures.push({
      source: result.target,
      reason: `unavailable roots: ${result.unavailableRoots.join(", ")}`,
    });
  }
  if (result.error !== undefined) {
    failures.push({ source: result.target, reason: result.error });
  } else if (result.failedCount > 0) {
    failures.push({
      source: result.target,
      reason: `${result.failedCount} repository probe(s) failed`,
    });
  }
  return failures;
}

function toPreflightWorkspaceEntry(
  host: string,
  ws: GitWorkspacesResult["workspaces"][number],
  repoSlug: string | undefined,
): PreflightWorkspaceEntry {
  const errDetail = ws.error ?? ws.skippedReason;
  return {
    host,
    path: ws.path,
    ...(repoSlug === undefined ? {} : { repoSlug }),
    branch: ws.branch,
    ...(ws.upstream === undefined ? {} : { upstream: ws.upstream }),
    ahead: ws.ahead,
    behind: ws.behind,
    dirtyCount: ws.dirtyCount,
    isWorktree: ws.isWorktree,
    ...(ws.isDetached ? { isDetached: true } : {}),
    ...(errDetail === undefined ? {} : { error: errDetail }),
  };
}

function collectFilteredWorkspaces(
  result: GitWorkspacesResult,
  repoSlugFilter: string | undefined,
  targetRoots: readonly string[] | undefined,
): { readonly entries: PreflightWorkspaceEntry[]; readonly underivableCount: number } {
  const entries: PreflightWorkspaceEntry[] = [];
  const hasFilter = repoSlugFilter !== undefined && repoSlugFilter.trim() !== "";
  let underivableCount = 0;

  for (const ws of result.workspaces) {
    const repoSlug = deriveRepoSlugFromPath(ws.path);
    if (hasFilter) {
      const verdict = classifyRepoSlugMatch(ws.path, repoSlug, repoSlugFilter, targetRoots);
      if (verdict === "mismatch") continue;
      if (verdict === "underivable") {
        underivableCount += 1;
        continue;
      }
    }
    entries.push(toPreflightWorkspaceEntry(result.target, ws, repoSlug));
  }
  return { entries, underivableCount };
}

export function toPreflightWorkspaceProbeV1(
  results: readonly GitWorkspacesResult[],
  repoSlugFilter?: string,
  rootsByTarget?: ReadonlyMap<string, readonly string[]>,
): PreflightWorkspaceProbeResponse {
  const workspaces: PreflightWorkspaceEntry[] = [];
  const failures: PreflightProbeFailure[] = [];

  for (const result of results) {
    failures.push(...collectTargetFailures(result));
    if (!result.online) continue;

    const { entries, underivableCount } = collectFilteredWorkspaces(
      result,
      repoSlugFilter,
      rootsByTarget?.get(result.target),
    );
    workspaces.push(...entries);
    if (underivableCount > 0) {
      failures.push({
        source: result.target,
        reason: `${underivableCount} workspace(s) omitted from --repo-slug filter (repo slug not derivable from path)`,
      });
    }
  }

  return {
    schemaVersion: WORKSPACE_PROBE_SCHEMA_VERSION,
    workspaces,
    failures,
  };
}

function selectTargets(
  config: ResolvedHostInspectConfig,
  targetName: string | undefined,
  timeoutOverrideMs: number | undefined,
): readonly TargetConfig[] {
  const selected =
    targetName === undefined
      ? config.targets
      : config.targets.filter((item) => item.name.toLowerCase() === targetName.toLowerCase());

  if (targetName !== undefined && selected.length === 0) {
    const names = config.targets.map((item) => item.name).join(", ");
    throw new Error(`Unknown target "${targetName}". Configured targets: ${names}`);
  }
  if (timeoutOverrideMs === undefined) return selected;
  return selected.map((item) => ({ ...item, timeoutMs: timeoutOverrideMs }));
}

function formatTargetsOutput(config: ResolvedHostInspectConfig): string {
  const payload = {
    source: config.source,
    ...(config.configPath === undefined ? {} : { configPath: config.configPath }),
    defaultTimeoutMs: config.defaultTimeoutMs,
    targets: config.targets.map((target) => ({
      name: target.name,
      ...(target.label === undefined ? {} : { label: target.label }),
      transport: target.transport,
      os: target.os,
      ...(target.sshHost === undefined ? {} : { sshHost: target.sshHost }),
      ...(target.wslDistro === undefined ? {} : { wslDistro: target.wslDistro }),
      ...(target.reposRoot === undefined ? {} : { reposRoot: target.reposRoot }),
      worktreeRoots: target.worktreeRoots,
      timeoutMs: target.timeoutMs,
    })),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function buildRootsByTarget(
  targets: readonly TargetConfig[],
): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  for (const target of targets) {
    const roots: string[] = [];
    if (target.reposRoot !== undefined) roots.push(target.reposRoot);
    for (const wt of target.worktreeRoots) {
      if (!roots.includes(wt)) roots.push(wt);
    }
    map.set(target.name, roots);
  }
  return map;
}

function filterWorkspaceResultsByRepoSlug(
  results: readonly GitWorkspacesResult[],
  repoSlugFilter: string | undefined,
  rootsByTarget: ReadonlyMap<string, readonly string[]>,
): readonly GitWorkspacesResult[] {
  if (repoSlugFilter === undefined || repoSlugFilter.trim() === "") return results;
  return results.map((result) => {
    if (!result.online) return result;
    const targetRoots = rootsByTarget.get(result.target);
    const workspaces = result.workspaces.filter(
      (ws) =>
        classifyRepoSlugMatch(
          ws.path,
          deriveRepoSlugFromPath(ws.path),
          repoSlugFilter,
          targetRoots,
        ) === "match",
    );
    return { ...result, workspaces };
  });
}

async function probeTargetSafely(
  target: TargetConfig,
  options: {
    readonly exec: ExecPort;
    readonly includeClean: boolean;
    readonly maxRepos?: number | undefined;
  },
): Promise<GitWorkspacesResult> {
  const startedAt = Date.now();
  try {
    return await probeGitWorkspaces(target, options);
  } catch (error) {
    return {
      target: target.name,
      online: false,
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      scannedCount: 0,
      failedCount: 0,
      workspaces: [],
    };
  }
}

async function runWorkspacesCommand(
  config: ResolvedHostInspectConfig,
  flags: ParsedFlags,
  exec: ExecPort,
): Promise<string> {
  const format = flags.singles.get("format") ?? "preflight-v1";
  if (format !== "preflight-v1" && format !== "json") {
    throw new CliUsageError(`Invalid --format "${format}": expected "preflight-v1" or "json".`);
  }
  const maxRepos = parseBoundedInt(flags.singles.get("max-repos"), "max-repos", 1, 500);
  const timeoutMs = parseBoundedInt(flags.singles.get("timeout-ms"), "timeout-ms", 1000, 60000);
  const targetName = flags.singles.get("target");
  const repoSlug = flags.singles.get("repo-slug");
  const includeClean = flags.booleans.has("include-clean");

  const targets = selectTargets(config, targetName, timeoutMs);
  const rootsByTarget = buildRootsByTarget(targets);
  const rawResults = await Promise.all(
    targets.map((target) => probeTargetSafely(target, { exec, includeClean, maxRepos })),
  );

  if (format === "json") {
    const results = filterWorkspaceResultsByRepoSlug(rawResults, repoSlug, rootsByTarget);
    return `${JSON.stringify({ probedAt: new Date().toISOString(), results }, null, 2)}\n`;
  }
  const payload = toPreflightWorkspaceProbeV1(rawResults, repoSlug, rootsByTarget);
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const io = options.io ?? defaultIo;
  const first = argv[0];

  if (first === undefined || first === "-h" || first === "--help") {
    io.stdout(HELP_TEXT);
    return 0;
  }
  if (first === "-V" || first === "--version") {
    io.stdout(`${CLI_VERSION}\n`);
    return 0;
  }

  try {
    const flags = parseCommandFlags(first, argv.slice(1));
    if (flags.booleans.has("help")) {
      io.stdout(HELP_TEXT);
      return 0;
    }
    if (flags.booleans.has("version")) {
      io.stdout(`${CLI_VERSION}\n`);
      return 0;
    }

    const config =
      options.config ??
      (await loadHostInspectConfig({
        configPath: flags.singles.get("config"),
        fs: options.fs,
        env: options.env,
      }));

    if (first === "targets") {
      io.stdout(formatTargetsOutput(config));
      return 0;
    }
    const output = await runWorkspacesCommand(config, flags, options.exec ?? nodeExecPort);
    io.stdout(output);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`${message}\n`);
    return error instanceof CliUsageError ? 2 : 1;
  }
}
