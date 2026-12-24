import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";

import type { TargetConfig, TargetOs } from "../config.ts";
import {
  type ExecPort,
  encodePowerShellCommand,
  formatExecError,
  nodeExecPort,
  runSshProbe,
} from "../exec.ts";

export interface MemoryHealth {
  readonly totalMb: number;
  readonly availableMb: number;
  readonly usedPercent: number;
}

export interface DiskHealth {
  readonly mount: string;
  readonly totalGb: number;
  readonly availableGb: number;
  readonly usedPercent: number;
}

export interface BatteryHealth {
  readonly percent: number;
  readonly status: string;
  readonly onAcPower: boolean;
}

export interface HostHealthResult {
  readonly target: string;
  readonly label?: string | undefined;
  readonly transport: TargetConfig["transport"];
  readonly os: TargetOs;
  readonly online: boolean;
  readonly durationMs: number;
  readonly error?: string | undefined;
  readonly hostname?: string | undefined;
  readonly kernel?: string | undefined;
  readonly uptimeSeconds?: number | undefined;
  readonly cpuCount?: number | undefined;
  readonly loadAvg?: readonly [number, number, number] | undefined;
  readonly cpuLoadPercent?: number | undefined;
  readonly memory?: MemoryHealth | undefined;
  readonly disks?: readonly DiskHealth[] | undefined;
  readonly battery?: BatteryHealth | undefined;
}

export interface ProbeHealthOptions {
  readonly exec?: ExecPort | undefined;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const LINUX_HEALTH_COMMAND = `sh -c ${shellSingleQuote(
  [
    'printf "HOSTNAME=%s\\n" "$(hostname)"',
    'printf "UNAME=%s\\n" "$(uname -srm)"',
    'printf "UPTIME=%s\\n" "$(cat /proc/uptime 2>/dev/null || echo 0)"',
    'printf "LOADAVG=%s\\n" "$(cat /proc/loadavg 2>/dev/null || echo)"',
    'printf "CPUS=%s\\n" "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)"',
    `awk '/^MemTotal:/{print "MEM_TOTAL_KB="$2}/^MemAvailable:/{print "MEM_AVAIL_KB="$2}' /proc/meminfo 2>/dev/null`,
    `df -Pk / 2>/dev/null | awk 'NR==2{print "DISK_ROOT="$2" "$3" "$4" "$5}'`,
    'for b in /sys/class/power_supply/BAT*; do if [ -d "$b" ]; then printf "BATTERY_CAPACITY=%s\\n" "$(cat "$b/capacity" 2>/dev/null)"; printf "BATTERY_STATUS=%s\\n" "$(cat "$b/status" 2>/dev/null)"; break; fi; done',
    'for a in /sys/class/power_supply/AC* /sys/class/power_supply/ADP*; do if [ -f "$a/online" ]; then printf "AC_ONLINE=%s\\n" "$(cat "$a/online" 2>/dev/null)"; break; fi; done',
  ].join("; "),
)}`;

const DARWIN_HEALTH_COMMAND = `sh -c ${shellSingleQuote(
  [
    'printf "HOSTNAME=%s\\n" "$(hostname)"',
    'printf "UNAME=%s\\n" "$(uname -srm)"',
    'printf "CPUS=%s\\n" "$(sysctl -n hw.ncpu 2>/dev/null || echo 0)"',
    `printf "LOADAVG=%s\\n" "$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}')"`,
    `df -Pk / 2>/dev/null | awk 'NR==2{print "DISK_ROOT="$2" "$3" "$4" "$5}'`,
  ].join("; "),
)}`;

const WINDOWS_HEALTH_PS = `
$ProgressPreference = 'SilentlyContinue'
$os = Get-CimInstance Win32_OperatingSystem
$cpus = @(Get-CimInstance Win32_Processor)
$logical = ($cpus | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
$load = ($cpus | Measure-Object -Property LoadPercentage -Average).Average
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | Where-Object { $_.Size -gt 0 } | ForEach-Object {
  $tot = [math]::Round($_.Size / 1GB, 2)
  $avail = [math]::Round($_.FreeSpace / 1GB, 2)
  $pct = [math]::Round((($_.Size - $_.FreeSpace) / $_.Size) * 100, 1)
  [pscustomobject]@{ mount = $_.DeviceID; totalGb = $tot; availableGb = $avail; usedPercent = $pct }
})
$bat = Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
$batObj = $null
if ($null -ne $bat) {
  $st = [int]$bat.BatteryStatus
  $onAc = ($st -eq 2 -or $st -eq 6 -or $st -eq 7 -or $st -eq 8 -or $st -eq 9)
  $label = if ($st -eq 1) { "Discharging" } elseif ($st -eq 2) { "AC" } elseif ($st -ge 6 -and $st -le 9) { "Charging" } else { "Unknown" }
  $batObj = [pscustomobject]@{ percent = [int]$bat.EstimatedChargeRemaining; status = $label; onAcPower = $onAc }
}
$uptime = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalSeconds)
[pscustomobject]@{
  hostname = $os.CSName
  osCaption = $os.Caption
  osVersion = $os.Version
  uptimeSeconds = $uptime
  cpuCount = [int]$logical
  cpuLoadPercent = if ($null -ne $load) { [math]::Round($load, 1) } else { $null }
  memTotalMb = [math]::Round($os.TotalVisibleMemorySize / 1024, 1)
  memAvailableMb = [math]::Round($os.FreePhysicalMemory / 1024, 1)
  disks = $disks
  battery = $batObj
} | ConvertTo-Json -Depth 4 -Compress
`.trim();

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function parseKeyValues(stdout: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return map;
}

function parseDiskLine(raw: string | undefined): DiskHealth | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parts = raw.trim().split(/\s+/);
  if (parts.length < 4) return undefined;
  const totalKb = Number(parts[0]);
  const availKb = Number(parts[2]);
  const pct = Number((parts[3] ?? "").replace("%", ""));
  if (!Number.isFinite(totalKb) || totalKb <= 0 || !Number.isFinite(availKb)) {
    return undefined;
  }
  return {
    mount: "/",
    totalGb: round1(totalKb / (1024 * 1024)),
    availableGb: round1(availKb / (1024 * 1024)),
    usedPercent: Number.isFinite(pct) ? pct : round1(((totalKb - availKb) / totalKb) * 100),
  };
}

