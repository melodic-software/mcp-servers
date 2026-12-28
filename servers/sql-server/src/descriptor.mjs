import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createStdioDescriptor } from "@melodic-software/harness-registrar";

export const DEFAULT_SERVER_NAME = "sql-server";
export const DEFAULT_ENTRY_PATH = fileURLToPath(new URL("./main.mjs", import.meta.url));

export function forwardedEnvMap(envNames) {
  if (!Array.isArray(envNames) || envNames.length === 0) return undefined;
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

function resolveApprovalRequirement(declaredApproval, { hasRemoteWrites, isDefaultLaunch }) {
  if (hasRemoteWrites) {
    if (typeof declaredApproval === "boolean" && !declaredApproval) {
      throw new TypeError("requiresInteractiveApproval cannot be false for remote writes");
    }
    return true;
  }
  return declaredApproval ?? (isDefaultLaunch ? false : undefined);
}

function resolveInteractionMetadata(declaredMeta, { approvalOptOut, isDefaultLaunch }) {
  if (approvalOptOut) {
    if (typeof declaredMeta === "boolean" && declaredMeta) {
      throw new TypeError("emitsUserInteractionMeta cannot be true with approvalOptOut");
    }
    return false;
  }
  return declaredMeta ?? (isDefaultLaunch ? true : undefined);
}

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
    requiresInteractiveApproval: declaredApproval,
    emitsUserInteractionMeta: declaredMeta,
    envNames,
    env,
  } = options;

  validateDescriptorOptions(options);

  const launch = {
    isDefaultLaunch: command === process.execPath && entryPath === DEFAULT_ENTRY_PATH,
    hasRemoteWrites: writeEnabled && !localWriteOnly,
    approvalOptOut,
  };
  const requiresInteractiveApproval = resolveApprovalRequirement(declaredApproval, launch);
  const emitsUserInteractionMeta = resolveInteractionMetadata(declaredMeta, launch);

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

  return createStdioDescriptor({
    name,
    command,
    args,
    ...(resolvedEnv === undefined ? {} : { env: resolvedEnv }),
    description: "SQL Server MCP server with read-only principal boundaries and gated writes.",
    capabilities: {
      ...(requiresInteractiveApproval === undefined ? {} : { requiresInteractiveApproval }),
      ...(emitsUserInteractionMeta === undefined ? {} : { emitsUserInteractionMeta }),
      eagerContextWarning: true,
    },
  });
}
