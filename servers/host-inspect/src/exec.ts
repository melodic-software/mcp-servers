import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";

import { DEFAULT_WSL_COMMAND, type TargetConfig } from "./config.ts";

interface ExecOptions {
  readonly timeoutMs: number;
  readonly maxBufferBytes?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly truncated?: boolean | undefined;
  readonly elapsedMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ExecPort {
  execFile(file: string, args: readonly string[], options: ExecOptions): Promise<ExecResult>;
}

const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

function resolveSafeCwd(): string {
  try {
    const home = os.homedir();
    if (home !== "" && statSync(home).isDirectory()) {
      return home;
    }
  } catch {
    return os.tmpdir();
  }
  return os.tmpdir();
}

export const nodeExecPort: ExecPort = {
  execFile(file, args, options): Promise<ExecResult> {
    const maxBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    return new Promise((resolve) => {
      const child = spawn(file, args, {
        shell: false,
        windowsHide: true,
        cwd: resolveSafeCwd(),
        env: {
          ...process.env,
          NoDefaultCurrentDirectoryInExePath: "1",
          ...(options.env ?? {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      const startedAt = Date.now();
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutSize = 0;
      let stderrSize = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

      const finish = (exitCode: number | null, extraError?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer !== undefined) clearTimeout(killTimer);
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: extraError ? `${stderrText}\n${extraError}`.trim() : stderrText,
          exitCode,
          timedOut,
          elapsedMs: Math.max(0, Date.now() - startedAt),
          timeoutMs: options.timeoutMs,
          ...(truncated ? { truncated: true } : {}),
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(null);
        }, 500);
        killTimer.unref();
      }, options.timeoutMs);
      timer.unref();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (truncated) return;
        if (stdoutSize + chunk.length > maxBytes) {
          truncated = true;
          return;
        }
        stdoutChunks.push(chunk);
        stdoutSize += chunk.length;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrSize + chunk.length <= maxBytes) {
          stderrChunks.push(chunk);
          stderrSize += chunk.length;
        }
      });

      child.on("error", (error) => {
        finish(null, error.message);
      });

      child.on("close", (code) => {
        finish(code);
      });
    });
  },
};

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function buildSshArgs(target: TargetConfig, remoteCommand: string): readonly string[] {
  if (target.sshHost === undefined) {
    throw new Error(`Target "${target.name}" is missing sshHost.`);
  }
  const connectTimeoutSec = Math.max(2, Math.min(15, Math.ceil(target.timeoutMs / 1000)));
  return [
    "-n",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    "ConnectionAttempts=1",
    "--",
    target.sshHost,
    remoteCommand,
  ];
}

function withTiming(result: ExecResult, startedAt: number, timeoutMs: number): ExecResult {
  const elapsedMs = result.elapsedMs ?? Math.max(0, Date.now() - startedAt);
  const resolvedTimeoutMs = result.timeoutMs ?? timeoutMs;
  if (result.elapsedMs === elapsedMs && result.timeoutMs === resolvedTimeoutMs) {
    return result;
  }
  return {
    ...result,
    elapsedMs,
    timeoutMs: resolvedTimeoutMs,
  };
}

export async function runSshProbe(
  exec: ExecPort,
  target: TargetConfig,
  remoteCommand: string,
): Promise<ExecResult> {
  if (target.transport === "wsl-exec") {
    return await runWslExecProbe(exec, target, remoteCommand);
  }
  const startedAt = Date.now();
  const args = buildSshArgs(target, remoteCommand);
  const result = await exec.execFile(target.sshCommand, args, { timeoutMs: target.timeoutMs });
  return withTiming(result, startedAt, target.timeoutMs);
}

async function runWslExecProbe(
  exec: ExecPort,
  target: TargetConfig,
  remoteCommand: string,
): Promise<ExecResult> {
  if (target.wslDistro === undefined) {
    throw new Error(`Target "${target.name}" is missing wslDistro.`);
  }
  const startedAt = Date.now();
  const wslCommand = target.wslCommand ?? DEFAULT_WSL_COMMAND;
  const raw = await exec.execFile(
    wslCommand,
    ["-d", target.wslDistro, "--exec", "sh", "-lc", remoteCommand],
    { timeoutMs: target.timeoutMs, env: { WSL_UTF8: "1" } },
  );
  const result = withTiming(raw, startedAt, target.timeoutMs);
  if (result.exitCode !== 0 && !result.timedOut && result.stderr.trim() === "") {
    const stdoutDetail = firstNonEmptyLine(result.stdout);
    if (stdoutDetail !== undefined) {
      return { ...result, stderr: stdoutDetail };
    }
  }
  return result;
}

export async function runRemotePosixProbe(
  exec: ExecPort,
  target: TargetConfig,
  remoteCommand: string,
): Promise<ExecResult> {
  return await runSshProbe(exec, target, remoteCommand);
}

function firstNonEmptyLine(text: string): string | undefined {
  return text
    .trim()
    .split(/\r?\n/)
    .find((line) => line.trim() !== "");
}

export interface FormatExecErrorOptions {
  readonly includeStdoutFallback?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export function formatExecError(result: ExecResult, options: FormatExecErrorOptions = {}): string {
  if (result.timedOut) {
    const timeoutMs = result.timeoutMs ?? options.timeoutMs;
    const details: string[] = [];
    if (result.elapsedMs !== undefined) {
      details.push(`elapsedMs=${result.elapsedMs}`);
    }
    if (timeoutMs !== undefined) {
      details.push(`timeoutMs=${timeoutMs}`);
    }
    return details.length > 0
      ? `Probe timed out before target responded (${details.join(", ")}).`
      : "Probe timed out before target responded.";
  }
  if (result.truncated) {
    return "Probe output exceeded maximum buffer limit and was truncated.";
  }
  const stderrDetail = firstNonEmptyLine(result.stderr);
  if (stderrDetail !== undefined) {
    return stderrDetail;
  }
  if (options.includeStdoutFallback) {
    const stdoutDetail = firstNonEmptyLine(result.stdout);
    if (stdoutDetail !== undefined) {
      return stdoutDetail;
    }
  }
  return `Probe exited with code ${result.exitCode ?? "unknown"}.`;
}
