import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

export const SOFT_EXIT_CODE = 75;

const SOFT = new Set(["secret-command-timeout", "secret-command-soft-exit"]);

export const SECRET_COMMAND_CODES = Object.freeze([
  "secret-command-invalid",
  "secret-command-relative",
  "secret-command-batch",
  "secret-command-spawn-failed",
  "secret-command-timeout",
  "secret-command-timeout-unclean",
  "secret-command-soft-exit",
  "secret-command-exit",
  "secret-command-signal",
  "secret-command-output-too-large",
  "secret-command-output-empty",
  "secret-command-output-lines",
  "secret-command-abandoned",
  "secret-command-closed",
]);

const HINTS = {
  "secret-command-batch":
    "point the command at an executable, or at a script run by an absolute node or pwsh path",
  "secret-command-relative": "make the first command element an absolute path",
};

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

export class SecretCommandError extends Error {
  constructor(code, { label, exitCode = null, signal = null, timedOut = false } = {}) {
    const reference = typeof label === "string" && label !== "" ? label : "an unnamed reference";
    const facts = `exit code ${exitCode ?? "none"}, signal ${signal ?? "none"}, timed out ${timedOut ? "yes" : "no"}`;
    const hint = HINTS[code] === undefined ? "" : `; ${HINTS[code]}`;
    super(`the secret command for ${reference} failed: ${code} (${facts})${hint}`);
    this.name = "SecretCommandError";
    this.code = code;
    this.soft = SOFT.has(code);
    this.exitCode = exitCode;
    this.signal = signal;
    this.timedOut = timedOut;
    this.label = reference;
  }
}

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
    const driveRelative = /^[\\/](?![\\/])/.test(target);
    if (!path.win32.isAbsolute(target) || driveRelative) return "secret-command-relative";
    if (isBatch(target)) return "secret-command-batch";
    return undefined;
  }
  return path.posix.isAbsolute(target) ? undefined : "secret-command-relative";
}

function childEnvironment(env, allowedEnv, platform) {
  const fold = platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
  const allowed = new Set([...BASE_ENV_NAMES, ...allowedEnv].map(fold));
  const childEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (typeof value === "string" && allowed.has(fold(name))) childEnv[name] = value;
  }
  return childEnv;
}

export function allowedEnvTag(env, allowedEnv, platform) {
  const childEnv = childEnvironment(env, allowedEnv, platform);
  const fold = platform === "win32" ? (name) => name.toUpperCase() : (name) => name;
  const names = [...allowedEnv].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const values = names.map(
    (name) => Object.entries(childEnv).find(([key]) => fold(key) === fold(name))?.[1] ?? null,
  );
  return [names, sha256(JSON.stringify(values))];
}

