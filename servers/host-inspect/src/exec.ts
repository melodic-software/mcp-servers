import { spawn } from "node:child_process";

import type { TargetConfig } from "./config.ts";

export interface ExecOptions {
  readonly timeoutMs: number;
  readonly maxBufferBytes?: number | undefined;
}

export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
}

export interface ExecPort {
  execFile(file: string, args: readonly string[], options: ExecOptions): Promise<ExecResult>;
}

const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

export const nodeExecPort: ExecPort = {
  execFile(file, args, options): Promise<ExecResult> {
    const maxBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    return new Promise((resolve) => {
      const child = spawn(file, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutSize = 0;
      let stderrSize = 0;
      let timedOut = false;
      let settled = false;

      const finish = (exitCode: number | null, extraError?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: extraError ? `${stderrText}\n${extraError}`.trim() : stderrText,
          exitCode,
          timedOut,
        });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 500).unref();
      }, options.timeoutMs);
      timer.unref();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutSize + chunk.length <= maxBytes) {
          stdoutChunks.push(chunk);
          stdoutSize += chunk.length;
        }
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

export function buildSshArgs(target: TargetConfig, remoteCommand: string): readonly string[] {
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
    `ConnectTimeout=${connectTimeoutSec}`,
    "-o",
    "ConnectionAttempts=1",
    "--",
    target.sshHost,
    remoteCommand,
  ];
}

export async function runSshProbe(
  exec: ExecPort,
  target: TargetConfig,
  remoteCommand: string,
): Promise<ExecResult> {
  const args = buildSshArgs(target, remoteCommand);
  return await exec.execFile(target.sshCommand, args, { timeoutMs: target.timeoutMs });
}

export function formatExecError(result: ExecResult): string {
  if (result.timedOut) {
    return "Probe timed out before target responded.";
  }
  const detail = result.stderr
    .trim()
    .split(/\r?\n/)
    .find((line) => line.trim() !== "");
  if (detail !== undefined) {
    return detail;
  }
  return `Probe exited with code ${result.exitCode ?? "unknown"}.`;
}
