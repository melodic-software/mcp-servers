import { detectLocalOs, type TargetConfig, type TargetOs } from "../config.ts";
import { type ExecPort, formatExecError, nodeExecPort, runRemotePosixProbe } from "../exec.ts";
import {
  checkLocalRepoConfig,
  type DiscoveryState,
  discoverLocalGitDirs,
  LOCAL_GIT_CONCURRENCY,
  probeLocalGoneBranches,
} from "./git-discovery.ts";
import { checkLocalCrossUserRepoSafety, withPrivateCrossUserGitDir } from "./git-safety.ts";
import {
  buildJournalctlRecentErrorArgs,
  buildPosixHygieneCommand,
  buildSystemdFailedUnitsArgs,
  buildWindowsGoneBranchesScript,
  buildWindowsHostHygieneScript,
  isSystemdUnitType,
  JOURNAL_ERR_CAP,
  MAX_HYGIENE_REPOS,
  normalizeSystemdUnitTypes,
  SYSTEMD_MARKERS,
  type SystemdUnitType,
} from "./hygiene-scripts.ts";
import { execFailed, runPowerShellProbe } from "./shell-exec.ts";

interface GoneBranchRepoSummary {
  readonly path: string;
  readonly goneCount: number;
}

interface GoneBranchesHygiene {
  readonly scannedCount: number;
  readonly totalGoneBranches: number;
  readonly skippedCount: number;
  readonly accessDeniedCount: number;
  readonly failedCount: number;
  readonly unavailableRoot?: string | undefined;
  readonly repos: readonly GoneBranchRepoSummary[];
}

interface SystemdUserHygiene {
  readonly available: boolean;
  readonly unitTypes?: readonly SystemdUnitType[] | undefined;
  readonly totalTimers: number;
  readonly failedUnitCount: number;
  readonly failedUnits: readonly string[];
  readonly recentFailureCount?: number | undefined;
  readonly recentFailureCapped?: boolean | undefined;
  readonly note?: string | undefined;
}

interface VhdxFileSummary {
  readonly label: string;
  readonly fileName: string;
  readonly sizeGb: number;
  readonly sparse: boolean;
}

interface VhdxHygiene {
  readonly totalCount: number;
  readonly totalSizeGb: number;
  readonly files: readonly VhdxFileSummary[];
}

interface ScheduledTaskSummary {
  readonly name: string;
  readonly path: string;
  readonly state: string;
  readonly lastTaskResult: number;
  readonly lastRunTime?: string | undefined;
  readonly author?: string | undefined;
}

interface ScheduledTasksHygiene {
  readonly available: boolean;
  readonly totalCount: number;
  readonly runningCount: number;
  readonly unhealthyCount: number;
  readonly tasks: readonly ScheduledTaskSummary[];
  readonly note?: string | undefined;
}

export interface HostHygieneResult {
  readonly target: string;
  readonly label?: string | undefined;
  readonly transport: TargetConfig["transport"];
  readonly os: TargetOs;
  readonly online: boolean;
  readonly durationMs: number;
  readonly error?: string | undefined;
  readonly systemdUser?: SystemdUserHygiene | undefined;
  readonly vhdx?: VhdxHygiene | undefined;
  readonly scheduledTasks?: ScheduledTasksHygiene | undefined;
  readonly goneBranches?: GoneBranchesHygiene | undefined;
}

export interface ProbeHygieneOptions {
  readonly exec?: ExecPort | undefined;
  readonly taskAuthor?: string | undefined;
  readonly includeHealthyTasks?: boolean | undefined;
  readonly systemdUnitTypes?: readonly SystemdUnitType[] | undefined;
}

const UNSAFE_FILTER_CHARS = /[\0\r\n]/;

function sanitizeTaskAuthor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (UNSAFE_FILTER_CHARS.test(trimmed)) {
    throw new Error("Invalid taskAuthor: contains forbidden control characters.");
  }
  return trimmed;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function hygieneIdentity(
  target: TargetConfig,
): Pick<HostHygieneResult, "target" | "label" | "transport" | "os"> {
  return {
    target: target.name,
    ...(target.label === undefined ? {} : { label: target.label }),
    transport: target.transport,
    os: target.os,
  };
}

