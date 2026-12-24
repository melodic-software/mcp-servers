#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadSkillCatalog } from "@melodic-software/mcp-skills";

import { createJsonlAuditSink } from "./adapters/audit/jsonl.mjs";
import { systemClock } from "./adapters/clock/system.mjs";
import {
  createFileConfigSource,
  parseConfigBytes,
  projectDirOf,
  projectInsideRoots,
  resolveProjectRoot,
  resolveStateDir,
  writeReloadState,
} from "./adapters/config/file.mjs";
import { createTediousDriver, tediousDriver } from "./adapters/driver/tedious.mjs";
import { createEntraDefaultIdentity } from "./adapters/identity/entra-default.mjs";
import { createSqlLoginIdentity } from "./adapters/identity/sql-login.mjs";
import { createSecretCache } from "./adapters/secret/cache.mjs";
import { allowedEnvTag, createCommandSecretProvider } from "./adapters/secret/command.mjs";
import { createEnvSecretProvider } from "./adapters/secret/env.mjs";
import { createWindowsAcl } from "./adapters/secret/windows-acl.mjs";
import { createJsonlStatsSink } from "./adapters/stats/jsonl.mjs";
import { APPLY_CONFIG } from "./features/config/tools.mjs";
import {
  DESCRIBE_ENVIRONMENTS,
  DISCOVERY_TOOLS,
  discoveryOperations,
} from "./features/discovery/tools.mjs";
import { READ_TOOLS, readOperations } from "./features/read/tools.mjs";
import { scriptOperations } from "./features/scripts/runner.mjs";
import { SCRIPT_TOOLS } from "./features/scripts/tools.mjs";
import { previewOperations, WRITE_TOOLS, writeOperations } from "./features/write/tools.mjs";
import {
  SECRET_CACHE_ACL_TIMEOUT_MS,
  SECRET_COMMAND_MAX_STDOUT_BYTES,
  SECRET_COMMAND_TIMEOUT_MS,
} from "./kernel/config/defaults.mjs";
import { approvalOptOutProblems, processLimits } from "./kernel/config/registration.mjs";
import { createRedactor } from "./kernel/policy/redactor.mjs";
import { createToolRegistry } from "./kernel/policy/tool-registry.mjs";
import { compareCodeUnits } from "./kernel/policy/values.mjs";
import { PORTS } from "./kernel/ports/ports.mjs";
import { createConfigGenerations } from "./kernel/session/config-generation.mjs";
import { createPoolRegistry } from "./kernel/session/pool-registry.mjs";
import { createSession, formatEvent } from "./kernel/session/session.mjs";
import { parseRegistrationArgs, UsageError } from "./mcp/launch-args.mjs";
import { createServer as createMcpServer, serveStdio } from "./mcp/server.mjs";

const { version } = JSON.parse(readFileSync(new URL(import.meta.resolve("#package")), "utf8"));

function conforming(port, adapter) {
  for (const method of PORTS[port]) {
    if (typeof adapter[method] !== "function") {
      throw new TypeError(`the ${port} adapter has no ${method} method`);
    }
  }
  return adapter;
}

const secretCacheDir = (stateDir, env, platform) => {
  const dir = resolveStateDir({ stateDir, env, platform });
  return dir === undefined ? undefined : join(dir, "last-known-good");
};

