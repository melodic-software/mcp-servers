import { writeMustNameDatabase } from "../policy/engine.mjs";
import { compileAllowList, isPattern } from "../policy/patterns.mjs";
import {
  DEFAULT_READ_MODE,
  maySharePrincipal,
  mergeDefaults,
  separateLoginNote,
} from "./merge.mjs";
import { ConfigError } from "./model.mjs";

export const processLimits = (config) => Object.freeze({ ...config.limits });

function assertWriteBinding(environment, entry, readMode, write) {
  if (!write) return;
  if (entry.write === undefined) {
    throw new ConfigError(
      `--write needs a write principal: environments.${environment}.write.auth is not in the config`,
    );
  }
  if (readMode === DEFAULT_READ_MODE && maySharePrincipal(entry.auth, entry.write.auth)) {
    throw new ConfigError(
      `environments.${environment}.write.auth names the read principal; the write principal must be a separate login${separateLoginNote(entry.auth, entry.write.auth)}`,
    );
  }
}

const boundAudit = (audit) =>
  Object.freeze({
    keepText: Boolean(audit.keepText),
    ...(audit.scripts === undefined
      ? {}
      : { scripts: Object.freeze({ keepText: Boolean(audit.scripts.keepText) }) }),
  });

export function bindRegistration(config, environment, { write = false } = {}) {
  if (!Object.hasOwn(config.environments, environment)) {
    throw new ConfigError(
      `--environment ${environment} is not in the config; it names: ${Object.keys(config.environments).join(", ")}`,
    );
  }
  const entry = config.environments[environment];
  const {
    limits,
    readMode,
    read,
    connection,
    retry,
    breaker,
    write: writeBlock,
    scripts,
    acceptedClients,
    audit,
  } = mergeDefaults(config.defaults, entry);
  assertWriteBinding(environment, entry, readMode, write);
  const defaultDatabase =
    entry.defaultDatabase ?? (isPattern(entry.databases[0]) ? undefined : entry.databases[0]);
  const roots = entry.allowedProjectRoots ?? config.allowedProjectRoots;
  return Object.freeze({
    ...(roots === undefined ? {} : { allowedProjectRoots: Object.freeze([...roots]) }),
    environment,
    server: entry.server,
    port: entry.port,
    databases: Object.freeze([...entry.databases]),
    allows: compileAllowList(entry.databases),
    ...(defaultDatabase === undefined ? {} : { defaultDatabase }),
    auth: entry.auth,
    limits: Object.freeze(limits),
    readMode,
    read: Object.freeze(read),
    local: Boolean(entry.local),
    ...(entry.expect === undefined ? {} : { expect: Object.freeze({ ...entry.expect }) }),
    connection: Object.freeze(connection),
    ...(retry === undefined ? {} : { retry: Object.freeze(retry) }),
    ...(breaker === undefined ? {} : { breaker: Object.freeze(breaker) }),
    ...(acceptedClients === undefined
      ? {}
      : { acceptedClients: Object.freeze([...acceptedClients]) }),
    ...(audit === undefined ? {} : { audit: boundAudit(audit) }),
    ...(write ? { write: Object.freeze(boundWrite(writeBlock)) } : {}),
    ...(write && scripts !== undefined ? { scripts: deepFrozen(scripts) } : {}),
  });
}

const deepFrozen = ({ limits, ...rest }) =>
  Object.freeze({
    ...rest,
    ...(limits === undefined ? {} : { limits: Object.freeze({ ...limits }) }),
  });

const boundWrite = ({ auth, mode, maxRows, confirmAbove, previewTokenLifetimeMs, limits }) => ({
  auth,
  mode,
  maxRows,
  ...(confirmAbove === undefined ? {} : { confirmAbove }),
  ...(previewTokenLifetimeMs === undefined ? {} : { previewTokenLifetimeMs }),
  ...(limits === undefined ? {} : { limits: Object.freeze({ ...limits }) }),
});

export function approvalOptOutProblems(config, environments, { write = false } = {}) {
  if (config === undefined) return ["no valid config is in force at start"];
  if (!write) return ["the registration was not started with --write"];
  return environments
    .filter((name) => Object.hasOwn(config.environments, name))
    .filter((name) => {
      const entry = config.environments[name];
      return entry.write !== undefined && entry.write.mode !== "off" && !entry.local;
    })
    .map((name) => `environment ${name} takes writes and does not declare local true`);
}

export function bindAllowList(config, environments, { write = false } = {}) {
  return new Map(
    environments.map((name) => {
      const entry = Object.hasOwn(config.environments, name)
        ? config.environments[name]
        : undefined;
      return [name, bindRegistration(config, name, { write: write && entry?.write !== undefined })];
    }),
  );
}

function sharesReadPrincipal(config, entry) {
  return (
    mergeDefaults(config.defaults, entry).readMode === DEFAULT_READ_MODE &&
    maySharePrincipal(entry.auth, entry.write.auth)
  );
}

export function reloadProblems(config, environments, { write = false } = {}) {
  if (!write) return [];
  return environments
    .filter(
      (name) =>
        Object.hasOwn(config.environments, name) && config.environments[name].write !== undefined,
    )
    .filter((name) => sharesReadPrincipal(config, config.environments[name]))
    .map(
      (name) =>
        `/environments/${name}/write/auth: names the read principal; under read-only-principal the write principal must be a separate login`,
    );
}

function keepDatabaseTargets(bound, before) {
  const rest = { ...bound };
  delete rest.defaultDatabase;
  const kept =
    before?.defaultDatabase !== undefined && bound.allows(before.defaultDatabase)
      ? before.defaultDatabase
      : undefined;
  const removed =
    Boolean(before?.defaultDatabaseRemoved) ||
    (before?.defaultDatabase !== undefined && kept === undefined);
  const named = before === undefined || writeMustNameDatabase(before);
  return Object.freeze({
    ...rest,
    ...(kept === undefined ? {} : { defaultDatabase: kept }),
    ...(removed ? { defaultDatabaseRemoved: true } : {}),
    ...(named && !writeMustNameDatabase(bound) ? { writeNeedsDatabase: true } : {}),
  });
}

export function bindReload(
  config,
  environments,
  { write = false, previous = new Map(), closed = new Set() } = {},
) {
  return new Map(
    environments
      .filter((name) => Object.hasOwn(config.environments, name) && !closed.has(name))
      .map((name) => {
        const entry = config.environments[name];
        const bound = bindRegistration(config, name, {
          write: write && entry.write !== undefined && !sharesReadPrincipal(config, entry),
        });
        return [name, keepDatabaseTargets(bound, previous.get(name))];
      }),
  );
}