function offlineHygiene(
  target: TargetConfig,
  durationMs: number,
  error: string,
): HostHygieneResult {
  return {
    ...hygieneIdentity(target),
    online: false,
    durationMs,
    error,
  };
}

function normalizeArray<T>(raw: T | readonly T[] | null | undefined): readonly T[] {
  if (raw == null) return [];
  return Array.isArray(raw) ? (raw as readonly T[]) : [raw as T];
}

function sortGoneRepos(repos: GoneBranchRepoSummary[]): GoneBranchRepoSummary[] {
  repos.sort((a, b) => b.goneCount - a.goneCount || a.path.localeCompare(b.path));
  return repos;
}

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function firstNonEmptyLine(text: string): string | undefined {
  return nonEmptyLines(text)[0];
}

interface RawWindowsVhdx {
  label?: string;
  fileName?: string;
  sizeGb?: number;
  sparse?: boolean;
}

interface RawWindowsTask {
  name?: string;
  path?: string;
  state?: string;
  lastTaskResult?: number;
  lastRunTime?: string | null;
  author?: string | null;
}

interface RawWindowsScheduledTasks {
  available?: boolean;
  totalCount?: number;
  runningCount?: number;
  unhealthyCount?: number;
  tasks?: RawWindowsTask | RawWindowsTask[] | null;
  note?: string | null;
}

interface RawWindowsGoneBranches {
  scannedCount?: number;
  totalGoneBranches?: number;
  skippedCount?: number;
  accessDeniedCount?: number;
  failedCount?: number;
  unavailableRoot?: string | null;
  repos?: GoneBranchRepoSummary | GoneBranchRepoSummary[] | null;
}

interface RawWindowsHygiene {
  vhdx?: RawWindowsVhdx | RawWindowsVhdx[] | null;
  scheduledTasks?: RawWindowsScheduledTasks | null;
  goneBranches?: RawWindowsGoneBranches | null;
}

function parseWindowsVhdx(raw: RawWindowsHygiene["vhdx"]): VhdxHygiene {
  const files: VhdxFileSummary[] = [];
  for (const item of normalizeArray(raw)) {
    if (typeof item.fileName !== "string" || item.fileName === "") continue;
    files.push({
      label: typeof item.label === "string" && item.label !== "" ? item.label : item.fileName,
      fileName: item.fileName,
      sizeGb: typeof item.sizeGb === "number" && Number.isFinite(item.sizeGb) ? item.sizeGb : 0,
      sparse: Boolean(item.sparse),
    });
  }
  files.sort((a, b) => b.sizeGb - a.sizeGb || a.label.localeCompare(b.label));
  const totalSizeGb = round2(files.reduce((sum, item) => sum + item.sizeGb, 0));
  return { totalCount: files.length, totalSizeGb, files };
}

function parseWindowsTask(item: RawWindowsTask): ScheduledTaskSummary | undefined {
  if (typeof item.name !== "string" || item.name === "") return undefined;
  const hasRunTime = typeof item.lastRunTime === "string" && item.lastRunTime !== "";
  const hasAuthor = typeof item.author === "string" && item.author !== "";
  return {
    name: item.name,
    path: typeof item.path === "string" ? item.path : "\\",
    state: typeof item.state === "string" ? item.state : "Unknown",
    lastTaskResult: typeof item.lastTaskResult === "number" ? item.lastTaskResult : 0,
    ...(hasRunTime ? { lastRunTime: item.lastRunTime as string } : {}),
    ...(hasAuthor ? { author: item.author as string } : {}),
  };
}

function parseWindowsTasks(
  raw: RawWindowsScheduledTasks | null | undefined,
): ScheduledTasksHygiene {
  if (raw == null) {
    return { available: false, totalCount: 0, runningCount: 0, unhealthyCount: 0, tasks: [] };
  }
  const tasks: ScheduledTaskSummary[] = [];
  for (const item of normalizeArray(raw.tasks)) {
    const parsed = parseWindowsTask(item);
    if (parsed !== undefined) tasks.push(parsed);
  }
  const note = typeof raw.note === "string" && raw.note !== "" ? raw.note : undefined;
  return {
    available: raw.available ?? true,
    totalCount: typeof raw.totalCount === "number" ? raw.totalCount : tasks.length,
    runningCount: typeof raw.runningCount === "number" ? raw.runningCount : 0,
    unhealthyCount: typeof raw.unhealthyCount === "number" ? raw.unhealthyCount : 0,
    tasks,
    ...(note === undefined ? {} : { note }),
  };
}

