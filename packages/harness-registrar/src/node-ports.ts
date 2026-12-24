import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { AdapterPorts, EnvPort, ExecPort, FsPort } from "./ports.ts";

export const nodeExecPort: ExecPort = {
  exec(command, args) {
    return new Promise((resolve, reject) => {
      execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr });
          return;
        }
        const withCode = error as NodeJS.ErrnoException & { code?: string | number };
        if (typeof withCode.code === "number") {
          resolve({ exitCode: withCode.code, stdout, stderr });
          return;
        }
        reject(error);
      });
    });
  },
};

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

export function createNodePorts(): AdapterPorts {
  return {
    exec: nodeExecPort,
    fs: nodeFsPort,
    env: nodeEnvPort,
  };
}
