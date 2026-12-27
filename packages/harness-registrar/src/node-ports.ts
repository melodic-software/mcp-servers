import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { RegistrarError } from "./descriptor.ts";
import type { AdapterPorts, EnvPort, ExecOptions, ExecPort, FsPort } from "./ports.ts";

export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const STDIO_MCP_ADD_TIMEOUT_MS = 60_000;
export const HTTP_MCP_ADD_TIMEOUT_MS = 120_000;

export function createNodeExecPort(defaultTimeoutMs: number = DEFAULT_EXEC_TIMEOUT_MS): ExecPort {
  return {
    exec(command, args, options?: ExecOptions) {
      const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
      return new Promise((resolve, reject) => {
        execFile(
          command,
          [...args],
          { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
          (error, stdout, stderr) => {
            if (error === null) {
              resolve({ exitCode: 0, stdout, stderr });
              return;
            }
            const withCode = error as NodeJS.ErrnoException & {
              code?: string | number;
              killed?: boolean;
              signal?: NodeJS.Signals | null;
            };
            if (withCode.killed && withCode.signal !== null && withCode.signal !== undefined) {
              reject(
                new RegistrarError(
                  "COMMAND_FAILED",
                  `Command "${command}" timed out after ${timeoutMs}ms. The registration may already have been written; check existing registrations before retrying.`,
                ),
              );
              return;
            }
            if (typeof withCode.code === "number") {
              resolve({ exitCode: withCode.code, stdout, stderr });
              return;
            }
            reject(error);
          },
        );
      });
    },
  };
}

export const nodeExecPort: ExecPort = createNodeExecPort();

function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT"
  );
}

export const nodeFsPort: FsPort = {
  async readFile(path) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return undefined;
      }
      throw error;
    }
  },
  async writeFileAtomic(path, content) {
    const parent = dirname(path);
    await mkdir(parent, { recursive: true });
    const tempPath = join(parent, `.tmp-${randomUUID()}`);
    try {
      await writeFile(tempPath, content, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, path);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
  },
  async removePath(path) {
    try {
      await rm(path, { recursive: true, force: false });
      return true;
    } catch (error) {
      if (isNotFound(error)) {
        return false;
      }
      throw error;
    }
  },
};

export const nodeEnvPort: EnvPort = {
  homedir: () => homedir(),
};

export interface CreateNodePortsOptions {
  readonly execTimeoutMs?: number;
}

export function createNodePorts(options: CreateNodePortsOptions = {}): AdapterPorts {
  return {
    exec:
      options.execTimeoutMs === undefined
        ? nodeExecPort
        : createNodeExecPort(options.execTimeoutMs),
    fs: nodeFsPort,
    env: nodeEnvPort,
  };
}
