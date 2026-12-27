import type { TargetConfig } from "../config.ts";
import { type ExecPort, type ExecResult, encodePowerShellCommand, runSshProbe } from "../exec.ts";

const DEFAULT_POWERSHELL_COMMAND = "powershell";
const DEFAULT_WSL_POWERSHELL_COMMAND = "pwsh.exe";
const FALLBACK_WSL_POWERSHELL_COMMAND = "powershell.exe";
const ENOENT_PATTERN = /\bENOENT\b/i;

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function quotePowerShellLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function powerShellArgs(script: string): readonly string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-EncodedCommand",
    encodePowerShellCommand(script),
  ];
}

function powerShellCommand(script: string, command = DEFAULT_POWERSHELL_COMMAND): string {
  return [command, ...powerShellArgs(script)].join(" ");
}

export async function runPowerShellProbe(
  exec: ExecPort,
  target: TargetConfig,
  script: string,
): Promise<ExecResult> {
  if (target.transport === "ssh") {
    return await runSshProbe(exec, target, powerShellCommand(script, target.powershellCommand));
  }
  const args = powerShellArgs(script);
  if (target.transport === "wsl-interop") {
    const primary = target.powershellCommand ?? DEFAULT_WSL_POWERSHELL_COMMAND;
    const res = await exec.execFile(primary, args, { timeoutMs: target.timeoutMs });
    if (
      target.powershellCommand === undefined &&
      res.exitCode === null &&
      !res.timedOut &&
      ENOENT_PATTERN.test(res.stderr)
    ) {
      return await exec.execFile(FALLBACK_WSL_POWERSHELL_COMMAND, args, {
        timeoutMs: target.timeoutMs,
      });
    }
    return res;
  }
  return await exec.execFile(target.powershellCommand ?? DEFAULT_POWERSHELL_COMMAND, args, {
    timeoutMs: target.timeoutMs,
  });
}

export function execFailed(result: ExecResult): boolean {
  return result.timedOut || (result.truncated ?? false) || result.exitCode !== 0;
}
