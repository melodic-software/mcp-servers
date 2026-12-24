import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  watch as watchDirectory,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { ConfigError, createConfigParser, parseConfigText } from "../../kernel/config/model.mjs";
import { isInside } from "../../kernel/session/path-guard.mjs";

const parseConfig = createConfigParser(
  JSON.parse(readFileSync(new URL(import.meta.resolve("#schemas/config.v1.schema.json")), "utf8")),
);

const WATCH_DEBOUNCE_MS = 100;
const WATCH_POLL_MS = 2_000;
const STATE_APP_DIR = "sql-server-mcp";

export function replaceFile(file, temp, bytes, mode) {
  writeFileSync(temp, bytes, { flag: "wx", mode });
  try {
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function realpath(path, failure) {
  try {
    return realpathSync.native(path);
  } catch (error) {
    throw new ConfigError(`${failure}: ${error.code ?? error.message}`);
  }
}

function resolveConfig(configPath, projectDir) {
  if (typeof configPath !== "string" || configPath === "") {
    throw new ConfigError("--config <path> is required");
  }
  const file = realpath(configPath, `cannot read --config ${configPath}`);
  const project = realpath(projectDir, `cannot resolve the project directory ${projectDir}`);
  if (isInside(file, project)) {
    throw new ConfigError(
      `--config ${configPath} is inside the project directory, which the agent can write; keep the config outside it`,
    );
  }
  return file;
}

export const parseConfigBytes = (bytes, source) =>
  parseConfig(parseConfigText(Buffer.from(bytes).toString("utf8"), source));

export const projectDirOf = (projectDir, cwd = process.cwd()) =>
  typeof projectDir === "string" && projectDir !== "" ? projectDir : cwd;

function envLookup(env, key, platform) {
  if (platform !== "win32") return env[key];
  if (env[key] !== undefined) return env[key];
  const found = Object.keys(env).find((name) => name.toLowerCase() === key.toLowerCase());
  return found === undefined ? undefined : env[found];
}

function absoluteOrUndefined(value) {
  return typeof value === "string" && value !== "" && isAbsolute(value) ? value : undefined;
}

export function resolveStateDir({
  stateDir,
  env = process.env,
  platform = process.platform,
  home,
} = {}) {
  const explicit = absoluteOrUndefined(stateDir);
  if (explicit !== undefined) return explicit;
  if (stateDir !== undefined) return undefined;

  if (platform === "win32") {
    const localAppData = absoluteOrUndefined(envLookup(env, "LOCALAPPDATA", platform));
    if (localAppData !== undefined) return join(localAppData, STATE_APP_DIR);
    const winHome = absoluteOrUndefined(
      home ??
        envLookup(env, "USERPROFILE", platform) ??
        (env === process.env ? homedir() : undefined),
    );
    return winHome === undefined ? undefined : join(winHome, "AppData", "Local", STATE_APP_DIR);
  }

  const xdgState = absoluteOrUndefined(env.XDG_STATE_HOME);
  if (xdgState !== undefined) return join(xdgState, STATE_APP_DIR);
  const posixHome = absoluteOrUndefined(
    home ?? env.HOME ?? (env === process.env ? homedir() : undefined),
  );
  return posixHome === undefined ? undefined : join(posixHome, ".local", "state", STATE_APP_DIR);
}

const realOrUndefined = (path) => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

export function resolveProjectRoot(root) {
  if (!isAbsolute(root)) return undefined;
  const real = realOrUndefined(root);
  return real === undefined ? { path: resolve(root), real: false } : { path: real, real: true };
}

export function projectInsideRoots(projectDir, roots) {
  const project = realOrUndefined(projectDir);
  if (project === undefined) return { allowed: false, projectDir };
  return { allowed: roots.some((root) => isInside(project, root)), projectDir: project };
}

export function loadConfig(configPath, { projectDir = projectDirOf() } = {}) {
  const file = resolveConfig(configPath, projectDir);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read --config ${configPath}: ${error.code ?? error.message}`);
  }
  return parseConfig(parseConfigText(text, `--config ${configPath}`));
}

export function createFileConfigSource(configPath, { projectDir = projectDirOf() } = {}) {
  const markers = (path) => {
    const stat = statSync(path);
    return { mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size };
  };
  return {
    path: configPath,
    read() {
      const file = resolveConfig(configPath, projectDir);
      try {
        return readFileSync(file);
      } catch (error) {
        throw new ConfigError(`cannot read --config ${configPath}: ${error.code ?? error.message}`);
      }
    },
    stat: () => markers(configPath),
    watch(onChange) {
      let debounce;
      let last;
      const changed = () => {
        clearTimeout(debounce);
        debounce = setTimeout(onChange, WATCH_DEBOUNCE_MS);
        debounce.unref?.();
      };
      let watcher;
      try {
        const file = realpathSync.native(configPath);
        const names = new Set([basename(file), basename(configPath)]);
        const dir = dirname(file);
        watcher = watchDirectory(dir, { persistent: false }, (_event, name) => {
          if (!existsSync(dir)) {
            watcher.close();
            changed();
            return;
          }
          if (name === null || names.has(String(name))) changed();
        });
        watcher.on("error", () => watcher?.close());
      } catch {
        watcher = undefined;
      }
      const poll = setInterval(() => {
        let now;
        try {
          now = JSON.stringify(markers(configPath));
        } catch {
          now = "missing";
        }
        if (last !== undefined && now !== last) changed();
        last = now;
      }, WATCH_POLL_MS);
      poll.unref?.();
      return () => {
        clearTimeout(debounce);
        clearInterval(poll);
        watcher?.close();
      };
    },
    replace(bytes) {
      const file = resolveConfig(configPath, projectDir);
      const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
      replaceFile(file, temp, bytes, statSync(file).mode & 0o777);
    },
  };
}

export const RELOAD_STATE_FILE = "reload-state.json";

export function writeReloadState(dir, state) {
  const file = join(dir, RELOAD_STATE_FILE);
  if (state === undefined) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  replaceFile(file, temp, `${JSON.stringify(state)}\n`, 0o600);
}