function parseWindowsGone(
  raw: RawWindowsGoneBranches | null | undefined,
): GoneBranchesHygiene | undefined {
  if (raw == null) return undefined;
  const repos: GoneBranchRepoSummary[] = [];
  for (const item of normalizeArray(raw.repos)) {
    if (typeof item.path === "string" && typeof item.goneCount === "number" && item.goneCount > 0) {
      repos.push({ path: item.path, goneCount: item.goneCount });
    }
  }
  return {
    scannedCount: typeof raw.scannedCount === "number" ? raw.scannedCount : 0,
    totalGoneBranches: typeof raw.totalGoneBranches === "number" ? raw.totalGoneBranches : 0,
    skippedCount: typeof raw.skippedCount === "number" ? raw.skippedCount : 0,
    accessDeniedCount: typeof raw.accessDeniedCount === "number" ? raw.accessDeniedCount : 0,
    failedCount: typeof raw.failedCount === "number" ? raw.failedCount : 0,
    ...(typeof raw.unavailableRoot === "string" && raw.unavailableRoot !== ""
      ? { unavailableRoot: raw.unavailableRoot }
      : {}),
    repos: sortGoneRepos(repos),
  };
}

function parseWindowsHygiene(
  target: TargetConfig,
  hostStdout: string,
  goneStdout: string | undefined,
  durationMs: number,
): HostHygieneResult {
  const parsed = JSON.parse(hostStdout.trim()) as RawWindowsHygiene;
  const rawGone =
    goneStdout === undefined
      ? parsed.goneBranches
      : (JSON.parse(goneStdout.trim()) as RawWindowsGoneBranches);
  const goneBranches = parseWindowsGone(rawGone);
  return {
    ...hygieneIdentity(target),
    online: true,
    durationMs,
    vhdx: parseWindowsVhdx(parsed.vhdx),
    scheduledTasks: parseWindowsTasks(parsed.scheduledTasks),
    ...(goneBranches === undefined ? {} : { goneBranches }),
  };
}

interface PosixGoneAccumulator {
  scannedCount: number;
  totalGoneBranches: number;
  skippedCount: number;
  accessDeniedCount: number;
  failedCount: number;
  unavailableRoot?: string | undefined;
  readonly repos: GoneBranchRepoSummary[];
}

function applyGoneLine(parts: readonly string[], acc: PosixGoneAccumulator): void {
  const repoPath = parts[1] ?? "";
  const status = parts[2] ?? "failed";
  const count = Number(parts[3]) || 0;
  if (repoPath === "") return;
  if (status === "ok") {
    acc.scannedCount += 1;
    if (count > 0) {
      acc.totalGoneBranches += count;
      acc.repos.push({ path: repoPath, goneCount: count });
    }
    return;
  }
  if (status === "filter") {
    acc.skippedCount += 1;
    return;
  }
  if (status === "access-denied") {
    acc.accessDeniedCount += 1;
    return;
  }
  acc.failedCount += 1;
}

interface SystemdAccumulator {
  available: boolean;
  seen: boolean;
  unitTypes?: readonly SystemdUnitType[] | undefined;
  note?: string | undefined;
  totalTimers: number;
  recentFailureCount?: number | undefined;
  readonly failedUnits: string[];
}

