import { detectLocalOs, type TargetConfig } from "../config.ts";
import {
  type ExecPort,
  type ExecResult,
  formatExecError,
  nodeExecPort,
  runSshProbe,
} from "../exec.ts";
import { execFailed, powerShellArgs, powerShellCommand } from "./support.ts";

interface RedactedProcess {
  readonly pid: number;
  readonly name: string;
  readonly cpuPercent: number;
  readonly memoryMb: number;
  readonly elapsed: string;
}

export interface ProcessProbeResult {
  readonly target: string;
  readonly online: boolean;
  readonly durationMs: number;
  readonly error?: string | undefined;
  readonly processes: readonly RedactedProcess[];
}

export interface ProbeProcessesOptions {
  readonly exec?: ExecPort | undefined;
  readonly filter?: string | undefined;
  readonly sortBy?: "cpu" | "memory" | undefined;
  readonly limit?: number | undefined;
}

const LINUX_PS_ARGS = ["-eo", "pid=,comm=,pcpu=,rss=,etime=", "--sort=-pcpu"];
const DARWIN_PS_ARGS = ["-axo", "pid=,pcpu=,rss=,etime=,comm="];
const LINUX_PS_ROW =
  /^(?<pid>\d+)\s+(?<name>.+?)\s+(?<cpu>\d+(?:\.\d+)?)\s+(?<rss>\d+)\s+(?<elapsed>\S+)$/;
const DARWIN_PS_ROW =
  /^(?<pid>\d+)\s+(?<cpu>\d+(?:\.\d+)?)\s+(?<rss>\d+)\s+(?<elapsed>\S+)\s+(?<name>.+)$/;

const WINDOWS_PS_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$now = Get-Date
$rows = @(Get-Process | ForEach-Object {
  $elapsed = ""
  $elapsedSec = 0
  try {
    if ($null -ne $_.StartTime) {
      $span = $now - $_.StartTime
      $elapsedSec = [math]::Max(1, [double]$span.TotalSeconds)
      $hours = [int][math]::Floor($span.TotalHours)
      $elapsed = "{0:00}:{1:00}:{2:00}" -f $hours, $span.Minutes, $span.Seconds
    }
  } catch {}
  $cpuPct = 0
  try {
    if ($null -ne $_.CPU -and $elapsedSec -gt 0) {
      $cpuPct = [math]::Round(([double]$_.CPU / $elapsedSec) * 100, 1)
    }
  } catch {}
  [pscustomobject]@{
    pid = [int]$_.Id
    name = [string]$_.ProcessName
    cpuPercent = $cpuPct
    memoryMb = [math]::Round($_.WorkingSet64 / 1MB, 1)
    elapsed = $elapsed
  }
})
$rows | ConvertTo-Json -Depth 3 -Compress
`.trim();

function sanitizeExecutableName(raw: string): string {
  const trimmed = raw.trim();
  const separator = trimmed.startsWith("/") ? "/" : "\\";
  return trimmed.slice(trimmed.lastIndexOf(separator) + 1);
}

function parsePsOutput(stdout: string, rowPattern: RegExp): RedactedProcess[] {
  const processes: RedactedProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const row = rowPattern.exec(line.trim())?.groups;
    if (row === undefined) continue;
    const { pid: pidText, name: rawName = "", cpu, rss, elapsed = "" } = row;
    const pid = Number(pidText);
    const name = sanitizeExecutableName(rawName);
    const cpuPercent = Number(cpu);
    const rssKb = Number(rss);
    if (!Number.isFinite(pid) || name === "") continue;
    processes.push({
      pid,
      name,
      cpuPercent: Number.isFinite(cpuPercent) ? cpuPercent : 0,
      memoryMb: Number.isFinite(rssKb) ? Math.round((rssKb / 1024) * 10) / 10 : 0,
      elapsed,
    });
  }
  return processes;
}

function parseWindowsProcessOutput(stdout: string): RedactedProcess[] {
  const trimmed = stdout.trim();
  if (trimmed === "") return [];
  const raw = JSON.parse(trimmed) as RedactedProcess | RedactedProcess[];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .filter((item) => typeof item.pid === "number" && typeof item.name === "string")
    .map((item) => ({
      pid: item.pid,
      name: sanitizeExecutableName(item.name),
      cpuPercent: typeof item.cpuPercent === "number" ? item.cpuPercent : 0,
      memoryMb: typeof item.memoryMb === "number" ? item.memoryMb : 0,
      elapsed: typeof item.elapsed === "string" ? item.elapsed : "",
    }));
}

function filterAndRank(
  rows: readonly RedactedProcess[],
  options: ProbeProcessesOptions,
): readonly RedactedProcess[] {
  const needle = options.filter?.trim().toLowerCase();
  const filtered =
    needle !== undefined && needle !== ""
      ? rows.filter((row) => row.name.toLowerCase().includes(needle))
      : [...rows];

  const sortBy = options.sortBy ?? "cpu";
  filtered.sort((a, b) =>
    sortBy === "memory"
      ? b.memoryMb - a.memoryMb || b.cpuPercent - a.cpuPercent
      : b.cpuPercent - a.cpuPercent || b.memoryMb - a.memoryMb,
  );

  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  return filtered.slice(0, limit);
}

async function execLocalProcessProbe(target: TargetConfig, exec: ExecPort): Promise<ExecResult> {
  if (target.os === "windows") {
    return await exec.execFile("powershell", powerShellArgs(WINDOWS_PS_SCRIPT), {
      timeoutMs: target.timeoutMs,
    });
  }
  const args = target.os === "darwin" ? DARWIN_PS_ARGS : LINUX_PS_ARGS;
  return await exec.execFile("ps", args, { timeoutMs: target.timeoutMs });
}

async function execRemoteProcessProbe(target: TargetConfig, exec: ExecPort): Promise<ExecResult> {
  const remoteCmd =
    target.os === "windows"
      ? powerShellCommand(WINDOWS_PS_SCRIPT)
      : ["ps", ...(target.os === "darwin" ? DARWIN_PS_ARGS : LINUX_PS_ARGS)].join(" ");
  return await runSshProbe(exec, target, remoteCmd);
}

export async function probeActiveProcesses(
  configured: TargetConfig,
  options: ProbeProcessesOptions = {},
): Promise<ProcessProbeResult> {
  const target =
    configured.transport === "local" && configured.os === "windows"
      ? { ...configured, os: detectLocalOs(process.platform) }
      : configured;
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();
  const res =
    target.transport === "local"
      ? await execLocalProcessProbe(target, exec)
      : await execRemoteProcessProbe(target, exec);

  const durationMs = Date.now() - startedAt;
  if (execFailed(res)) {
    return {
      target: target.name,
      online: false,
      durationMs,
      error: formatExecError(res),
      processes: [],
    };
  }

  try {
    const parsed =
      target.os === "windows"
        ? parseWindowsProcessOutput(res.stdout)
        : parsePsOutput(res.stdout, target.os === "darwin" ? DARWIN_PS_ROW : LINUX_PS_ROW);
    return {
      target: target.name,
      online: true,
      durationMs,
      processes: filterAndRank(parsed, options),
    };
  } catch (error) {
    return {
      target: target.name,
      online: false,
      durationMs,
      error: `Failed to parse process output: ${error instanceof Error ? error.message : String(error)}`,
      processes: [],
    };
  }
}
