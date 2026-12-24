import type { TargetConfig } from "../config.ts";
import {
  type ExecPort,
  type ExecResult,
  encodePowerShellCommand,
  formatExecError,
  nodeExecPort,
  runSshProbe,
} from "../exec.ts";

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

const LINUX_PS_COMMAND = "ps -eo pid=,comm=,pcpu=,rss=,etime= --sort=-pcpu";
const DARWIN_PS_COMMAND = "ps -axo pid=,pcpu=,rss=,etime=,comm=";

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
  if (trimmed.startsWith("/")) {
    const slashIdx = trimmed.lastIndexOf("/");
    return slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  }
  const backslashIdx = trimmed.lastIndexOf("\\");
  return backslashIdx >= 0 ? trimmed.slice(backslashIdx + 1) : trimmed;
}

function parseDarwinPsOutput(stdout: string): RedactedProcess[] {
  const processes: RedactedProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const match = /^(\d+)\s+(\d+(?:\.\d+)?)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(trimmed);
    if (match === null) continue;
    const pid = Number(match[1]);
    const cpuPercent = Number(match[2]);
    const rssKb = Number(match[3]);
    const elapsed = match[4] ?? "";
    const name = sanitizeExecutableName(match[5] ?? "");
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

function parsePosixPsOutput(stdout: string): RedactedProcess[] {
  const processes: RedactedProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const match = /^(\d+)\s+(.+?)\s+(\d+(?:\.\d+)?)\s+(\d+)\s+(\S+)$/.exec(trimmed);
    if (match === null) continue;
    const pid = Number(match[1]);
    const name = sanitizeExecutableName(match[2] ?? "");
    const cpuPercent = Number(match[3]);
    const rssKb = Number(match[4]);
    const elapsed = match[5] ?? "";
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
  if (target.os === "windows" && process.platform === "win32") {
    return await exec.execFile(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-InputFormat",
        "None",
        "-EncodedCommand",
        encodePowerShellCommand(WINDOWS_PS_SCRIPT),
      ],
      { timeoutMs: target.timeoutMs },
    );
  }
  if (target.os === "darwin") {
    return await exec.execFile("ps", ["-axo", "pid=,pcpu=,rss=,etime=,comm="], {
      timeoutMs: target.timeoutMs,
    });
  }
  return await exec.execFile("ps", ["-eo", "pid=,comm=,pcpu=,rss=,etime=", "--sort=-pcpu"], {
    timeoutMs: target.timeoutMs,
  });
}

async function execRemoteProcessProbe(target: TargetConfig, exec: ExecPort): Promise<ExecResult> {
  const remoteCmd =
    target.os === "windows"
      ? `powershell -NoProfile -NonInteractive -InputFormat None -EncodedCommand ${encodePowerShellCommand(WINDOWS_PS_SCRIPT)}`
      : target.os === "darwin"
        ? DARWIN_PS_COMMAND
        : LINUX_PS_COMMAND;
  return await runSshProbe(exec, target, remoteCmd);
}

export async function probeActiveProcesses(
  target: TargetConfig,
  options: ProbeProcessesOptions = {},
): Promise<ProcessProbeResult> {
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();
  const res =
    target.transport === "local"
      ? await execLocalProcessProbe(target, exec)
      : await execRemoteProcessProbe(target, exec);

  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.truncated || res.exitCode !== 0) {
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
        : target.os === "darwin"
          ? parseDarwinPsOutput(res.stdout)
          : parsePosixPsOutput(res.stdout);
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