function applyPosixHygieneLine(
  line: string,
  systemd: SystemdAccumulator,
  gone: PosixGoneAccumulator,
): void {
  const parts = line.split("\t");
  switch (parts[0]) {
    case SYSTEMD_MARKERS.available: {
      systemd.seen = true;
      systemd.available = parts[1] === "1";
      systemd.note = parts[2]?.trim() || undefined;
      return;
    }
    case SYSTEMD_MARKERS.unitTypes: {
      const parsed = (parts[1] ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(isSystemdUnitType);
      if (parsed.length > 0) {
        systemd.unitTypes = normalizeSystemdUnitTypes(parsed);
      }
      return;
    }
    case SYSTEMD_MARKERS.timers: {
      systemd.totalTimers = Number(parts[1]) || 0;
      return;
    }
    case SYSTEMD_MARKERS.failed: {
      const unit = parts[1]?.trim();
      if (unit) systemd.failedUnits.push(unit);
      return;
    }
    case SYSTEMD_MARKERS.recentErr: {
      const count = Number(parts[1]);
      if (Number.isFinite(count)) systemd.recentFailureCount = count;
      return;
    }
    case "===UNAVAILABLE===": {
      gone.unavailableRoot = parts[1]?.trim() || undefined;
      return;
    }
    case "===GONE===": {
      applyGoneLine(parts, gone);
      return;
    }
    default:
      return;
  }
}

function finalizeSystemdUser(
  os: TargetOs,
  systemd: SystemdAccumulator,
  fallbackUnitTypes: readonly SystemdUnitType[],
): SystemdUserHygiene | undefined {
  if (os !== "linux" || !systemd.seen) return undefined;
  const capped =
    systemd.recentFailureCount !== undefined && systemd.recentFailureCount >= JOURNAL_ERR_CAP;
  const unitTypes = systemd.available ? (systemd.unitTypes ?? fallbackUnitTypes) : undefined;
  return {
    available: systemd.available,
    ...(unitTypes === undefined ? {} : { unitTypes }),
    totalTimers: systemd.totalTimers,
    failedUnitCount: systemd.failedUnits.length,
    failedUnits: systemd.failedUnits,
    ...(systemd.recentFailureCount === undefined
      ? {}
      : { recentFailureCount: systemd.recentFailureCount }),
    ...(capped ? { recentFailureCapped: true } : {}),
    ...(systemd.note === undefined ? {} : { note: systemd.note }),
  };
}

function finalizeGoneBranches(
  reposRoot: string | undefined,
  gone: PosixGoneAccumulator,
): GoneBranchesHygiene | undefined {
  if (reposRoot === undefined) return undefined;
  return {
    scannedCount: gone.scannedCount,
    totalGoneBranches: gone.totalGoneBranches,
    skippedCount: gone.skippedCount,
    accessDeniedCount: gone.accessDeniedCount,
    failedCount: gone.failedCount,
    ...(gone.unavailableRoot === undefined ? {} : { unavailableRoot: gone.unavailableRoot }),
    repos: sortGoneRepos(gone.repos),
  };
}

function parsePosixHygiene(
  target: TargetConfig,
  stdout: string,
  systemdUnitTypes: readonly SystemdUnitType[],
  durationMs: number,
): HostHygieneResult {
  const systemd: SystemdAccumulator = {
    available: false,
    seen: false,
    totalTimers: 0,
    failedUnits: [],
  };
  const gone: PosixGoneAccumulator = {
    scannedCount: 0,
    totalGoneBranches: 0,
    skippedCount: 0,
    accessDeniedCount: 0,
    failedCount: 0,
    repos: [],
  };

  for (const line of stdout.split(/\r?\n/)) {
    applyPosixHygieneLine(line, systemd, gone);
  }

  const systemdUser = finalizeSystemdUser(target.os, systemd, systemdUnitTypes);
  const goneBranches = finalizeGoneBranches(target.reposRoot, gone);

  return {
    ...hygieneIdentity(target),
    online: true,
    durationMs,
    ...(systemdUser === undefined ? {} : { systemdUser }),
    ...(goneBranches === undefined ? {} : { goneBranches }),
  };
}

async function probeLocalSystemd(
  exec: ExecPort,
  timeoutMs: number,
  unitTypes: readonly SystemdUnitType[],
): Promise<SystemdUserHygiene> {
  const timers = await exec.execFile(
    "systemctl",
    ["--user", "list-timers", "--all", "--no-legend", "--no-pager"],
    { timeoutMs },
  );
  if (execFailed(timers)) {
    return {
      available: false,
      totalTimers: 0,
      failedUnitCount: 0,
      failedUnits: [],
      note: firstNonEmptyLine(timers.stderr) ?? formatExecError(timers),
    };
  }

  const [failedRes, journalRes] = await Promise.all([
    exec.execFile("systemctl", buildSystemdFailedUnitsArgs(unitTypes), {
      timeoutMs,
    }),
    exec.execFile("journalctl", buildJournalctlRecentErrorArgs(unitTypes), {
      timeoutMs,
    }),
  ]);

  const failedUnits = execFailed(failedRes)
    ? []
    : nonEmptyLines(failedRes.stdout)
        .map((line) => line.split(/\s+/)[0] ?? "")
        .filter((unit) => unit !== "");
  const recentFailureCount = execFailed(journalRes)
    ? undefined
    : nonEmptyLines(journalRes.stdout).length;
  const recentFailureCapped =
    recentFailureCount !== undefined && recentFailureCount >= JOURNAL_ERR_CAP;

  return {
    available: true,
    unitTypes,
    totalTimers: nonEmptyLines(timers.stdout).length,
    failedUnitCount: failedUnits.length,
    failedUnits,
    ...(recentFailureCount === undefined ? {} : { recentFailureCount }),
    ...(recentFailureCapped ? { recentFailureCapped: true } : {}),
  };
}

interface LocalGoneContext {
  readonly exec: ExecPort;
  readonly timeoutMs: number;
  readonly allowCrossUser: boolean;
}

async function inspectLocalCrossUserGoneRepo(
  repoPath: string,
  ctx: LocalGoneContext,
  acc: PosixGoneAccumulator,
): Promise<void> {
  const safety = await checkLocalCrossUserRepoSafety(repoPath);
  if (!safety.safe) {
    acc.skippedCount += 1;
    return;
  }
  const gone = await withPrivateCrossUserGitDir(
    safety,
    ({ env, safeDir }) =>
      probeLocalGoneBranches(repoPath, ctx.exec, ctx.timeoutMs, { safeDir, env }),
    { exec: ctx.exec },
  );
  if (gone === undefined) {
    acc.skippedCount += 1;
    return;
  }
  if (!gone.ok) {
    if (gone.accessDenied) acc.accessDeniedCount += 1;
    else acc.failedCount += 1;
    return;
  }
  acc.scannedCount += 1;
  if (gone.count > 0) {
    acc.totalGoneBranches += gone.count;
    acc.repos.push({ path: repoPath, goneCount: gone.count });
  }
}

async function inspectLocalGoneRepo(
  repoPath: string,
  ctx: LocalGoneContext,
  acc: PosixGoneAccumulator,
): Promise<void> {
  if (ctx.allowCrossUser) {
    await inspectLocalCrossUserGoneRepo(repoPath, ctx, acc);
    return;
  }
  const cfg = await checkLocalRepoConfig(repoPath, ctx.exec, ctx.timeoutMs);
  if (cfg.kind === "filter") {
    acc.skippedCount += 1;
    return;
  }
  if (cfg.kind === "access-denied") {
    acc.accessDeniedCount += 1;
    return;
  }
  if (cfg.kind === "error") {
    acc.failedCount += 1;
    return;
  }
  const gone = await probeLocalGoneBranches(repoPath, ctx.exec, ctx.timeoutMs);
  if (!gone.ok) {
    if (gone.accessDenied) acc.accessDeniedCount += 1;
    else acc.failedCount += 1;
    return;
  }
  acc.scannedCount += 1;
  if (gone.count > 0) {
    acc.totalGoneBranches += gone.count;
    acc.repos.push({ path: repoPath, goneCount: gone.count });
  }
}

async function probeLocalGoneRoot(
  reposRoot: string,
  ctx: LocalGoneContext,
): Promise<GoneBranchesHygiene> {
  const state: DiscoveryState = { seen: new Set(), out: [], limit: MAX_HYGIENE_REPOS };
  const ok = await discoverLocalGitDirs(reposRoot, 0, state);
  if (!ok) {
    return {
      scannedCount: 0,
      totalGoneBranches: 0,
      skippedCount: 0,
      accessDeniedCount: 0,
      failedCount: 0,
      unavailableRoot: reposRoot,
      repos: [],
    };
  }

  const canonical = state.out.filter((item) => !item.isWorktree);
  const acc: PosixGoneAccumulator = {
    scannedCount: 0,
    totalGoneBranches: 0,
    skippedCount: 0,
    accessDeniedCount: 0,
    failedCount: 0,
    repos: [],
  };
  const perRepoCtx: LocalGoneContext = {
    ...ctx,
    timeoutMs: Math.min(4000, ctx.timeoutMs),
  };
  let cursor = 0;
  const workerCount = Math.min(LOCAL_GIT_CONCURRENCY, canonical.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < canonical.length) {
      const index = cursor;
      cursor += 1;
      const item = canonical[index];
      if (item !== undefined) {
        await inspectLocalGoneRepo(item.path, perRepoCtx, acc);
      }
    }
  });
  await Promise.all(workers);

  return {
    scannedCount: acc.scannedCount,
    totalGoneBranches: acc.totalGoneBranches,
    skippedCount: acc.skippedCount,
    accessDeniedCount: acc.accessDeniedCount,
    failedCount: acc.failedCount,
    repos: sortGoneRepos(acc.repos),
  };
}

