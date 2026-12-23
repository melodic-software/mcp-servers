import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { parseConfigBytes } from "#src/adapters/config/file.mjs";
import { ConfigError } from "#src/kernel/config/model.mjs";
import { classifyConfigDiff } from "#src/kernel/policy/config-diff.mjs";
import { fileFingerprint } from "#src/kernel/session/config-fingerprint.mjs";

import { descriptorFromConfig, forwardedNames } from "./register.mjs";

export { forwardedNames };

/** The one retained copy of the config a direct write replaces. */
export const previousConfigPath = (configPath) => `${configPath}.previous`;

/**
 * The config text parsed by the server's own parser: literal-secret scan, schema and cross-key
 * rules. Throws the parser's ConfigError, which names a path and rule, never a value.
 *
 * @param {string | Uint8Array} text
 * @param {string} source
 */
export const parseText = (text, source) =>
  parseConfigBytes(typeof text === "string" ? Buffer.from(text, "utf8") : text, source);

/** The config as JSON text the way setup writes it. */
export const configText = (config) => `${JSON.stringify(config, null, 2)}\n`;

/**
 * The next config after an environment action, as plain JSON (not the frozen parsed model).
 *
 * @param {object} current The current config as plain JSON.
 * @param {{ action: 'add-environment' | 'edit-environment' | 'remove-environment', environment: string, entry?: object }} change
 */
export function nextConfig(current, { action, environment, entry }) {
  const environments = { ...(current.environments ?? {}) };
  const present = Object.hasOwn(environments, environment);
  if (action === "add-environment" && present) {
    throw new ConfigError(`environment ${environment} is already in the config; use edit-environment`);
  }
  if (action !== "add-environment" && !present) {
    throw new ConfigError(`environment ${environment} is not in the config`);
  }
  if (action === "remove-environment") delete environments[environment];
  else environments[environment] = entry;
  return { ...current, environments };
}

/** Each change in a diff as one line: direction, JSON pointer, kind and rule; never a value. */
export function diffLines(previous, next) {
  const { narrowing, widening } = classifyConfigDiff(previous, next);
  return [
    ...widening.map(({ pointer, kind, rule }) => `widening ${pointer || "/"} ${kind} (${rule})`),
    ...narrowing.map(({ pointer, kind, rule }) => `narrowing ${pointer || "/"} ${kind} (${rule})`),
  ];
}

/** Whether any key of the change widens, which apply_config refuses. */
export const widens = (previous, next) => classifyConfigDiff(previous, next).widening.length > 0;

/** What setup prints in place of apply_config arguments for a widening change. */
export const handEditLine = (configPath) =>
  `This change widens the config, so apply_config refuses it; edit ${configPath} by hand, then restart the MCP server.`;

/**
 * The apply_config arguments for a running registration: the new text and the fingerprint of the
 * file as it is now, so the server refuses the write if the file changed since.
 *
 * @param {string} configPath
 * @param {string} text
 */
export const applyRequest = (configPath, text) => ({
  configText: text,
  expectedFingerprint: fileFingerprint(readFileSync(configPath)),
});

const isInside = (child, dir) => {
  const rel = relative(dir, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

/**
 * Writes the config directly, only after the parser accepts the text: the replaced text is
 * kept as `<config>.previous`, each file goes in by temporary file and rename in its own directory
 * with mode 0600, and a config whose directory resolves inside the project directory is refused.
 *
 * @param {{ configPath: string, text: string, projectDir: string }} input
 * @returns {{ ok: true, kept?: string } | { ok: false, reason: string }}
 */
export function writeConfig({ configPath, text, projectDir }) {
  try {
    parseText(text, `the new text for ${configPath}`);
  } catch (error) {
    if (error instanceof ConfigError) return { ok: false, reason: error.message };
    throw error;
  }
  const file = resolve(configPath);
  let directory;
  try {
    directory = realpathSync.native(dirname(file));
    if (isInside(directory, realpathSync.native(projectDir))) {
      return {
        ok: false,
        reason: `${configPath} is inside the project directory, which the agent can write; keep the config outside it`,
      };
    }
  } catch (error) {
    return {
      ok: false,
      reason: `cannot resolve ${dirname(file)} or the project directory: ${error.code ?? error.message}`,
    };
  }
  const target = join(directory, basename(file));
  const place = (path, bytes) => {
    const temp = join(directory, `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
    try {
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  };
  const kept = existsSync(target) ? previousConfigPath(target) : undefined;
  if (kept !== undefined) place(kept, readFileSync(target));
  place(target, text);
  return { ok: true, ...(kept === undefined ? {} : { kept }) };
}

/**
 * Builds the registration descriptor for a config, deriving write/localWriteOnly flags from the
 * selected environments per ADR 0002 / ADR 0086 Amendment E.
 */
export const registrationPlan = (input) => descriptorFromConfig(input);

const canonical = (path) => {
  const file = resolve(path);
  try {
    return realpathSync.native(file);
  } catch {}
  try {
    return join(realpathSync.native(dirname(file)), basename(file));
  } catch {}
  return file;
};

const configArgsOf = (args) =>
  args
    .flatMap((arg, i) =>
      arg === "--config"
        ? [args[i + 1]]
        : typeof arg === "string" && arg.startsWith("--config=")
          ? [arg.slice("--config=".length)]
          : [],
    )
    .filter((path) => typeof path === "string" && path !== "");

/**
 * Whether a stored registration names this config: any `--config <path>` or `--config=<path>` in
 * its arguments is the same file, compared by real path, or is relative.
 *
 * @param {{ args?: string[] } | undefined} entry
 * @param {string} configPath
 */
export function namesConfig(entry, configPath, platform = process.platform) {
  const norm = (path) => canonical(path).replaceAll("\\", "/");
  const same = (path) =>
    platform === "win32"
      ? norm(path).toLowerCase() === norm(configPath).toLowerCase()
      : norm(path) === norm(configPath);
  return configArgsOf(Array.isArray(entry?.args) ? entry.args : []).some(
    (path) => !isAbsolute(path) || same(path),
  );
}