function taskkillPath(env) {
  const name = Object.keys(env).find((key) => key.toUpperCase() === "SYSTEMROOT");
  const root = name === undefined ? undefined : env[name];
  if (typeof root !== "string" || !path.win32.isAbsolute(root) || /^[\\/](?![\\/])/.test(root))
    return undefined;
  return path.win32.join(root, "System32", "taskkill.exe");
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

function parseHelperOutput(chunks, exitCode, signal) {
  if (signal) return { ok: false, code: "secret-command-signal", details: { signal } };
  if (exitCode === SOFT_EXIT_CODE)
    return { ok: false, code: "secret-command-soft-exit", details: { exitCode } };
  if (exitCode !== 0) return { ok: false, code: "secret-command-exit", details: { exitCode } };
  const text = Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
  if (text === "") return { ok: false, code: "secret-command-output-empty", details: { exitCode } };
  if (/[\r\n]/.test(text))
    return { ok: false, code: "secret-command-output-lines", details: { exitCode } };
  return { ok: true, value: text };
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

  const childEnv = childEnvironment(env, allowedEnv, platform);
  const memo = new Map();
  const inFlight = new Map();
  const pendingWrites = new Set();
  const cacheKeys = new Map();
  const rejected = new Set();
  let closed = false;

  function treeKill(child, exited) {
    const pid = child?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.resolve(false);
    if (platform !== "win32") {
      try {
        kill(-pid, "SIGKILL");
        return Promise.resolve(true);
      } catch {
        return Promise.resolve(false);
      }
    }
    if (exited()) return Promise.resolve(false);
    const fallback = () => {
      try {
        child.kill();
      } catch {
        return false;
      }
      return false;
    };
    const taskkill = taskkillPath(env);
    if (taskkill === undefined) return Promise.resolve(fallback());
    return new Promise((resolve) => {
      try {
        execFile(
          taskkill,
          ["/pid", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: timeoutMs },
          (error) => {
            resolve(error ? fallback() : true);
          },
        );
      } catch {
        resolve(fallback());
      }
    });
  }

  function start(command, label) {
    if (typeof cwd === "string") return run(command, label, cwd);
    let stopped = false;
    let attempt;
    const promise = Promise.resolve()
      .then(() => cwd())
      .then(
        (dir) => {
          if (stopped) throw new SecretCommandError("secret-command-closed", { label });
          attempt = run(command, label, dir);
          return attempt.promise;
        },
        () => {
          throw new SecretCommandError(
            stopped ? "secret-command-closed" : "secret-command-spawn-failed",
            { label },
          );
        },
      );
    return {
      promise,
      stop: () => {
        stopped = true;
        attempt?.stop();
      },
    };
  }

  function run(command, label, dir) {
    let stop = () => {};
    const promise = new Promise((resolve, reject) => {
      let settled = false;
      let ending = false;
      let exited = false;
      let timer;
      let child;
      const destroyStreams = () => {
        child?.stdout?.destroy?.();
        child?.stderr?.destroy?.();
      };
      const fail = (code, details = {}) => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        destroyStreams();
        reject(new SecretCommandError(code, { label, ...details }));
      };
      const endTree = (code, details) => {
        if (settled || ending) return;
        ending = true;
        clock.clearTimeout(timer);
        void treeKill(child, () => exited).then(
          (reached) => {
            const unclean = !reached && code === "secret-command-timeout";
            fail(unclean ? "secret-command-timeout-unclean" : code, details);
          },
          () =>
            fail(
              code === "secret-command-timeout" ? "secret-command-timeout-unclean" : code,
              details,
            ),
        );
      };
      stop = () => endTree("secret-command-closed");

      try {
        child = spawn(command[0], command.slice(1), {
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
          cwd: dir,
          env: childEnv,
          detached: platform !== "win32",
        });
      } catch {
        fail("secret-command-spawn-failed");
        return;
      }
      timer = clock.setTimeout(
        () => endTree("secret-command-timeout", { timedOut: true }),
        timeoutMs,
      );

      const chunks = [];
      let bytes = 0;
      child.stdout?.on("data", (chunk) => {
        if (settled || ending) return;
        bytes += chunk.length;
        if (bytes > maxStdoutBytes) endTree("secret-command-output-too-large");
        else chunks.push(Buffer.from(chunk));
      });
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});
      child.on("error", () => {
        if (!ending) fail("secret-command-spawn-failed");
      });
      child.on("exit", () => {
        exited = true;
      });
      child.on("close", (exitCode, signal) => {
        exited = true;
        if (settled || ending) return;
        const parsed = parseHelperOutput(chunks, exitCode, signal);
        if (!parsed.ok) return fail(parsed.code, parsed.details);
        settled = true;
        clock.clearTimeout(timer);
        resolve(parsed.value);
      });
    });
    return { promise, stop: () => stop() };
  }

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

  function waitFor(promise, signal, label) {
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

  return {
    async resolve(ref, { key, label, signal, cacheKey = key } = {}) {
      if (closed) throw new SecretCommandError("secret-command-closed", { label });
      const refusal = argvRefusal(ref?.command, platform);
      if (refusal !== undefined) throw new SecretCommandError(refusal, { label });
      if (typeof key !== "string" || key === "") throw new TypeError("resolve needs a key");
      if (signal?.aborted) throw new SecretCommandError("secret-command-abandoned", { label });
      if (memo.has(key)) return memo.get(key);
      const entry = inFlight.get(key) ?? fetch(ref, key, label, cacheKey);
      return waitFor(entry.promise, signal, label);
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