export function createHelperDirectory({
  fs = { lstat, mkdtemp, rm },
  platform = process.platform,
  uid = process.getuid?.(),
  root = tmpdir(),
} = {}) {
  let current;
  let queue = Promise.resolve();
  const isPrivate = async (dir) => {
    let stat;
    try {
      stat = await fs.lstat(dir);
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return platform === "win32" || (stat.uid === uid && (stat.mode & 0o777) === 0o700);
  };
  const check = async () => {
    if (current !== undefined && (await isPrivate(current))) return current;
    current = undefined;
    const dir = await fs.mkdtemp(join(root, "sql-server-helper-"));
    if (!(await isPrivate(dir))) {
      throw new Error("the helper working directory is not private to this user");
    }
    current = dir;
    return dir;
  };
  return {
    get() {
      const result = queue.then(check);
      queue = result.catch(() => {});
      return result;
    },
    async clear() {
      await queue;
      const dir = current;
      current = undefined;
      if (dir !== undefined) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export function createSecretProviders({
  env = process.env,
  clock = systemClock,
  cwd,
  platform = process.platform,
  helperDirectory = createHelperDirectory({ platform }),
  stateDir,
  onCacheOff = () => {},
  acl: windowsAcl,
  log = () => {},
} = {}) {
  const byEnv = createEnvSecretProvider(env);
  const commands = new Map();
  const privateHelperDir = () => helperDirectory.get();
  const cacheDir = secretCacheDir(stateDir, env, platform);
  let acl;
  let toldCacheOff = false;
  const sharedAcl = () => {
    if (acl !== undefined) return acl;
    const base = windowsAcl ?? createWindowsAcl({ env, timeoutMs: SECRET_CACHE_ACL_TIMEOUT_MS });
    const protecting = new Map();
    const protectDirectory = (dir) => {
      if (!protecting.has(dir)) {
        protecting.set(
          dir,
          base.protectDirectory(dir).catch((error) => {
            protecting.delete(dir);
            throw error;
          }),
        );
      }
      return protecting.get(dir);
    };
    acl = { ...base, protectDirectory };
    return acl;
  };
  const cacheFor = (maxAgeMs) => {
    if (cacheDir === undefined) return undefined;
    return createSecretCache({
      dir: cacheDir,
      platform,
      acl: platform === "win32" ? sharedAcl() : undefined,
      maxAgeMs,
    });
  };
  const commandFor = (ref) => {
    if (ref.cacheLastKnownGood && cacheDir === undefined && !toldCacheOff) {
      toldCacheOff = true;
      onCacheOff();
    }
    const settings = {
      timeoutMs: ref.timeoutMs ?? SECRET_COMMAND_TIMEOUT_MS,
      maxStdoutBytes: ref.maxStdoutBytes ?? SECRET_COMMAND_MAX_STDOUT_BYTES,
      allowedEnv: [...(ref.allowedEnv ?? [])].sort(compareCodeUnits),
    };
    const id = JSON.stringify([settings, ref.maxAgeMs ?? null]);
    if (!commands.has(id)) {
      commands.set(
        id,
        createCommandSecretProvider({
          ...settings,
          env,
          cwd: cwd ?? privateHelperDir,
          clock,
          platform,
          cache: cacheFor(ref.maxAgeMs),
          log,
        }),
      );
    }
    return commands.get(id);
  };
  const providerFor = (ref) => (Array.isArray(ref?.command) ? commandFor(ref) : byEnv);
  return conforming("secret", {
    resolve(ref, options) {
      if (!Array.isArray(ref?.command) || options?.cacheKey === undefined) {
        return providerFor(ref).resolve(ref, options);
      }
      const cacheKey = JSON.stringify([
        options.cacheKey,
        ...allowedEnvTag(env, ref.allowedEnv ?? [], platform),
      ]);
      return providerFor(ref).resolve(ref, { ...options, cacheKey });
    },
    describe: (ref) => providerFor(ref).describe(ref),
    invalidate(key) {
      for (const provider of commands.values()) provider.invalidate(key);
    },
    async close() {
      await Promise.all([...commands.values()].map((provider) => provider.close()));
      await helperDirectory.clear();
    },
  });
}

export const createIdentityProviders = ({ secrets, createCredential, register, warn }) =>
  Object.freeze({
    "sql-login": conforming("identity", createSqlLoginIdentity({ secrets, register, warn })),
    "entra-default": conforming("identity", createEntraDefaultIdentity({ createCredential })),
  });

const REDACTOR = createRedactor();

const TOOL_ENTRIES = Object.freeze([
  DESCRIBE_ENVIRONMENTS,
  ...READ_TOOLS,
  ...DISCOVERY_TOOLS,
  ...WRITE_TOOLS,
  ...SCRIPT_TOOLS,
  APPLY_CONFIG,
]);
const TOOL_REGISTRY = createToolRegistry(TOOL_ENTRIES);

export function registryFor(launch, config, writeLine = () => {}) {
  if (!launch.approvalOptOut) return TOOL_REGISTRY;
  const problems = approvalOptOutProblems(config, launch.environments, { write: launch.write });
  for (const reason of problems) {
    writeLine(formatEvent({ event: "no-approval-not-valid", reason }));
  }
  return problems.length === 0
    ? createToolRegistry(TOOL_ENTRIES, { approvalOptOut: true })
    : TOOL_REGISTRY;
}

export const createServer = (options) => createMcpServer({ registry: TOOL_REGISTRY, ...options });

export const fatalLine = (event, error) => REDACTOR.redact(formatEvent({ event, error }));

export function createTediousExecutor(
  registration,
  {
    driver,
    driverAdapter,
    createCredential,
    env = process.env,
    identities,
    maxConnections,
    idleTimeoutMs,
    registry,
    role = "read",
    clock = systemClock,
    log = () => {},
  } = {},
) {
  const providers =
    identities ??
    createIdentityProviders({ secrets: createSecretProviders({ env, clock }), createCredential });
  const identity = conforming("identity", providers[registration.auth.type]);
  const port = conforming(
    "driver",
    driverAdapter ?? (driver ? createTediousDriver({ load: () => driver }) : tediousDriver),
  );
  conforming("clock", clock);
  const pools =
    registry ??
    createPoolRegistry({ driver: port, clock, log: (fields) => log(formatEvent(fields)) });
  const session = createSession(registration, {
    registry: pools,
    identity,
    clock,
    role,
    log,
    maxConnections,
    idleTimeoutMs,
  });
  return {
    ...readOperations(session),
    ...discoveryOperations(session),
    ...previewOperations(session),
    ...writeOperations(session),
    ...scriptOperations(session),
    close: registry === undefined ? () => pools.close() : async () => {},
  };
}

function buildProtectHooks({ ownerOnly, env }) {
  let acl = ownerOnly;
  const aclOf = () => {
    if (acl === undefined) {
      acl = createWindowsAcl({ env, timeoutMs: SECRET_CACHE_ACL_TIMEOUT_MS });
    }
    return acl;
  };
  if (ownerOnly === undefined && process.platform !== "win32") return {};
  return {
    protectDirectory: async (dir) => aclOf().protectDirectory(dir),
    protectFile: async (file) => aclOf().protectFile(file),
  };
}

function createSinkRegistry({ projectDir, clock, redact, protect, writeLine }) {
  const audits = new Map();
  const statsSinks = new Map();
  const auditRetention = new Map();
  const sinkFor = (sinks, dir, make) => {
    if (dir === undefined) return undefined;
    if (!sinks.has(dir)) sinks.set(dir, make(dir));
    return sinks.get(dir);
  };
  const auditFor = (config) => {
    const dir = config.audit?.dir;
    if (dir === undefined) return undefined;
    auditRetention.set(dir, config.audit?.beforeImageRetentionDays);
    return sinkFor(audits, dir, () =>
      conforming(
        "audit",
        createJsonlAuditSink({
          dir,
          pid: process.pid,
          now: () => clock.now(),
          refuseInside: [projectDir],
          redact,
          retentionDays: () => auditRetention.get(dir),
          ...protect,
        }),
      ),
    );
  };
  const statsFor = (config) =>
    sinkFor(statsSinks, config.stats?.dir, (dir) =>
      conforming(
        "stats",
        createJsonlStatsSink({
          dir,
          pid: process.pid,
          now: () => clock.now(),
          refuseInside: [projectDir],
          ...protect,
          onError: (error) => writeLine(formatEvent({ event: "stats-not-written", error })),
        }),
      ),
    );
  const closeStats = () => Promise.all([...statsSinks.values()].map((sink) => sink.close()));
  return { auditFor, statsFor, closeStats };
}

export async function main({
  argv = process.argv.slice(2),
  createExecutor,
  configSource,
  driver = tediousDriver,
  clock = systemClock,
  env = process.env,
  createCredential,
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
  projectDir,
  ownerOnly,
} = {}) {
  let launch;
  try {
    launch = parseRegistrationArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr.write(`sql-server: ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const resolvedProjectDir = projectDir ?? projectDirOf(launch.projectDir);
  const protect = buildProtectHooks({ ownerOnly, env });
  const writeLine = (line) => stderr.write(`${REDACTOR.redact(line)}\n`);
  const secrets = createSecretProviders({
    env,
    clock,
    stateDir: launch.stateDir,
    onCacheOff: () =>
      writeLine(
        formatEvent({
          event: "last-known-good-off",
          reason:
            "no --state-dir, and no default state directory (XDG_STATE_HOME / HOME / LOCALAPPDATA) resolved to an absolute path",
        }),
      ),
    log: (fields) => writeLine(formatEvent(fields)),
  });
  const identities = createIdentityProviders({
    secrets,
    createCredential,
    register: REDACTOR.register,
    warn: writeLine,
  });
  const makeExecutor = createExecutor ?? createTediousExecutor;
  const sinks = createSinkRegistry({
    projectDir: resolvedProjectDir,
    clock,
    redact: REDACTOR.redact,
    protect,
    writeLine,
  });

  let registry;
  let generations;
  let executors = [];
  let startConfig;
  let stats;

  const closeAll = (list) => Promise.all(list.map((executor) => executor?.close?.()));
  const onLoginFailure = ({ environment, role }) => {
    const binding = generations?.peek().environments.get(environment)?.binding;
    const auth = role === "write" ? binding?.write?.auth : binding?.auth;
    return (
      auth !== undefined &&
      Boolean(identities[auth.type]?.invalidate?.(environment, auth, { role }))
    );
  };
  const serve = (bound, { config }) => {
    registry ??= createPoolRegistry({
      driver: conforming("driver", driver),
      clock: conforming("clock", clock),
      limits: processLimits(config),
      onLoginFailure,
      log: (fields) => writeLine(formatEvent(fields)),
    });
    const options = { registry, driverAdapter: driver, clock, identities, log: writeLine };
    startConfig ??= config;
    stats = sinks.statsFor(config);
    const audit = sinks.auditFor(config);
    const served = new Map();
    const made = [];
    for (const [name, binding] of bound) {
      const executor = makeExecutor(binding, { ...options, role: "read" });
      const writeExecutor = binding.write
        ? makeExecutor({ ...binding, auth: binding.write.auth }, { ...options, role: "write" })
        : undefined;
      made.push(executor, writeExecutor);
      served.set(name, {
        binding,
        executor,
        writeExecutor,
        ...(audit === undefined ? {} : { audit }),
      });
    }
    const replaced = executors;
    executors = made;
    void closeAll(replaced).catch((error) =>
      writeLine(formatEvent({ event: "executor-close-failed", error })),
    );
    return served;
  };
  const retire = ({ environment, role, auth, removed }) => {
    void registry
      ?.retire(environment, role, { replace: !removed })
      ?.catch?.((error) =>
        writeLine(formatEvent({ event: "retire-failed", environment, role, error })),
      );
    identities[auth.type]?.invalidate?.(environment, auth, { role });
  };

  const stateDir = resolveStateDir({ stateDir: launch.stateDir, env });
  generations = createConfigGenerations({
    source:
      configSource ?? createFileConfigSource(launch.configPath, { projectDir: resolvedProjectDir }),
    parse: parseConfigBytes,
    launch,
    serve,
    retire,
    clock,
    resolveRoot: resolveProjectRoot,
    log: writeLine,
    publish: stateDir === undefined ? undefined : (state) => writeReloadState(stateDir, state),
  });
  const initial = generations.peek();
  if (initial.failure !== undefined) writeLine(`sql-server: ${initial.failure}`);
  const startAudit = startConfig === undefined ? undefined : sinks.auditFor(startConfig);
  const scanned = Promise.all([
    reportUnresolved(startAudit, writeLine),
    pruneBeforeImagesOnStart(startAudit, writeLine),
  ]);
  const toolRegistry = registryFor(launch, startConfig, writeLine);
  const skills = loadSkillCatalog(fileURLToPath(new URL("../skills/", import.meta.url)), {
    log: writeLine,
    logPrefix: "sql-server",
    exclude: ["setup"],
  });
  const server = createMcpServer({
    registry: toolRegistry,
    state: generations,
    serverInfo: { name: "sql-server", version },
    log: writeLine,
    clock,
    skills,
    stats: { record: (fields) => stats?.record(fields) },
    fence: (roots) => projectInsideRoots(resolvedProjectDir, roots),
  });
  try {
    await serveStdio(server, {
      input,
      output,
      redact: REDACTOR.redact,
      redactValues: REDACTOR.redactValues,
    });
  } finally {
    generations.close();
    await scanned;
    await closeAll(executors);
    await registry?.close();
    await secrets.close();
    await sinks.closeStats();
  }
  return 0;
}

async function reportUnresolved(audit, writeLine) {
  if (audit?.unresolved === undefined) return;
  try {
    const { records, corruptLines } = await audit.unresolved();
    for (const { environment, id, time } of records) {
      writeLine(formatEvent({ event: "audit-unresolved", environment, id, time }));
    }
    if (corruptLines > 0) {
      writeLine(formatEvent({ event: "audit-corrupt-lines", count: corruptLines }));
    }
  } catch (error) {
    writeLine(formatEvent({ event: "audit-scan-failed", error }));
  }
}

async function pruneBeforeImagesOnStart(audit, writeLine) {
  if (audit?.pruneBeforeImages === undefined) return;
  try {
    const { removed } = await audit.pruneBeforeImages();
    if (removed > 0) writeLine(formatEvent({ event: "audit-before-images-pruned", removed }));
  } catch (error) {
    writeLine(formatEvent({ event: "audit-before-image-prune-failed", error }));
  }
}

function isDirectEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntry()) {
  const exitOn = (event) => (error) => {
    process.stderr.write(`${fatalLine(event, error)}\n`);
    process.exit(1);
  };
  process.on("uncaughtException", exitOn("uncaught-exception"));
  process.on("unhandledRejection", exitOn("unhandled-rejection"));
  process.exitCode = await main();
}
