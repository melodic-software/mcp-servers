import { allowListItemReason, compileAllowList } from "../policy/patterns.mjs";
import { withDefaultLimits } from "./defaults.mjs";
import {
  DEFAULT_READ_MODE,
  maySharePrincipal,
  mergeDefaults,
  separateLoginNote,
} from "./merge.mjs";

export const WRITE_MAX_ROWS_CEILING = 2_147_483_647;

export function assertExpectedRows(expectedRows) {
  if (
    !Number.isInteger(expectedRows) ||
    expectedRows < 0 ||
    expectedRows > WRITE_MAX_ROWS_CEILING
  ) {
    throw new RangeError(`expectedRows must be an integer from 0 to ${WRITE_MAX_ROWS_CEILING}`);
  }
}

const OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const LOOPBACK_HOST = new RegExp(`^(localhost|127(\\.${OCTET}){3}|::1)$`, "iu");

export const isLoopback = (server) => LOOPBACK_HOST.test(server.split("\\")[0]);

const ABSOLUTE_PATH = /^(\/|[A-Za-z]:[\\/]|\\\\)/u;

function relativeCommands(auth, at) {
  if (auth?.type !== "sql-login") return [];
  return ["user", "password"]
    .filter(
      (field) => Array.isArray(auth[field]?.command) && !ABSOLUTE_PATH.test(auth[field].command[0]),
    )
    .map(
      (field) =>
        `${at}/${field}/command/0: must be an absolute path, so the helper never resolves against the project or PATH`,
    );
}

function validateDatabases(entry, at, errors) {
  for (let i = 0; i < entry.databases.length; i += 1) {
    const reason = allowListItemReason(entry.databases[i]);
    if (reason) errors.push(`${at}/databases/${i}: ${reason}`);
  }
  if (entry.defaultDatabase === undefined) return;
  const reason = allowListItemReason(entry.defaultDatabase);
  if (reason) errors.push(`${at}/defaultDatabase: ${reason}`);
  else if (!compileAllowList(entry.databases)(entry.defaultDatabase))
    errors.push(`${at}/defaultDatabase: matches no item of databases`);
}

function validateConnection(entry, connection, at, errors) {
  const local = Boolean(entry.local);
  if (connection.trustServerCertificate && !isLoopback(entry.server)) {
    errors.push(`${at}/connection/trustServerCertificate: true is allowed only on a loopback host`);
  }
  if (connection.trustServerCertificate && connection.encrypt === "strict") {
    errors.push(
      `${at}/connection/trustServerCertificate: true is ignored under encrypt strict, so it is refused there`,
    );
  }
  if (connection.encrypt === "optional" && !local) {
    errors.push(
      `${at}/connection/encrypt: optional sends the login without TLS, so it is allowed only with local true`,
    );
  }
}

function validateReadAndLocal(entry, readMode, read, at, errors) {
  const local = Boolean(entry.local);
  if (readMode === "impersonated-reader") {
    if (read.reader === undefined)
      errors.push(`${at}/read/reader: impersonated-reader requires the reader user`);
    else if (read.reader.toLowerCase() === "dbo")
      errors.push(`${at}/read/reader: must name a user other than dbo`);
  }
  if (!(read.validate ?? true) && !local)
    errors.push(`${at}/read/validate: false is allowed only with local true`);
  if (local && !isLoopback(entry.server))
    errors.push(`${at}/local: true is allowed only on a loopback host`);
  if (local && entry.expect === undefined) errors.push(`${at}/local: true requires expect`);
}

function validateLimitsAndRetry(limits, retry, mergedWrite, at, errors) {
  const effective = withDefaultLimits(limits);
  if (limits.maxGrantPercent !== undefined && limits.maxGrantPercent <= 0) {
    errors.push(`${at}/limits/maxGrantPercent: must be above 0`);
  }
  if (
    retry?.baseDelayMs !== undefined &&
    retry.maxDelayMs !== undefined &&
    retry.maxDelayMs < retry.baseDelayMs
  ) {
    errors.push(`${at}/retry/maxDelayMs: must be at least baseDelayMs`);
  }
  if (limits.lockTimeoutMs !== undefined && effective.lockTimeoutMs >= effective.requestTimeoutMs)
    errors.push(`${at}/limits/lockTimeoutMs: must be below requestTimeoutMs`);
  if (effective.wallClockMs !== undefined && effective.wallClockMs < effective.requestTimeoutMs) {
    errors.push(`${at}/limits/wallClockMs: must be at least requestTimeoutMs`);
  }
  if (mergedWrite?.limits !== undefined) {
    errors.push(
      ...timeoutRules(
        { ...limits, ...mergedWrite.limits },
        mergedWrite.limits,
        `${at}/write/limits`,
      ),
    );
  }
}

