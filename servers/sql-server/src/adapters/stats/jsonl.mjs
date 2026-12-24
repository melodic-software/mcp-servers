import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { join } from "node:path";

import { statsRecord } from "../../kernel/ports/stats-record.mjs";
import { foldPath, isInside, ownedPrivately } from "../../kernel/session/path-guard.mjs";

const APPEND_FLAGS =
  constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
const OWNER_ONLY = 0o600;
const OWNER_ONLY_DIRECTORY = 0o700;
export const STATS_HOME = "sql-server";

class StatsRefusal extends Error {
  constructor(causeClass, cause) {
    super(causeClass, cause === undefined ? undefined : { cause });
    this.causeClass = causeClass;
  }
}

export function createJsonlStatsSink({
  dir,
  pid,
  now,
  refuseInside = [],
  fs = nodeFs,
  onError = () => {},
  protectDirectory,
  protectFile,
}) {
  let queue = Promise.resolve();
  const home = join(dir, STATS_HOME);
  const protectedFiles = new Set();
  let homeProtected = false;
  async function ownHome() {
    const created = await fs.mkdir(home, { mode: OWNER_ONLY_DIRECTORY }).then(
      () => true,
      (error) => {
        if (error?.code === "EEXIST") return false;
        throw error;
      },
    );
    const stats = await fs.lstat(home);
    if (stats.isSymbolicLink()) throw new StatsRefusal("symbolic link");
    if (!stats.isDirectory() || !ownedPrivately(stats)) throw new StatsRefusal("protect failed");
    if (protectDirectory === undefined || (homeProtected && !created)) return;
    await protectDirectory(home).catch((error) => {
      throw new StatsRefusal("protect failed", error);
    });
    homeProtected = true;
  }
  async function protect(file) {
    if (protectFile === undefined || protectedFiles.has(file)) return;
    await fs.appendFile(file, "", { flag: APPEND_FLAGS, mode: OWNER_ONLY });
    await protectFile(file).catch((error) => {
      throw new StatsRefusal("protect failed", error);
    });
    protectedFiles.add(file);
  }
  const realpath = (path) =>
    fs.realpath(path).catch((error) => {
      throw new StatsRefusal("unresolvable path", error);
    });

  async function assertWritable(file) {
    if (refuseInside.length > 0) {
      const real = foldPath(await realpath(dir));
      for (const root of refuseInside) {
        if (isInside(real, foldPath(await realpath(root))))
          throw new StatsRefusal("inside a refused root");
      }
    }
    await ownHome();
    const stats = await fs.lstat(file).catch((error) => {
      if (error?.code === "ENOENT") return undefined;
      throw error;
    });
    if (stats?.isSymbolicLink()) throw new StatsRefusal("symbolic link");
  }

  const report = (file, error) => {
    const causeClass =
      error?.causeClass ?? (error?.code === "ENOENT" ? "missing directory" : "write failed");
    try {
      onError(new Error(`stats line not written to ${file}: ${causeClass}`, { cause: error }));
    } catch {}
  };

  return {
    record(fields) {
      let file = dir;
      try {
        const time = new Date(now()).toISOString();
        file = join(home, `stats-${time.slice(0, 10)}-${pid}.jsonl`);
        const line = `${JSON.stringify({ time, pid, ...statsRecord(fields) })}\n`;
        queue = queue
          .then(async () => {
            await assertWritable(file);
            await protect(file);
            await fs.appendFile(file, line, { flag: APPEND_FLAGS, mode: OWNER_ONLY });
          })
          .catch((error) => report(file, error));
      } catch (error) {
        report(file, error);
      }
    },
    close: () => queue,
  };
}
