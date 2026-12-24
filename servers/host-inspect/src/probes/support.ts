import { type ExecResult, encodePowerShellCommand } from "../exec.ts";

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function powerShellArgs(script: string): readonly string[] {
  return [
    "-NoProfile",
    "-NonInteractive",
    "-InputFormat",
    "None",
    "-EncodedCommand",
    encodePowerShellCommand(script),
  ];
}

export function powerShellCommand(script: string): string {
  return ["powershell", ...powerShellArgs(script)].join(" ");
}

export function execFailed(result: ExecResult): boolean {
  return result.timedOut || (result.truncated ?? false) || result.exitCode !== 0;
}