function validateWrite(entry, readMode, at, errors) {
  const local = Boolean(entry.local);
  const write = entry.write;
  if (write?.mode !== undefined) {
    if (write.mode !== "off" && entry.expect === undefined)
      errors.push(`${at}/write/mode: turning it on requires expect`);
    if (readMode === DEFAULT_READ_MODE && maySharePrincipal(entry.auth, write.auth)) {
      errors.push(
        `${at}/write/auth: names the read principal; under read-only-principal the write principal must be a separate login${separateLoginNote(entry.auth, write.auth)}`,
      );
    }
  }
  const takesWrites =
    (write !== undefined && write.mode !== "off") || entry.scripts?.mode === "approve";
  if (local && takesWrites && entry.expect !== undefined && entry.expect.serverName === undefined) {
    errors.push(
      `${at}/expect/serverName: local true with writes or scripts on requires serverName, since engineEdition alone does not tell one local server from another`,
    );
  }
  errors.push(...maxRowsAbove(write?.maxRows, `${at}/write/maxRows`));
}

function validateScripts(entry, scripts, at, errors) {
  const write = entry.write;
  if (entry.scripts?.mode === "approve") {
    if (entry.expect === undefined)
      errors.push(`${at}/scripts/mode: turning it on requires expect`);
    if (write === undefined || write.mode === "off")
      errors.push(`${at}/scripts/mode: turning it on requires a write block whose mode is not off`);
  }
  if (
    entry.scripts?.limits?.batchTimeoutMs !== undefined ||
    entry.scripts?.limits?.totalMs !== undefined
  ) {
    errors.push(...batchAboveTotal(scripts?.limits, `${at}/scripts/limits/batchTimeoutMs`));
  }
}

function validateEnvironment(defaults, name, entry, errors) {
  const at = `/environments/${name}`;
  const merged = mergeDefaults(defaults, entry);
  errors.push(
    ...relativeCommands(entry.auth, `${at}/auth`),
    ...relativeCommands(entry.write?.auth, `${at}/write/auth`),
  );
  validateDatabases(entry, at, errors);
  validateConnection(entry, merged.connection, at, errors);
  validateReadAndLocal(entry, merged.readMode, merged.read, at, errors);
  validateLimitsAndRetry(merged.limits, merged.retry, merged.write, at, errors);
  validateWrite(entry, merged.readMode, at, errors);
  validateScripts(entry, merged.scripts, at, errors);
}

export function validateSemantics(config) {
  const errors = [];
  for (const [name, entry] of Object.entries(config.environments)) {
    validateEnvironment(config.defaults, name, entry, errors);
  }
  errors.push(...maxRowsAbove(config.defaults?.write?.maxRows, "/defaults/write/maxRows"));
  errors.push(
    ...batchAboveTotal(config.defaults?.scripts?.limits, "/defaults/scripts/limits/batchTimeoutMs"),
  );
  return errors;
}

const maxRowsAbove = (maxRows, at) =>
  maxRows !== undefined && maxRows > WRITE_MAX_ROWS_CEILING
    ? [`${at}: must be at most ${WRITE_MAX_ROWS_CEILING}`]
    : [];

function timeoutRules(limits, own, at) {
  const effective = withDefaultLimits(limits);
  const takesPart = (key) => own[key] !== undefined || own.requestTimeoutMs !== undefined;
  const errors = [];
  if (
    takesPart("lockTimeoutMs") &&
    limits.lockTimeoutMs !== undefined &&
    effective.lockTimeoutMs >= effective.requestTimeoutMs
  ) {
    errors.push(`${at}/lockTimeoutMs: must be below requestTimeoutMs`);
  }
  if (
    takesPart("wallClockMs") &&
    effective.wallClockMs !== undefined &&
    effective.wallClockMs < effective.requestTimeoutMs
  ) {
    errors.push(`${at}/wallClockMs: must be at least requestTimeoutMs`);
  }
  return errors;
}

const batchAboveTotal = (limits, at) =>
  limits?.batchTimeoutMs !== undefined &&
  limits.totalMs !== undefined &&
  limits.batchTimeoutMs > limits.totalMs
    ? [`${at}: must be at most totalMs`]
    : [];