function parsePosixHealth(
  target: TargetConfig,
  stdout: string,
  durationMs: number,
): HostHealthResult {
  const kv = parseKeyValues(stdout);
  const uptimeFirst = Number((kv.get("UPTIME") ?? "").split(/\s+/)[0]);
  const loadParts = (kv.get("LOADAVG") ?? "").trim().split(/\s+/).slice(0, 3).map(Number);
  const loadAvg: readonly [number, number, number] | undefined =
    loadParts.length === 3 && loadParts.every(Number.isFinite)
      ? [loadParts[0] ?? 0, loadParts[1] ?? 0, loadParts[2] ?? 0]
      : undefined;

  const totalKb = Number(kv.get("MEM_TOTAL_KB"));
  const availKb = Number(kv.get("MEM_AVAIL_KB"));
  let memory: MemoryHealth | undefined;
  if (Number.isFinite(totalKb) && totalKb > 0 && Number.isFinite(availKb)) {
    const totalMb = Math.round(totalKb / 1024);
    const availableMb = Math.round(availKb / 1024);
    memory = {
      totalMb,
      availableMb,
      usedPercent: round1(((totalKb - availKb) / totalKb) * 100),
    };
  }

  const rootDisk = parseDiskLine(kv.get("DISK_ROOT"));
  const batCapRaw = kv.get("BATTERY_CAPACITY");
  const batCap = batCapRaw !== undefined && batCapRaw !== "" ? Number(batCapRaw) : Number.NaN;
  let battery: BatteryHealth | undefined;
  if (Number.isFinite(batCap)) {
    const status = kv.get("BATTERY_STATUS") || "Unknown";
    const acRaw = kv.get("AC_ONLINE");
    const onAcPower =
      acRaw === "1" || status.toLowerCase() === "charging" || status.toLowerCase() === "full";
    battery = { percent: batCap, status, onAcPower };
  }

  const cpuCount = Number(kv.get("CPUS"));
  return {
    target: target.name,
    ...(target.label === undefined ? {} : { label: target.label }),
    transport: target.transport,
    os: target.os,
    online: true,
    durationMs,
    hostname: kv.get("HOSTNAME") || undefined,
    kernel: kv.get("UNAME") || undefined,
    uptimeSeconds:
      Number.isFinite(uptimeFirst) && uptimeFirst > 0 ? Math.round(uptimeFirst) : undefined,
    cpuCount: Number.isFinite(cpuCount) && cpuCount > 0 ? cpuCount : undefined,
    ...(loadAvg === undefined ? {} : { loadAvg }),
    ...(memory === undefined ? {} : { memory }),
    ...(rootDisk === undefined ? {} : { disks: [rootDisk] }),
    ...(battery === undefined ? {} : { battery }),
  };
}

