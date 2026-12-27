import { execFile as nodeExecFile, spawn as nodeSpawn } from "node:child_process";
import path from "node:path";

import { system32Path } from "../../kernel/session/path-guard.mjs";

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

function taskkillPath(env) {
  const system32 = system32Path(env);
  return system32 === undefined ? undefined : path.win32.join(system32, "taskkill.exe");
}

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

function terminateProcessTree({ child, exited, platform, env, timeoutMs, kill, execFile }) {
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
    } catch {}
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

export function createCommandProcessRunner({
  spawn = nodeSpawn,
  execFile = nodeExecFile,
  kill,
  platform,
  env,
  childEnv,
  cwd,
  timeoutMs,
  maxStdoutBytes,
  clock,
}) {
  function runInDir(command, label, dir) {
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
        const finish = (reached) => {
          const unclean = !reached && code === "secret-command-timeout";
          fail(unclean ? "secret-command-timeout-unclean" : code, details);
        };
        void terminateProcessTree({
          child,
          exited: () => exited,
          platform,
          env,
          timeoutMs,
          kill,
          execFile,
        }).then(finish, () => finish(false));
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

  return function start(command, label) {
    if (typeof cwd === "string") return runInDir(command, label, cwd);
    let stopped = false;
    let attempt;
    const promise = Promise.resolve()
      .then(() => cwd())
      .then(
        (dir) => {
          if (stopped) throw new SecretCommandError("secret-command-closed", { label });
          attempt = runInDir(command, label, dir);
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
  };
}
