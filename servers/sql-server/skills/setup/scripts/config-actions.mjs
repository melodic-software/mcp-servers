import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import { parseConfigBytes, replaceFile } from "#src/adapters/config/file.mjs";
import { ConfigError } from "#src/kernel/config/model.mjs";
import { classifyConfigDiff } from "#src/kernel/policy/config-diff.mjs";
import { fileFingerprint } from "#src/kernel/session/config-fingerprint.mjs";
import { isInside } from "#src/kernel/session/path-guard.mjs";

import { descriptorFromConfig } from "./register.mjs";

export const previousConfigPath = (configPath) => `${configPath}.previous`;

export const parseText = (text, source) =>
  parseConfigBytes(typeof text === "string" ? Buffer.from(text, "utf8") : text, source);

export const configText = (config) => `${JSON.stringify(config, null, 2)}\n`;

export function nextConfig(current, { action, environment, entry }) {
  const environments = { ...(current.environments ?? {}) };
  const present = Object.hasOwn(environments, environment);
  if (action === "add-environment" && present) {
    throw new ConfigError(
      `environment ${environment} is already in the config; use edit-environment`,
    );
  }
  if (action !== "add-environment" && !present) {
    throw new ConfigError(`environment ${environment} is not in the config`);
  }
  if (action === "remove-environment") delete environments[environment];
  else environments[environment] = entry;
  return { ...current, environments };
}

export function diffLines(previous, next) {
  const { narrowing, widening } = classifyConfigDiff(previous, next);
  return [
    ...widening.map(({ pointer, kind, rule }) => `widening ${pointer || "/"} ${kind} (${rule})`),
    ...narrowing.map(({ pointer, kind, rule }) => `narrowing ${pointer || "/"} ${kind} (${rule})`),
  ];
}

export const widens = (previous, next) => classifyConfigDiff(previous, next).widening.length > 0;

export const handEditLine = (configPath) =>
  `This change widens the config, so apply_config refuses it; edit ${configPath} by hand, then restart the MCP server.`;

export const applyRequest = (configPath, text) => ({
  configText: text,
  expectedFingerprint: fileFingerprint(readFileSync(configPath)),
});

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
    replaceFile(path, temp, bytes, 0o600);
  };
  const kept = existsSync(target) ? previousConfigPath(target) : undefined;
  if (kept !== undefined) place(kept, readFileSync(target));
  place(target, text);
  return { ok: true, ...(kept === undefined ? {} : { kept }) };
}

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