interface RawWindowsHealth {
  hostname?: string;
  osCaption?: string;
  osVersion?: string;
  uptimeSeconds?: number;
  cpuCount?: number;
  cpuLoadPercent?: number | null;
  memTotalMb?: number;
  memAvailableMb?: number;
  disks?: DiskHealth[] | DiskHealth;
  battery?: BatteryHealth | null;
}

function parseWindowsHealth(
  target: TargetConfig,
  stdout: string,
  durationMs: number,
): HostHealthResult {
  const trimmed = stdout.trim();
  const parsed = JSON.parse(trimmed) as RawWindowsHealth;
  const disks =
    parsed.disks === undefined
      ? undefined
      : Array.isArray(parsed.disks)
        ? parsed.disks
        : [parsed.disks];
  const memory: MemoryHealth | undefined =
    typeof parsed.memTotalMb === "number" &&
    parsed.memTotalMb > 0 &&
    typeof parsed.memAvailableMb === "number"
      ? {
          totalMb: Math.round(parsed.memTotalMb),
          availableMb: Math.round(parsed.memAvailableMb),
          usedPercent: round1(
            ((parsed.memTotalMb - parsed.memAvailableMb) / parsed.memTotalMb) * 100,
          ),
        }
      : undefined;

  return {
    target: target.name,
    ...(target.label === undefined ? {} : { label: target.label }),
    transport: target.transport,
    os: target.os,
    online: true,
    durationMs,
    hostname: parsed.hostname,
    kernel: [parsed.osCaption, parsed.osVersion].filter(Boolean).join(" ") || undefined,
    uptimeSeconds: parsed.uptimeSeconds,
    cpuCount: parsed.cpuCount,
    ...(typeof parsed.cpuLoadPercent === "number" ? { cpuLoadPercent: parsed.cpuLoadPercent } : {}),
    ...(memory === undefined ? {} : { memory }),
    ...(disks === undefined ? {} : { disks }),
    ...(parsed.battery === null || parsed.battery === undefined ? {} : { battery: parsed.battery }),
  };
}

async function readLocalLinuxBattery(): Promise<BatteryHealth | undefined> {
  try {
    const entries = await readdir("/sys/class/power_supply");
    const batName = entries.find((e) => e.startsWith("BAT"));
    if (batName === undefined) return undefined;
    const capText = await readFile(join("/sys/class/power_supply", batName, "capacity"), "utf8");
    const percent = Number(capText.trim());
    if (!Number.isFinite(percent)) return undefined;
    let status = "Unknown";
    try {
      status = (await readFile(join("/sys/class/power_supply", batName, "status"), "utf8")).trim();
    } catch {
      status = "Unknown";
    }
    const acName = entries.find((e) => e.startsWith("AC") || e.startsWith("ADP"));
    let onAcPower = status.toLowerCase() === "charging" || status.toLowerCase() === "full";
    if (acName !== undefined) {
      try {
        const acVal = (
          await readFile(join("/sys/class/power_supply", acName, "online"), "utf8")
        ).trim();
        onAcPower = acVal === "1";
      } catch {
        onAcPower = status.toLowerCase() === "charging" || status.toLowerCase() === "full";
      }
    }
    return { percent, status, onAcPower };
  } catch {
    return undefined;
  }
}

