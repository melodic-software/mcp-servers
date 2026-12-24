import { constants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { join } from "node:path";

import { statsRecord } from "../../kernel/ports/stats-record.mjs";
import {
  assertNotLink,
  assertOutsideRoots,
  ensurePrivateDir,
  PathRefusal,
} from "../../kernel/session/path-guard.mjs";

const APPEND_FLAGS =
  constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
const OWNER_ONLY = 0o600;
export const STATS_HOME = "sql-server";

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
    const created = await ensurePrivateDir(fs, home);
    if (protectDirectory === undefined || (homeProtected && !created)) return;
    await protectDirectory(home).catch((error) => {
      throw new PathRefusal("protect failed", error);
    });
    homeProtected = true;
  }
  async function protect(file) {
    if (protectFile === undefined || protectedFiles.has(file)) return;
    await fs.appendFile(file, "", { flag: APPEND_FLAGS, mode: OWNER_ONLY });
    await protectFile(file).catch((error) => {
      throw new PathRefusal("protect failed", error);
    });
    protectedFiles.add(file);
  }

  async function assertWritable(file) {
    if (refuseInside.length > 0) await assertOutsideRoots(fs, dir, refuseInside);
    await ownHome();
    await assertNotLink(fs, file);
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