async function probeWindowsHygiene(
  target: TargetConfig,
  exec: ExecPort,
  options: { readonly taskAuthor?: string | undefined; readonly includeHealthyTasks: boolean },
  startedAt: number,
): Promise<HostHygieneResult> {
  const hostScript = buildWindowsHostHygieneScript({
    taskAuthor: options.taskAuthor,
    includeHealthyTasks: options.includeHealthyTasks,
    vhdxSearchRoots: target.vhdxSearchRoots,
  });
  const allowCrossUser = Boolean(target.allowCrossUserGitRepos);
  const [hostRes, goneRes] = await Promise.all([
    runPowerShellProbe(exec, target, hostScript),
    target.reposRoot === undefined
      ? undefined
      : runPowerShellProbe(
          exec,
          target,
          buildWindowsGoneBranchesScript(target.reposRoot, allowCrossUser),
        ),
  ]);
  const durationMs = Date.now() - startedAt;
  if (execFailed(hostRes)) {
    return offlineHygiene(target, durationMs, formatExecError(hostRes));
  }
  if (goneRes !== undefined && execFailed(goneRes)) {
    const partial = parseWindowsHygiene(target, hostRes.stdout, undefined, durationMs);
    return { ...partial, error: `Gone-branch scan failed: ${formatExecError(goneRes)}` };
  }
  return parseWindowsHygiene(target, hostRes.stdout, goneRes?.stdout, durationMs);
}