async function probeLocalHealth(
  target: TargetConfig,
  exec: ExecPort,
  startedAt: number,
): Promise<HostHealthResult> {
  if (target.os === "windows" && process.platform === "win32") {
    const encoded = encodePowerShellCommand(WINDOWS_HEALTH_PS);
    const res = await exec.execFile(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-EncodedCommand", encoded],
      { timeoutMs: target.timeoutMs },
    );
    const durationMs = Date.now() - startedAt;
    if (res.timedOut || res.exitCode !== 0) {
      return {
        target: target.name,
        ...(target.label === undefined ? {} : { label: target.label }),
        transport: target.transport,
        os: target.os,
        online: false,
        durationMs,
        error: formatExecError(res),
      };
    }
    return parseWindowsHealth(target, res.stdout, durationMs);
  }

  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  let availableMb = Math.round(os.freemem() / (1024 * 1024));
  if (process.platform === "linux") {
    try {
      const meminfo = await readFile("/proc/meminfo", "utf8");
      const match = /^MemAvailable:\s+(\d+)/m.exec(meminfo);
      if (match?.[1] !== undefined) {
        availableMb = Math.round(Number(match[1]) / 1024);
      }
    } catch {
      availableMb = Math.round(os.freemem() / (1024 * 1024));
    }
  }

  const df = await exec.execFile("df", ["-Pk", "/"], {
    timeoutMs: Math.min(3000, target.timeoutMs),
  });
  const dfLine =
    df.exitCode === 0
      ? df.stdout.split(/\r?\n/)[1]?.trim().split(/\s+/).slice(1, 5).join(" ")
      : undefined;
  const rootDisk = parseDiskLine(dfLine);
  const battery = process.platform === "linux" ? await readLocalLinuxBattery() : undefined;
  const load = os.loadavg();
  const durationMs = Date.now() - startedAt;

  return {
    target: target.name,
    ...(target.label === undefined ? {} : { label: target.label }),
    transport: target.transport,
    os: target.os,
    online: true,
    durationMs,
    hostname: os.hostname(),
    kernel: `${os.type()} ${os.release()} ${os.arch()}`,
    uptimeSeconds: Math.round(os.uptime()),
    cpuCount: os.cpus().length,
    loadAvg: [round1(load[0] ?? 0), round1(load[1] ?? 0), round1(load[2] ?? 0)],
    memory: {
      totalMb,
      availableMb,
      usedPercent: totalMb > 0 ? round1(((totalMb - availableMb) / totalMb) * 100) : 0,
    },
    ...(rootDisk === undefined ? {} : { disks: [rootDisk] }),
    ...(battery === undefined ? {} : { battery }),
  };
}

export async function probeHostHealth(
  target: TargetConfig,
  options: ProbeHealthOptions = {},
): Promise<HostHealthResult> {
  const exec = options.exec ?? nodeExecPort;
  const startedAt = Date.now();

  if (target.transport === "local") {
    return await probeLocalHealth(target, exec, startedAt);
  }

  const remoteCmd =
    target.os === "windows"
      ? `powershell -NoProfile -NonInteractive -InputFormat None -EncodedCommand ${encodePowerShellCommand(WINDOWS_HEALTH_PS)}`
      : target.os === "darwin"
        ? DARWIN_HEALTH_COMMAND
        : LINUX_HEALTH_COMMAND;

  const res = await runSshProbe(exec, target, remoteCmd);
  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.exitCode !== 0) {
    return {
      target: target.name,
      ...(target.label === undefined ? {} : { label: target.label }),
      transport: target.transport,
      os: target.os,
      online: false,
      durationMs,
      error: formatExecError(res),
    };
  }

  try {
    return target.os === "windows"
      ? parseWindowsHealth(target, res.stdout, durationMs)
      : parsePosixHealth(target, res.stdout, durationMs);
  } catch (error) {
    return {
      target: target.name,
      ...(target.label === undefined ? {} : { label: target.label }),
      transport: target.transport,
      os: target.os,
      online: false,
      durationMs,
      error: `Failed to parse health output: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
