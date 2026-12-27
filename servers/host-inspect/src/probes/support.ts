import { deflateRawSync } from "node:zlib";

import type { TargetConfig } from "../config.ts";
import { type ExecPort, type ExecResult, encodePowerShellCommand, runSshProbe } from "../exec.ts";

const DEFAULT_POWERSHELL_COMMAND = "powershell";
const DEFAULT_WSL_POWERSHELL_COMMAND = "pwsh.exe";
const FALLBACK_WSL_POWERSHELL_COMMAND = "powershell.exe";
const ENOENT_PATTERN = /\bENOENT\b/i;
const PS_SINGLE_QUOTES = /['\u2018\u2019\u201A\u201B]/g;
const MAX_UNCOMPRESSED_SSH_CMD_LEN = 6500;

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function quotePowerShellLiteral(value: string): string {
  return `'${value.replace(PS_SINGLE_QUOTES, "$&$&")}'`;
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

function compressPowerShellCommand(script: string, command: string): string {
  const compact = script
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
  const deflated = deflateRawSync(Buffer.from(compact, "utf8"), { level: 9 }).toString("base64");
  const expr = `[scriptblock]::Create([IO.StreamReader]::new([IO.Compression.DeflateStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${deflated}')),[IO.Compression.CompressionMode]::Decompress),[Text.Encoding]::UTF8).ReadToEnd()).Invoke()`;
  return `${command} -NoProfile -NonInteractive -InputFormat None -Command "${expr}"`;
}

function powerShellCommand(script: string, command = DEFAULT_POWERSHELL_COMMAND): string {
  const direct = [command, ...powerShellArgs(script)].join(" ");
  if (direct.length <= MAX_UNCOMPRESSED_SSH_CMD_LEN) {
    return direct;
  }
  return compressPowerShellCommand(script, command);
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