async function probeLocalPosixHygiene(
  target: TargetConfig,
  exec: ExecPort,
  systemdUnitTypes: readonly SystemdUnitType[],
  startedAt: number,
): Promise<HostHygieneResult> {
  const [systemdUser, goneBranches] = await Promise.all([
    target.os === "linux" ? probeLocalSystemd(exec, target.timeoutMs, systemdUnitTypes) : undefined,
    target.reposRoot === undefined
      ? undefined
      : probeLocalGoneRoot(target.reposRoot, {
          exec,
          timeoutMs: target.timeoutMs,
          allowCrossUser: Boolean(target.allowCrossUserGitRepos),
        }),
  ]);
  return {
    ...hygieneIdentity(target),
    online: true,
    durationMs: Date.now() - startedAt,
    ...(systemdUser === undefined ? {} : { systemdUser }),
    ...(goneBranches === undefined ? {} : { goneBranches }),
  };
}

export async function probeHostHygiene(
  configured: TargetConfig,
  options: ProbeHygieneOptions = {},
): Promise<HostHygieneResult> {
  const target =
    configured.transport === "local" && configured.os === "windows"
      ? { ...configured, os: detectLocalOs(process.platform) }
      : configured;
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();

  try {
    const taskAuthor = sanitizeTaskAuthor(options.taskAuthor);
    const includeHealthyTasks = options.includeHealthyTasks ?? false;
    const systemdUnitTypes = normalizeSystemdUnitTypes(options.systemdUnitTypes);

    if (target.transport === "wsl-interop" || target.os === "windows") {
      return await probeWindowsHygiene(
        target,
        exec,
        { taskAuthor, includeHealthyTasks },
        startedAt,
      );
    }

    if (target.transport === "local") {
      return await probeLocalPosixHygiene(target, exec, systemdUnitTypes, startedAt);
    }

    const res = await runRemotePosixProbe(
      exec,
      target,
      buildPosixHygieneCommand(target, { systemdUnitTypes }),
    );
    const durationMs = Date.now() - startedAt;
    if (execFailed(res)) {
      return offlineHygiene(target, durationMs, formatExecError(res));
    }
    return parsePosixHygiene(target, res.stdout, systemdUnitTypes, durationMs);
  } catch (error) {
    return offlineHygiene(
      target,
      Date.now() - startedAt,
      `Failed to inspect host hygiene: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
