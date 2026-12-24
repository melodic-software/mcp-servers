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

interface MemoryHealth {
  readonly totalMb: number;
  readonly availableMb: number;
  readonly usedPercent: number;
}

interface DiskHealth {
  readonly mount: string;
  readonly totalGb: number;
  readonly availableGb: number;
  readonly usedPercent: number;
}

interface BatteryHealth {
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

const DARWIN_HEALTH_SCRIPT = [
  'printf "HOSTNAME=%s\\n" "$(hostname)"',
  'printf "UNAME=%s\\n" "$(uname -srm)"',
  'printf "CPUS=%s\\n" "$(sysctl -n hw.ncpu 2>/dev/null || echo 0)"',
  `printf "LOADAVG=%s\\n" "$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}')"`,
  `boot=$(sysctl -n kern.boottime 2>/dev/null | awk -F'sec = ' 'NF>1{split($2,a,","); print a[1]}'); now=$(date +%s); [ -n "$boot" ] && printf "UPTIME=%s\\n" $((now - boot))`,
  `total_b=$(sysctl -n hw.memsize 2>/dev/null || echo 0); [ "$total_b" -gt 0 ] 2>/dev/null && printf "MEM_TOTAL_KB=%s\\n" $((total_b / 1024))`,
  `vm_stat 2>/dev/null | awk 'NR==1 && /page size of/{gsub(/[^0-9]/,""); ps=$0} /Pages (free|inactive|speculative):/{gsub(/\\./,"",$NF); avail+=$NF} END{if(ps>0 && avail>0) print "MEM_AVAIL_KB="int((avail*ps)/1024)}'`,
  `df -Pk / 2>/dev/null | awk 'NR==2{print "DISK_ROOT="$2" "$3" "$4" "$5}'`,
  `pmset -g batt 2>/dev/null | awk 'NR==1{ac=(/AC Power/?1:0)} /[0-9]+%/{match($0,/[0-9]+%/); pct=substr($0,RSTART,RLENGTH-1); st=(/discharging/?"Discharging":(/charging/?"Charging":"AC")); print "BATTERY_CAPACITY="pct; print "BATTERY_STATUS="st; print "AC_ONLINE="ac; exit}'`,
].join("; ");

const DARWIN_HEALTH_COMMAND = `sh -c ${shellSingleQuote(DARWIN_HEALTH_SCRIPT)}`;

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

function offlineHealth(target: TargetConfig, durationMs: number, error: string): HostHealthResult {
  return {
    target: target.name,
    ...(target.label === undefined ? {} : { label: target.label }),
    transport: target.transport,
    os: target.os,
    online: false,
    durationMs,
    error,
  };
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

function parsePosixMemory(kv: Map<string, string>): MemoryHealth | undefined {
  const totalKb = Number(kv.get("MEM_TOTAL_KB"));
  const availKb = Number(kv.get("MEM_AVAIL_KB"));
  if (!Number.isFinite(totalKb) || totalKb <= 0 || !Number.isFinite(availKb)) {
    return undefined;
  }
  return {
    totalMb: Math.round(totalKb / 1024),
    availableMb: Math.round(availKb / 1024),
    usedPercent: round1(((totalKb - availKb) / totalKb) * 100),
  };
}

function parsePosixBattery(kv: Map<string, string>): BatteryHealth | undefined {
  const batCapRaw = kv.get("BATTERY_CAPACITY");
  const batCap = batCapRaw !== undefined && batCapRaw !== "" ? Number(batCapRaw) : Number.NaN;
  if (!Number.isFinite(batCap)) return undefined;
  const status = kv.get("BATTERY_STATUS") || "Unknown";
  const acRaw = kv.get("AC_ONLINE");
  const lowered = status.toLowerCase();
  const onAcPower = acRaw === "1" || lowered === "charging" || lowered === "full";
  return { percent: batCap, status, onAcPower };
}

function parseLoadAvg(raw: string | undefined): readonly [number, number, number] | undefined {
  const parts = (raw ?? "").trim().split(/\s+/).slice(0, 3).map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return undefined;
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function parsePosixHealth(
  target: TargetConfig,
  stdout: string,
  durationMs: number,
): HostHealthResult {
  const kv = parseKeyValues(stdout);
  const uptimeFirst = Number((kv.get("UPTIME") ?? "").split(/\s+/)[0]);
  const loadAvg = parseLoadAvg(kv.get("LOADAVG"));
  const memory = parsePosixMemory(kv);
  const rootDisk = parseDiskLine(kv.get("DISK_ROOT"));
  const battery = parsePosixBattery(kv);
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

function parseWindowsMemory(parsed: RawWindowsHealth): MemoryHealth | undefined {
  if (
    typeof parsed.memTotalMb !== "number" ||
    parsed.memTotalMb <= 0 ||
    typeof parsed.memAvailableMb !== "number"
  ) {
    return undefined;
  }
  return {
    totalMb: Math.round(parsed.memTotalMb),
    availableMb: Math.round(parsed.memAvailableMb),
    usedPercent: round1(((parsed.memTotalMb - parsed.memAvailableMb) / parsed.memTotalMb) * 100),
  };
}

function normalizeWindowsDisks(raw: RawWindowsHealth["disks"]): readonly DiskHealth[] | undefined {
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw : [raw];
}

function parseWindowsHealth(
  target: TargetConfig,
  stdout: string,
  durationMs: number,
): HostHealthResult {
  const parsed = JSON.parse(stdout.trim()) as RawWindowsHealth;
  const disks = normalizeWindowsDisks(parsed.disks);
  const memory = parseWindowsMemory(parsed);
  const kernel = [parsed.osCaption, parsed.osVersion].filter(Boolean).join(" ") || undefined;

  return {
    target: target.name,
    ...(target.label === undefined ? {} : { label: target.label }),
    transport: target.transport,
    os: target.os,
    online: true,
    durationMs,
    hostname: parsed.hostname,
    kernel,
    uptimeSeconds: parsed.uptimeSeconds,
    cpuCount: parsed.cpuCount,
    ...(typeof parsed.cpuLoadPercent === "number" ? { cpuLoadPercent: parsed.cpuLoadPercent } : {}),
    ...(memory === undefined ? {} : { memory }),
    ...(disks === undefined ? {} : { disks }),
    ...(parsed.battery == null ? {} : { battery: parsed.battery }),
  };
}

async function readTrimmedOptional(filePath: string): Promise<string | undefined> {
  try {
    return (await readFile(filePath, "utf8")).trim();
  } catch {
    return undefined;
  }
}

async function readLocalLinuxBattery(): Promise<BatteryHealth | undefined> {
  let entries: string[];
  try {
    entries = await readdir("/sys/class/power_supply");
  } catch {
    return undefined;
  }

  const batName = entries.find((e) => e.startsWith("BAT"));
  if (batName === undefined) return undefined;
  const capText = await readTrimmedOptional(join("/sys/class/power_supply", batName, "capacity"));
  const percent = capText === undefined ? Number.NaN : Number(capText);
  if (!Number.isFinite(percent)) return undefined;

  const status =
    (await readTrimmedOptional(join("/sys/class/power_supply", batName, "status"))) ?? "Unknown";
  const acName = entries.find((e) => e.startsWith("AC") || e.startsWith("ADP"));
  const acVal =
    acName === undefined
      ? undefined
      : await readTrimmedOptional(join("/sys/class/power_supply", acName, "online"));
  const lowered = status.toLowerCase();
  const onAcPower =
    acVal === undefined ? lowered === "charging" || lowered === "full" : acVal === "1";
  return { percent, status, onAcPower };
}

async function readLocalAvailableMb(): Promise<number> {
  const fallback = Math.round(os.freemem() / (1024 * 1024));
  if (process.platform !== "linux") return fallback;
  const meminfo = await readTrimmedOptional("/proc/meminfo");
  const match = meminfo === undefined ? null : /^MemAvailable:\s+(\d+)/m.exec(meminfo);
  return match?.[1] === undefined ? fallback : Math.round(Number(match[1]) / 1024);
}

async function probeLocalWindowsHealth(
  target: TargetConfig,
  exec: ExecPort,
  startedAt: number,
): Promise<HostHealthResult> {
  const encoded = encodePowerShellCommand(WINDOWS_HEALTH_PS);
  const res = await exec.execFile(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-EncodedCommand", encoded],
    { timeoutMs: target.timeoutMs },
  );
  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.truncated || res.exitCode !== 0) {
    return offlineHealth(target, durationMs, formatExecError(res));
  }
  return parseWindowsHealth(target, res.stdout, durationMs);
}

async function probeLocalDarwinHealth(
  target: TargetConfig,
  exec: ExecPort,
  startedAt: number,
): Promise<HostHealthResult> {
  const res = await exec.execFile("sh", ["-c", DARWIN_HEALTH_SCRIPT], {
    timeoutMs: target.timeoutMs,
  });
  const durationMs = Date.now() - startedAt;
  if (res.timedOut || res.truncated || res.exitCode !== 0) {
    return offlineHealth(target, durationMs, formatExecError(res));
  }
  return parsePosixHealth(target, res.stdout, durationMs);
}

async function probeLocalHealth(
  target: TargetConfig,
  exec: ExecPort,
  startedAt: number,
): Promise<HostHealthResult> {
  if (target.os === "windows" && process.platform === "win32") {
    return await probeLocalWindowsHealth(target, exec, startedAt);
  }
  if (target.os === "darwin" && process.platform === "darwin") {
    return await probeLocalDarwinHealth(target, exec, startedAt);
  }

  const totalMb = Math.round(os.totalmem() / (1024 * 1024));
  const availableMb = await readLocalAvailableMb();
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

  try {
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
    if (res.timedOut || res.truncated || res.exitCode !== 0) {
      return offlineHealth(target, durationMs, formatExecError(res));
    }

    return target.os === "windows"
      ? parseWindowsHealth(target, res.stdout, durationMs)
      : parsePosixHealth(target, res.stdout, durationMs);
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    return offlineHealth(
      target,
      durationMs,
      `Failed to parse health output: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
