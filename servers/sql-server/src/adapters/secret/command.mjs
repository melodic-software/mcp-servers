import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

import { compareCodeUnits } from "../../kernel/policy/values.mjs";
import { isRootedWindowsPath } from "../../kernel/session/path-guard.mjs";
import {
  createCommandProcessRunner,
  SECRET_COMMAND_CODES,
  SecretCommandError,
  SOFT_EXIT_CODE,
} from "./command-process.mjs";

export { SECRET_COMMAND_CODES, SecretCommandError, SOFT_EXIT_CODE };

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const BASE_ENV_NAMES = [
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SystemDrive",
  "windir",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "LANG",
];

const required = (value, name, valid) => {
  if (!valid(value)) throw new TypeError(`createCommandSecretProvider needs ${name}`);
  return value;
};

const isBatch = (target) =>
  target.slice(path.win32.parse(target).root.length).includes(":") ||
  /\.(bat|cmd)$/i.test(target.replace(/[. ]+$/, ""));

function argvRefusal(command, platform) {
  if (!Array.isArray(command) || command.length === 0) return "secret-command-invalid";
  if (!command.every((element) => typeof element === "string" && element !== ""))
    return "secret-command-invalid";
  const [target] = command;
  if (platform === "win32") {
    if (!isRootedWindowsPath(target)) return "secret-command-relative";
    if (isBatch(target)) return "secret-command-batch";
    return undefined;
  }
  return path.posix.isAbsolute(target) ? undefined : "secret-command-relative";
}

const foldFor = (platform) =>
  platform === "win32" ? (name) => name.toUpperCase() : (name) => name;

function childEnvironment(env, allowedEnv, platform) {
  const fold = foldFor(platform);
  const allowed = new Set([...BASE_ENV_NAMES, ...allowedEnv].map(fold));
  const childEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && allowed.has(fold(name))) childEnv[name] = value;
  }
  return childEnv;
}

export function allowedEnvTag(env, allowedEnv, platform) {
  const childEnv = childEnvironment(env, allowedEnv, platform);
  const fold = foldFor(platform);
  const names = [...allowedEnv].sort(compareCodeUnits);
  const values = names.map(
    (name) => Object.entries(childEnv).find(([key]) => fold(key) === fold(name))?.[1] ?? null,
  );
  return [names, sha256(JSON.stringify(values))];
}

export function describeCommandRef(ref) {
  const command = Array.isArray(ref?.command) ? ref.command : [];
  return {
    kind: "command",
    argumentCount: Math.max(command.length - 1, 0),
    cacheLastKnownGood: Boolean(ref?.cacheLastKnownGood),
  };
}

const defaultKill = (pid, signal) => process.kill(pid, signal);
const noop = () => {};

function validateProviderOptions({ cwd, timeoutMs, maxStdoutBytes, clock, allowedEnv }) {
  required(
    cwd,
    "cwd, a working directory outside the project, or a function preparing one",
    (value) => (typeof value === "string" && value !== "") || typeof value === "function",
  );
  required(
    timeoutMs,
    "timeoutMs, a positive number",
    (value) => typeof value === "number" && value > 0,
  );
  required(
    maxStdoutBytes,
    "maxStdoutBytes, a positive integer",
    (value) => Number.isSafeInteger(value) && value > 0,
  );
  required(
    clock,
    "clock, with setTimeout and clearTimeout",
    (value) => typeof value?.setTimeout === "function" && typeof value?.clearTimeout === "function",
  );
  required(
    allowedEnv,
    "allowedEnv, a list of names",
    (value) => Array.isArray(value) && value.every((name) => typeof name === "string"),
  );
}

function waitForAttempt(promise, signal, label) {
  if (signal === undefined) return promise;
  return new Promise((resolve, reject) => {
    const abandon = () => reject(new SecretCommandError("secret-command-abandoned", { label }));
    signal.addEventListener("abort", abandon, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abandon);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abandon);
        reject(error);
      },
    );
  });
}

export function createCommandSecretProvider({
  spawn = nodeSpawn,
  execFile = nodeExecFile,
  kill = defaultKill,
  platform = process.platform,
  env = process.env,
  allowedEnv = [],
  cwd,
  timeoutMs,
  maxStdoutBytes,
  clock,
  cache,
  log = noop,
} = {}) {
  validateProviderOptions({ cwd, timeoutMs, maxStdoutBytes, clock, allowedEnv });

  const childEnv = childEnvironment(env, allowedEnv, platform);
  const start = createCommandProcessRunner({
    spawn,
    execFile,
    kill,
    platform,
    env,
    childEnv,
    cwd,
    timeoutMs,
    maxStdoutBytes,
    clock,
  });

  const memo = new Map();
  const inFlight = new Map();
  const pendingWrites = new Set();
  const cacheKeys = new Map();
  const rejected = new Set();
  let closed = false;

  function track(work) {
    const settled = work.catch(() => {}).finally(() => pendingWrites.delete(settled));
    pendingWrites.add(settled);
    return settled;
  }

  function fetch(ref, key, label, cacheKey) {
    const attempt = start(ref.command, label);
    const useCache = Boolean(ref.cacheLastKnownGood) && cache !== undefined;
    if (useCache) cacheKeys.set(key, cacheKey);
    const promise = attempt.promise
      .then(
        (value) => {
          if (useCache) {
            rejected.delete(cacheKey);
            track(Promise.resolve().then(() => cache.write(cacheKey, value)));
          }
          if (!closed) memo.set(key, value);
          return value;
        },
        async (error) => {
          if (!useCache || !error.soft || closed || rejected.has(cacheKey)) throw error;
          const cached = await Promise.resolve()
            .then(() => cache.read(cacheKey))
            .catch(() => ({ hit: false }));
          if (closed || rejected.has(cacheKey)) throw error;
          if (cached?.hit && typeof cached.value === "string") return cached.value;
          throw error;
        },
      )
      .finally(() => inFlight.delete(key));
    promise.catch(() => {});
    const entry = { promise, stop: attempt.stop };
    inFlight.set(key, entry);
    return entry;
  }

  return {
    async resolve(ref, { key, label, signal, cacheKey = key } = {}) {
      if (closed) throw new SecretCommandError("secret-command-closed", { label });
      const refusal = argvRefusal(ref?.command, platform);
      if (refusal !== undefined) throw new SecretCommandError(refusal, { label });
      if (typeof key !== "string" || key === "") throw new TypeError("resolve needs a key");
      if (signal?.aborted) throw new SecretCommandError("secret-command-abandoned", { label });
      if (memo.has(key)) return memo.get(key);
      const entry = inFlight.get(key) ?? fetch(ref, key, label, cacheKey);
      return waitForAttempt(entry.promise, signal, label);
    },

    describe: describeCommandRef,

    invalidate(key) {
      if (!inFlight.has(key)) memo.delete(key);
      const entryKey = cacheKeys.get(key);
      if (entryKey === undefined) return;
      rejected.add(entryKey);
      const earlier = [...pendingWrites];
      track(
        Promise.allSettled(earlier)
          .then(() => cache.remove(entryKey))
          .catch(() =>
            log({
              event: "last-known-good-not-deleted",
              reason: "cache entry not deleted",
              entry: sha256(entryKey),
            }),
          ),
      );
    },

    async close() {
      closed = true;
      for (const entry of inFlight.values()) entry.stop();
      memo.clear();
      await Promise.allSettled([...pendingWrites]);
    },
  };
}
