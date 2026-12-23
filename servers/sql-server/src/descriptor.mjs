import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { builtinDescriptors } from "@melodic-software/harness-registrar";

export const DEFAULT_SERVER_NAME = "sql-server";
export const DEFAULT_ENTRY_PATH = fileURLToPath(new URL("./main.mjs", import.meta.url));

/**
 * Builds a `${VAR}` placeholder map for forwarded environment variable names.
 *
 * @param {readonly string[] | undefined} envNames
 * @returns {Record<string, string> | undefined}
 */
export function forwardedEnvMap(envNames) {
  if (!Array.isArray(envNames) || envNames.length === 0) return undefined;
  /** @type {Record<string, string>} */
  const record = {};
  for (const name of envNames) {
    record[name] = `\${${name}}`;
  }
  return record;
}

function validateDescriptorOptions({
  configPath,
  environments,
  stateDir,
  projectDir,
  writeEnabled,
  approvalOptOut,
}) {
  if (typeof configPath !== "string" || configPath === "") {
    throw new TypeError("configPath is required");
  }
  if (!Array.isArray(environments) || environments.length === 0) {
    throw new TypeError("environments must contain at least one environment name");
  }
  if (stateDir !== undefined && !isAbsolute(stateDir)) {
    throw new TypeError(`stateDir must be an absolute path; got ${JSON.stringify(stateDir)}`);
  }
  if (projectDir !== undefined && !isAbsolute(projectDir)) {
    throw new TypeError(`projectDir must be an absolute path; got ${JSON.stringify(projectDir)}`);
  }
  if (approvalOptOut && !writeEnabled) {
    throw new TypeError("approvalOptOut requires writeEnabled");
  }
}

/**
 * Builds the canonical `@melodic-software/harness-registrar` descriptor for
 * `@melodic-software/sql-server-mcp`.
 *
 * Enforces ADR 0002 / ADR 0086 Amendment E:
 * - Read-only registrations (`writeEnabled: false`) set `requiresInteractiveApproval: false`.
 * - All-local write registrations (`writeEnabled: true, localWriteOnly: true`) set
 *   `requiresInteractiveApproval: false`.
 * - Remote write registrations (`writeEnabled: true, localWriteOnly: false`) set
 *   `requiresInteractiveApproval: true`, failing closed on unverified harnesses unless
 *   `--unsafe-allow-unverified-write` is explicitly supplied.
 *
 * @param {{
 *   name?: string,
 *   command?: string,
 *   entryPath?: string,
 *   configPath: string,
 *   environments: readonly string[],
 *   stateDir?: string,
 *   projectDir?: string,
 *   writeEnabled?: boolean,
 *   localWriteOnly?: boolean,
 *   approvalOptOut?: boolean,
 *   envNames?: readonly string[],
 *   env?: Readonly<Record<string, string>>,
 * }} options
 */
export function createSqlServerDescriptor(options) {
  const {
    name = DEFAULT_SERVER_NAME,
    command = process.execPath,
    entryPath = DEFAULT_ENTRY_PATH,
    configPath,
    environments,
    stateDir,
    projectDir,
    writeEnabled = false,
    localWriteOnly = false,
    approvalOptOut = false,
    envNames,
    env,
  } = options;

  validateDescriptorOptions({
    configPath,
    environments,
    stateDir,
    projectDir,
    writeEnabled,
    approvalOptOut,
  });

  const args = [
    entryPath,
    "--config",
    resolve(configPath),
    ...(stateDir === undefined ? [] : ["--state-dir", stateDir]),
    ...(projectDir === undefined ? [] : ["--project-dir", projectDir]),
    ...environments.flatMap((environment) => ["--environment", environment]),
    ...(writeEnabled ? ["--write"] : []),
    ...(approvalOptOut ? ["--no-approval"] : []),
  ];

  const resolvedEnv = env ?? forwardedEnvMap(envNames);

  return builtinDescriptors.sqlServer({
    name,
    command,
    args,
    ...(resolvedEnv === undefined ? {} : { env: resolvedEnv }),
    writeEnabled,
    localWriteOnly,
  });
}
