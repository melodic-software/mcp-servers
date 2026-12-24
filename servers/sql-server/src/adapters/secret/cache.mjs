import { createHash, randomBytes } from "node:crypto";
import nodeFs from "node:fs/promises";
import path from "node:path";

const RECORD_VERSION = 1;
const RENAME_RACE = new Set(["EPERM", "EBUSY"]);

const fileNameOf = (key) => createHash("sha256").update(key, "utf8").digest("hex");

const isRecord = (record) =>
  typeof record === "object" &&
  record !== null &&
  !Array.isArray(record) &&
  record.v === RECORD_VERSION &&
  typeof record.value === "string" &&
  record.value !== "" &&
  Number.isFinite(record.writtenAt);

export function createSecretCache({
  dir,
  platform = process.platform,
  acl,
  fs = nodeFs,
  maxAgeMs,
  now = Date.now,
  uid = process.getuid?.(),
} = {}) {
  if (typeof dir !== "string" || !path.isAbsolute(dir))
    throw new TypeError("createSecretCache needs dir, an absolute directory");
  if (maxAgeMs !== undefined && !(typeof maxAgeMs === "number" && maxAgeMs > 0))
    throw new TypeError("createSecretCache needs maxAgeMs, when set, to be a positive number");
  const windows = platform === "win32";
  if (
    windows &&
    (typeof acl?.protectDirectory !== "function" ||
      typeof acl.protectFile !== "function" ||
      typeof acl.verify !== "function")
  ) {
    throw new TypeError("createSecretCache needs acl on Windows");
  }

  let directoryReady;
  let directoryVerified = false;

  function ensureDirectory() {
    directoryReady ??= (async () => {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (windows) return acl.protectDirectory(dir);
      const stat = await fs.lstat(dir);
      if (!stat.isDirectory() || stat.uid !== uid)
        throw new Error("the cache directory is owned by another user, or is not a directory");
      if ((stat.mode & 0o077) !== 0) await fs.chmod(dir, 0o700);
    })().catch((error) => {
      directoryReady = undefined;
      throw error;
    });
    return directoryReady;
  }

  async function windowsProtectionRefusal(target) {
    const verifier = acl;
    if (!directoryVerified) {
      if (!(await verifier.verify(dir))) return "acl-refused";
      directoryVerified = true;
    }
    return (await verifier.verify(target)) ? undefined : "acl-refused";
  }

  async function posixProtectionRefusal(target) {
    for (const stat of [await fs.stat(dir), await fs.lstat(target)]) {
      if ((stat.mode & 0o077) !== 0) return "mode-refused";
      if (stat.uid !== uid) return "owner-refused";
    }
    return undefined;
  }

  function protectionRefusal(target) {
    return windows ? windowsProtectionRefusal(target) : posixProtectionRefusal(target);
  }

  async function targetFileRefusal(target) {
    try {
      const stat = await fs.lstat(target);
      return stat.isFile() ? undefined : "unreadable";
    } catch (error) {
      return error.code === "ENOENT" ? "absent" : "unreadable";
    }
  }

  function parseCacheRecord(text) {
    let record;
    try {
      record = JSON.parse(text);
    } catch {
      return { hit: false, reason: "torn" };
    }
    if (!isRecord(record)) return { hit: false, reason: "torn" };
    if (maxAgeMs !== undefined && now() - record.writtenAt > maxAgeMs)
      return { hit: false, reason: "expired" };
    return { hit: true, value: record.value };
  }

  return {
    async read(key) {
      const target = path.join(dir, fileNameOf(key));
      const missing = await targetFileRefusal(target);
      if (missing !== undefined) return { hit: false, reason: missing };
      let text;
      try {
        const refusal = await protectionRefusal(target);
        if (refusal !== undefined) return { hit: false, reason: refusal };
        text = await fs.readFile(target, "utf8");
      } catch {
        return { hit: false, reason: "unreadable" };
      }
      return parseCacheRecord(text);
    },

    async remove(key) {
      await fs.rm(path.join(dir, fileNameOf(key)), { force: true });
    },

    async write(key, value) {
      await ensureDirectory();
      const name = fileNameOf(key);
      const target = path.join(dir, name);
      const temp = path.join(dir, `${name}.${randomBytes(8).toString("hex")}.tmp`);
      let renaming = false;
      try {
        await fs.writeFile(temp, JSON.stringify({ v: RECORD_VERSION, value, writtenAt: now() }), {
          flag: "wx",
          mode: 0o600,
        });
        if (windows) await acl.protectFile(temp);
        renaming = true;
        await fs.rename(temp, target);
      } catch (error) {
        await fs.rm(temp, { force: true }).catch(() => {});
        if (renaming && windows && RENAME_RACE.has(error.code)) return;
        throw error;
      }
    },
  };
}
