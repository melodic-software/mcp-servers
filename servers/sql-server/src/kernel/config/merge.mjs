const LIMIT_KEYS = Object.freeze([
  "requestTimeoutMs",
  "wallClockMs",
  "lockTimeoutMs",
  "rowCap",
  "deadlockPriority",
  "maxDop",
  "maxGrantPercent",
  "maxQueue",
  "maxInFlight",
  "maxResultChars",
  "maxStatementChars",
]);

export const DEFAULT_READ_MODE = "read-only-principal";

const pick = (source, keys) =>
  Object.fromEntries(
    keys.filter((key) => Object.hasOwn(source ?? {}, key)).map((key) => [key, source[key]]),
  );

const tierOf = ([key, child]) =>
  key === "scripts" || (key === "audit" && child === "scripts") ? "scripts" : "write";

export const tierDefaultReaches = (entry, path) => entry[tierOf(path)] !== undefined;

const mergeOptional = (fromDefaults, own) =>
  fromDefaults === undefined && own === undefined ? undefined : { ...fromDefaults, ...own };

function tierBlock(fromDefaults, own) {
  if (own === undefined) return undefined;
  const limits = mergeOptional(fromDefaults?.limits, own.limits);
  return { ...fromDefaults, ...own, ...(limits === undefined ? {} : { limits }) };
}

function tierAudit(defaults, entry) {
  const keepText = tierDefaultReaches(entry, ["audit", "keepText"])
    ? defaults?.audit?.keepText
    : undefined;
  const scriptsKeepText = tierDefaultReaches(entry, ["audit", "scripts", "keepText"])
    ? defaults?.audit?.scripts?.keepText
    : undefined;
  const scripts =
    scriptsKeepText === undefined
      ? entry.audit?.scripts
      : { keepText: scriptsKeepText, ...entry.audit?.scripts };
  if (keepText === undefined && scripts === entry.audit?.scripts) return entry.audit;
  return {
    ...(keepText === undefined ? {} : { keepText }),
    ...entry.audit,
    ...(scripts === undefined ? {} : { scripts }),
  };
}

export function mergeDefaults(defaults, entry) {
  const reader = entry.read?.reader ?? defaults?.read?.reader;
  const retry = mergeOptional(defaults?.retry, entry.retry);
  const breaker = mergeOptional(defaults?.breaker, entry.breaker);
  const write = tierBlock(defaults?.write, entry.write);
  const scripts = tierBlock(defaults?.scripts, entry.scripts);
  const acceptedClients =
    entry.acceptedClients ??
    (tierDefaultReaches(entry, ["acceptedClients"]) ? defaults?.acceptedClients : undefined);
  const audit = tierAudit(defaults, entry);
  return {
    limits: { ...pick(defaults, LIMIT_KEYS), ...defaults?.limits, ...entry.limits },
    readMode: entry.readMode ?? defaults?.readMode ?? DEFAULT_READ_MODE,
    read: {
      validate: entry.read?.validate ?? defaults?.read?.validate ?? true,
      ...(reader === undefined ? {} : { reader }),
    },
    connection: { ...defaults?.connection, ...entry.connection },
    ...(retry === undefined ? {} : { retry }),
    ...(breaker === undefined ? {} : { breaker }),
    ...(write === undefined ? {} : { write }),
    ...(scripts === undefined ? {} : { scripts }),
    ...(acceptedClients === undefined ? {} : { acceptedClients }),
    ...(audit === undefined ? {} : { audit }),
  };
}

const secretRefKey = (ref) =>
  Array.isArray(ref?.command) ? ["command", ...ref.command] : ["env", ref?.env];

export function principalKey(auth) {
  if (auth?.type === "sql-login") return JSON.stringify([auth.type, ...secretRefKey(auth.user)]);
  if (auth?.type === "entra-default")
    return JSON.stringify([
      auth.type,
      auth.clientId?.toLowerCase() ?? null,
      auth.tenantId?.toLowerCase() ?? null,
    ]);
  return JSON.stringify([auth?.type ?? null]);
}

export const samePrincipal = (a, b) => principalKey(a) === principalKey(b);

const sameOrUnset = (a, b) =>
  a === undefined || b === undefined || a.toLowerCase() === b.toLowerCase();

export const maySharePrincipal = (a, b) =>
  a?.type === "entra-default" && b?.type === "entra-default"
    ? sameOrUnset(a.clientId, b.clientId) && sameOrUnset(a.tenantId, b.tenantId)
    : samePrincipal(a, b);

export const sharesReadPrincipal = (readMode, entry) =>
  readMode === DEFAULT_READ_MODE && maySharePrincipal(entry.auth, entry.write.auth);

export const separateLoginNote = (a, b) =>
  a?.type === "entra-default" && b?.type === "entra-default"
    ? " (the rule compares references, and distinct clientIds count as distinct logins only where a managed or workload identity serves them)"
    : "";
