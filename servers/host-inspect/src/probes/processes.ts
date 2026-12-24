import type { TargetConfig } from "../config.ts";
import {
  type ExecPort,
  type ExecResult,
  encodePowerShellCommand,
  formatExecError,
  nodeExecPort,
  runSshProbe,
} from "../exec.ts";

export interface RedactedProcess {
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
const DARWIN_PS_COMMAND = "ps -axo pid=,comm=,pcpu=,rss=,etime=";

const WINDOWS_PS_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$now = Get-Date
$rows = @(Get-Process | ForEach-Object {
  $elapsed = ""
  try {
    if ($null -ne $_.StartTime) {
      $span = $now - $_.StartTime
      $elapsed = "{0:00}:{1:00}:{2:00}" -f [int]$span.TotalHours, $span.Minutes, $span.Seconds
    }
  } catch {}
  $cpu = 0
  try { if ($null -ne $_.CPU) { $cpu = [math]::Round([double]$_.CPU, 1) } } catch {}
  [pscustomobject]@{
    pid = [int]$_.Id
    name = [string]$_.ProcessName
    cpuPercent = $cpu
    memoryMb = [math]::Round($_.WorkingSet64 / 1MB, 1)
    elapsed = $elapsed
  }
})
$rows | ConvertTo-Json -Depth 3 -Compress
`.trim();

function sanitizeExecutableName(raw: string): string {
  const firstToken = raw.trim().split(/\s+/)[0] ?? "";
  const slashIdx = Math.max(firstToken.lastIndexOf("/"), firstToken.lastIndexOf("\\"));
  return slashIdx >= 0 ? firstToken.slice(slashIdx + 1) : firstToken;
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

export async function probeActiveProcesses(
  target: TargetConfig,
  options: ProbeProcessesOptions = {},
): Promise<ProcessProbeResult> {
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();

  let res: ExecResult;
  if (target.transport === "local") {
    if (target.os === "windows" && process.platform === "win32") {
      res = await exec.execFile(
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
    } else if (target.os === "darwin") {
      res = await exec.execFile("ps", ["-axo", "pid=,comm=,pcpu=,rss=,etime="], {
        timeoutMs: target.timeoutMs,
      });
    } else {
      res = await exec.execFile("ps", ["-eo", "pid=,comm=,pcpu=,rss=,etime=", "--sort=-pcpu"], {
        timeoutMs: target.timeoutMs,
      });
    }
  } else {
    const remoteCmd =
      target.os === "windows"
        ? `powershell -NoProfile -NonInteractive -InputFormat None -EncodedCommand ${encodePowerShellCommand(WINDOWS_PS_SCRIPT)}`
        : target.os === "darwin"
          ? DARWIN_PS_COMMAND
          : LINUX_PS_COMMAND;
    res = await runSshProbe(exec, target, remoteCmd);
  }

  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.exitCode !== 0) {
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
