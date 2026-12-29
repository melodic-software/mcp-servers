#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { createRegistrar, RegistrarError } from "@melodic-software/harness-registrar";

import { AUDIT_HOME, createJsonlAuditSink } from "#src/adapters/audit/jsonl.mjs";
import {
  loadConfig,
  projectDirOf,
  RELOAD_STATE_FILE,
  resolveProjectRoot,
  resolveStateDir,
} from "#src/adapters/config/file.mjs";
import { describeCommandRef } from "#src/adapters/secret/command.mjs";
import { createEnvSecretProvider } from "#src/adapters/secret/env.mjs";
import { createWindowsAcl } from "#src/adapters/secret/windows-acl.mjs";
import { STATS_HOME } from "#src/adapters/stats/jsonl.mjs";
import { SECRET_CACHE_ACL_TIMEOUT_MS } from "#src/kernel/config/defaults.mjs";
import { describeEnvironment } from "#src/kernel/config/describe.mjs";
import { mergeDefaults } from "#src/kernel/config/merge.mjs";
import { ConfigError } from "#src/kernel/config/model.mjs";
import { bindRegistration } from "#src/kernel/config/registration.mjs";
import { resolveFences } from "#src/kernel/policy/project-fence.mjs";

import {
  applyRequest,
  configText,
  diffLines,
  handEditLine,
  namesConfig,
  nextConfig,
  parseText,
  previousConfigPath,
  widens,
  writeConfig,
} from "./config-actions.mjs";
import { connectRows } from "./connect.mjs";
import { formatRegistrationPlan } from "./launch-command.mjs";
import { nodeRow, nodeVersionOf } from "./node-row.mjs";
import {
  applyRegistration,
  descriptorFromConfig,
  isDirectEntry,
  parseWrapperTokens,
  planRegistration,
  secretRefsOf,
  spawnRunner,
} from "./register.mjs";

const USAGE = [
  "usage: check-setup.mjs <action> --config <path> [options]",
  "actions:",
  "  init                 write a first config from --proposed <file> (--yes) and print the registration plan",
  "  register             plan or apply (--yes) a registration for --harness <claude-code|codex|antigravity|json>",
  "  add-environment      <name> --entry <json>; goes through apply_config when a registration names the config",
  "  edit-environment     <name> --entry <json>; as add-environment",
  "  remove-environment   <name>; as add-environment",
  "  check                one row per item; --connect signs in and reads grants; --strict also fails on WARN; --effective prints merged settings; changes nothing",
  "  status               JSON lines: config, project fence, pending widening, registration, audit and stats counts; changes nothing",
  "  diff                 the change from the config to --proposed <file>, or from <config>.previous; writes nothing",
  "  apply                the apply_config arguments for --proposed <file>; writes nothing",
  "  rollback             restore <config>.previous the same way a config change goes in",
  "  resolve-pending      <pendingId> --outcome committed|not-committed --yes; appends one audit line",
  "options: --harness <claude-code|codex|antigravity|json> (default claude-code) --scope <user|local> --mode <plugin|global>",
  "         --wrapper <cmd...> --plugin-dir <dir> --config-path <path> --disabled --unsafe-allow-unverified-write",
  "         --state-dir <dir> --project-dir <dir> --environment <name> (repeatable) --name <registration> (default sql-server)",
  "         --write --no-approval --yes --connect --effective --strict --entry <json> --proposed <file> --outcome <outcome>",
].join("\n");
const OPTIONS = {
  config: { type: "string" },
  environment: { type: "string", multiple: true },
  "state-dir": { type: "string" },
  "project-dir": { type: "string" },
  name: { type: "string" },
  harness: { type: "string" },
  scope: { type: "string" },
  mode: { type: "string" },
  wrapper: { type: "string", multiple: true },
  "config-path": { type: "string" },
  "plugin-dir": { type: "string" },
  disabled: { type: "boolean" },
  "unsafe-allow-unverified-write": { type: "boolean" },
  entry: { type: "string" },
  proposed: { type: "string" },
  outcome: { type: "string" },
  write: { type: "boolean" },
  "no-approval": { type: "boolean" },
  yes: { type: "boolean" },
  connect: { type: "boolean" },
  effective: { type: "boolean" },
  strict: { type: "boolean" },
  help: { type: "boolean" },
};
const TRANSIENT_NODE = /[\\/]fnm_multishells[\\/]/;

const formatRow = ({ status, item, detail }) => `${status.padEnd(4)}  ${item}: ${detail}`;
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function secretRows(name, role, auth, env) {
  if (auth?.type !== "sql-login") {
    return [
      {
        status: "INFO",
        item: `secrets ${name} ${role}`,
        detail: `${auth?.type} signs in without a stored secret`,
      },
    ];
  }
  return ["user", "password"].map((field) => {
    const ref = auth[field];
    if (Array.isArray(ref?.command)) {
      const described = describeCommandRef(ref);
      return {
        status: "INFO",
        item: `secrets ${name} ${role}`,
        detail: `${field}: command ${ref.command[0]} with ${described.argumentCount} argument(s)${described.cacheLastKnownGood ? ", last-known-good cache requested (on only when the server has a state dir)" : ""}`,
      };
    }
    const { variable } = createEnvSecretProvider(env).describe(ref);
    const set = typeof env[variable] === "string" && env[variable] !== "";
    return {
      status: "INFO",
      item: `secrets ${name} ${role}`,
      detail: `${field}: env ${variable}, ${set ? "set" : "not set"} in this shell`,
    };
  });
}

function pendingWideningRow(stateDir) {
  if (stateDir === undefined) {
    return { status: "INFO", item: "pending widening", detail: "unknown (no state dir)" };
  }
  const file = join(stateDir, RELOAD_STATE_FILE);
  if (!existsSync(file)) return { status: "PASS", item: "pending widening", detail: "none held" };
  try {
    const { pending = [], closed = [], since } = readJson(file);
    if (pending.length === 0 && closed.length === 0) {
      return { status: "PASS", item: "pending widening", detail: "none held" };
    }
    const parts = [
      ...(pending.length === 0
        ? []
        : [`${pending.join(", ")} held since ${since}; they apply at the next server start`]),
      ...(closed.length === 0
        ? []
        : [
            `environment ${closed.join(", ")} closed since ${since}; the next server start serves it again`,
          ]),
    ];
    return { status: "WARN", item: "pending widening", detail: parts.join("; ") };
  } catch {
    return { status: "WARN", item: "pending widening", detail: `${file} does not parse` };
  }
}

const isFile = (path) =>
  isAbsolute(path) && Boolean(statSync(path, { throwIfNoEntry: false })?.isFile());

function collectCommandRefPaths(entry, add) {
  for (const ref of secretRefsOf(entry)) {
    if (!Array.isArray(ref?.command)) continue;
    add("command argv[0]", ref.command[0]);
    for (const argument of ref.command.slice(1)) {
      if (isFile(argument)) add("command argument", argument);
    }
  }
}

export function domainProtectedPaths({ configFile, config }) {
  const paths = [{ kind: "config", path: configFile }];
  const add = (kind, path) => {
    if (!paths.some((known) => known.path === path)) paths.push({ kind, path });
  };
  for (const entry of Object.values(config?.environments ?? {})) {
    collectCommandRefPaths(entry, add);
    const caFile = mergeDefaults(config.defaults, entry).connection?.caFile;
    if (typeof caFile === "string") add("connection.caFile", caFile);
  }
  if (typeof config?.audit?.dir === "string") add("audit.dir and its contents", config.audit.dir);
  return paths;
}

function registeredRuntimeRows({ name, entry, run }) {
  const rows = [];
  const nodePath = entry.command;
  if (typeof nodePath === "string" && !isAbsolute(nodePath)) {
    rows.push({
      status: "FAIL",
      item: "node",
      detail: `${nodePath} that ${name} runs is not an absolute path, so it resolves against the working directory; re-register with an absolute node path`,
    });
  } else if (typeof nodePath !== "string" || !existsSync(nodePath)) {
    rows.push({
      status: "FAIL",
      item: "node",
      detail: `${nodePath} that ${name} runs is missing; re-register with a node that exists`,
    });
  } else {
    const version = nodeVersionOf(nodePath, { run });
    rows.push(
      version.ok
        ? nodeRow({ execPath: nodePath, version: version.version })
        : { status: "FAIL", item: "node", detail: version.reason },
    );
    if (TRANSIENT_NODE.test(nodePath)) {
      rows.push({
        status: "WARN",
        item: "node",
        detail: `${nodePath} is a per-shell version-manager link that goes away with its shell`,
      });
    }
  }
  const entryScript = entry.args?.[0];
  if (typeof entryScript !== "string" || !existsSync(entryScript)) {
    rows.push({
      status: "FAIL",
      item: `registration ${name} server`,
      detail: `${entryScript} is missing; re-register the server`,
    });
  }
  return rows;
}

async function registrationRows({ name, configPath, projectDir, env, platform, run, adapter }) {
  if (typeof adapter?.inspectRegistrations !== "function") {
    return [nodeRow()];
  }
  const rows = [];
  let found;
  try {
    found = await adapter.inspectRegistrations({ name, projectDir, env, platform });
  } catch (error) {
    if (error instanceof RegistrarError && error.code === "INVALID_CONFIG_FILE") {
      return [{ status: "FAIL", item: `registration ${name}`, detail: error.message }];
    }
    throw error;
  }
  for (const scope of ["local", "project"].filter((s) => found.byScope[s])) {
    rows.push({
      status: "WARN",
      item: `registration ${name}`,
      detail: `an entry at ${scope} scope in ${projectDir} shadows the user entry there`,
    });
  }
  const entry = found.byScope.user;
  if (entry === undefined) {
    rows.push(
      {
        status: "INFO",
        item: `registration ${name}`,
        detail: `no user entry in ${found.configFile}; run register --harness <harness> to create one`,
      },
      nodeRow(),
    );
    return rows;
  }
  rows.push(
    namesConfig(entry, configPath, platform)
      ? {
          status: "PASS",
          item: `registration ${name}`,
          detail: `user entry in ${found.configFile} names this config`,
        }
      : {
          status: "INFO",
          item: `registration ${name}`,
          detail: `user entry in ${found.configFile} names another config`,
        },
    ...registeredRuntimeRows({ name, entry, run }),
  );
  return rows;
}

async function auditRows(config) {
  const dir = config?.audit?.dir;
  if (typeof dir !== "string") return [];
  try {
    const { records, corruptLines } = await createJsonlAuditSink({
      dir,
      pid: process.pid,
      now: Date.now,
    }).unresolved();
    const rows = records.map(({ environment, id, time }) => ({
      status: "FAIL",
      item: "audit unresolved",
      detail: `${environment} ${id} sent ${time} has no outcome; resolve-pending ${id} --outcome committed|not-committed once you know`,
    }));
    if (corruptLines)
      rows.push({ status: "WARN", item: "audit", detail: `${corruptLines} line(s) do not parse` });
    return rows.length
      ? rows
      : [{ status: "PASS", item: "audit", detail: `no unresolved pending record in ${dir}` }];
  } catch (error) {
    return [{ status: "FAIL", item: "audit", detail: error.message }];
  }
}

function bindingRows(name, binding) {
  const port = binding.port === undefined ? "" : `:${binding.port}`;
  const rows = [
    {
      status: "PASS",
      item: `environment ${name}`,
      detail: `${binding.server}${port}, databases ${binding.databases.join(", ")}, ${binding.readMode}`,
    },
  ];
  if (binding.readMode === "filtered-admin" && !binding.local) {
    rows.push({
      status: "WARN",
      item: `environment ${name}`,
      detail:
        "filtered-admin on a remote server: the reject list, not the login, keeps reads read-only",
    });
  }
  return rows;
}

const expectText = (expect) =>
  expect
    ? Object.entries(expect)
        .map(([key, value]) => `${key} ${value}`)
        .join(", ")
    : "not set";

function writeRows(name, { write, scripts, expect }) {
  if (write === undefined && scripts === undefined) return [];
  const mode = write?.mode ?? "(not set: legacy write block)";
  return [
    {
      status: "INFO",
      item: `write ${name}`,
      detail: `write.mode ${mode}, scripts.mode ${scripts?.mode ?? "off"}, expect ${expectText(expect)}`,
    },
  ];
}

const projectRootRows = (name, roots) =>
  roots.flatMap((root, index) =>
    Object.is(resolveProjectRoot(root)?.real, false)
      ? [
          {
            status: "WARN",
            item: `allowedProjectRoots ${name}`,
            detail: `root ${index + 1}, ${root}, does not resolve now; the server compares it by its text until it does`,
          },
        ]
      : [],
  );

function environmentRows(config, names, env) {
  return names.flatMap((name) => {
    let binding;
    try {
      binding = bindRegistration(config, name);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return [{ status: "FAIL", item: `environment ${name}`, detail: error.message }];
    }
    const entry = config.environments[name];
    return [
      ...bindingRows(name, binding),
      ...writeRows(name, entry),
      ...projectRootRows(name, entry.allowedProjectRoots ?? config.allowedProjectRoots ?? []),
      ...secretRows(name, "read", entry.auth, env),
      ...(entry.write?.auth ? secretRows(name, "write", entry.write.auth, env) : []),
    ];
  });
}

async function checkSetup({
  configPath,
  environments,
  stateDir,
  name = "sql-server",
  harness = "claude-code",
  connect = false,
  env = process.env,
  projectDir = projectDirOf(),
  platform = process.platform,
  run = spawnRunner(),
  registrar = createRegistrar(),
  connectRows: connectWith = connectRows,
}) {
  const adapter = registrar.getAdapter(harness);
  const rows = [];
  rows.push(
    ...(await registrationRows({ name, configPath, projectDir, env, platform, run, adapter })),
  );
  let config;
  try {
    config = loadConfig(configPath, { projectDir });
    rows.push({
      status: "PASS",
      item: "config",
      detail: `${resolve(configPath)} matches config.v1.schema.json and holds no literal credential`,
    });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    rows.push({ status: "FAIL", item: "config", detail: error.message });
  }
  rows.push(pendingWideningRow(stateDir));
  if (config !== undefined) {
    const names = environments?.length ? environments : Object.keys(config.environments);
    rows.push(...environmentRows(config, names, env), ...(await auditRows(config)));
    if (connect) rows.push(...(await connectWith({ config, environments: names, env })));
  }
  if (typeof adapter.auditHardening === "function") {
    const paths = domainProtectedPaths({ configFile: resolve(configPath), config });
    rows.push(
      ...(await adapter.auditHardening({
        paths,
        configFile: configPath,
        projectDir,
        env,
        platform,
      })),
    );
  }
  return rows;
}

function effectiveLines({ configPath, environments, projectDir }) {
  let config;
  try {
    config = loadConfig(configPath, { projectDir });
  } catch (error) {
    if (error instanceof ConfigError) return [];
    throw error;
  }
  const names = environments?.length ? environments : Object.keys(config.environments);
  return names.map((name) => {
    let described;
    try {
      const binding = bindRegistration(config, name, {
        write: config.environments[name]?.write !== undefined,
      });
      const base = describeEnvironment(binding);
      described = {
        ...base,
        server: binding.server,
        port: binding.port ?? null,
        write: {
          ...base.write,
          confirmAbove: binding.write?.confirmAbove ?? null,
          previewTokenLifetimeMs: binding.write?.previewTokenLifetimeMs ?? null,
        },
        acceptedClients:
          binding.acceptedClients === undefined ? null : [...binding.acceptedClients],
        audit:
          binding.audit === undefined
            ? null
            : {
                keepText: binding.audit.keepText,
                scriptsKeepText: binding.audit.scripts?.keepText ?? null,
              },
      };
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      described = { environment: name, error: error.message };
    }
    return `EFFECTIVE  ${name}: ${JSON.stringify(described)}`;
  });
}

async function registrationStatusLine({ adapter, name, configPath, projectDir, env, platform }) {
  if (typeof adapter.inspectRegistrations !== "function") return undefined;
  try {
    const entry = (await adapter.inspectRegistrations({ name, projectDir, env, platform })).byScope
      .user;
    return {
      kind: "registration",
      name,
      present: entry !== undefined,
      namesConfig: namesConfig(entry, configPath, platform),
    };
  } catch (error) {
    if (error instanceof RegistrarError && error.code === "INVALID_CONFIG_FILE") {
      return { kind: "registration", name, error: error.message };
    }
    throw error;
  }
}

function parsedLines(file) {
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    })
    .filter((record) => record !== null);
}

function countRecords(home, pattern, keyOf) {
  const counts = {};
  const files = existsSync(home) ? readdirSync(home).filter((name) => pattern.test(name)) : [];
  for (const record of files.flatMap((name) => parsedLines(join(home, name)))) {
    const key = keyOf(record);
    if (key !== undefined) counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

async function statusLines({
  configPath,
  stateDir,
  name,
  harness = "claude-code",
  projectDir,
  env,
  platform,
  registrar = createRegistrar(),
}) {
  const lines = [];
  const config = (() => {
    try {
      return loadConfig(configPath, { projectDir });
    } catch {
      return undefined;
    }
  })();
  lines.push({ kind: "config", path: resolve(configPath), valid: config !== undefined });
  for (const [environment, { count, unresolved }] of config === undefined
    ? []
    : resolveFences(config, resolveProjectRoot)) {
    lines.push({ kind: "project-fence", environment, roots: count, unresolved: [...unresolved] });
  }
  if (stateDir !== undefined) {
    const reload = join(stateDir, RELOAD_STATE_FILE);
    try {
      const held = existsSync(reload) ? readJson(reload) : {};
      lines.push({ kind: "pending-widening", keys: held.pending ?? [], closed: held.closed ?? [] });
    } catch {
      lines.push({ kind: "pending-widening", error: `${reload} does not parse` });
    }
  }
  const regLine = await registrationStatusLine({
    adapter: registrar.getAdapter(harness),
    name,
    configPath,
    projectDir,
    env,
    platform,
  });
  if (regLine !== undefined) lines.push(regLine);
  if (typeof config?.audit?.dir === "string") {
    lines.push({
      kind: "audit-outcomes",
      counts: countRecords(join(config.audit.dir, AUDIT_HOME), /^audit-.+\.jsonl$/, (r) =>
        r.type === "outcome" ? r.outcome : undefined,
      ),
    });
  }
  if (typeof config?.stats?.dir === "string") {
    lines.push({
      kind: "stats",
      counts: countRecords(join(config.stats.dir, STATS_HOME), /^stats-.+\.jsonl$/, (r) =>
        typeof r.tool === "string" ? `${r.tool} ${r.outcome}` : undefined,
      ),
    });
  }
  return lines;
}

const readText = (path, label) => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(`cannot read ${label} ${path}: ${error.code ?? error.message}`);
  }
};

async function collectStoredEntries(ctx) {
  const entries = [];
  for (const adapter of ctx.deps.registrar.listAdapters()) {
    if (typeof adapter.inspectRegistrations !== "function") continue;
    const inspected = await adapter.inspectRegistrations({
      projectDir: ctx.projectDir,
      env: ctx.env,
      platform: ctx.platform,
    });
    entries.push(...inspected.entries);
  }
  return entries;
}

async function changeConfig(ctx, text) {
  const { configPath, out } = ctx;
  const next = parseText(text, "the proposed config");
  const previous = existsSync(configPath)
    ? parseText(readText(configPath, "--config"), `--config ${configPath}`)
    : undefined;
  const lines = diffLines(previous, next);
  out(lines.length ? lines.join("\n") : "no change");
  const naming = (await collectStoredEntries(ctx)).filter(({ entry }) =>
    namesConfig(entry, configPath, ctx.platform),
  );
  if (naming.length > 0) {
    const which = naming.map(({ name, where }) => `${name} (${where})`).join(", ");
    if (!existsSync(configPath)) {
      throw new ConfigError(
        `${which} names ${configPath}, which does not exist; setup writes nothing. Restore the file or remove that registration first`,
      );
    }
    out(`A registration names this config (${which}), so setup writes nothing.`);
    if (widens(previous, next)) {
      out(handEditLine(configPath));
      return { written: false };
    }
    out("Call the apply_config tool with:");
    out(JSON.stringify(applyRequest(configPath, text)));
    return { written: false };
  }
  if (!ctx.yes) {
    out("Not written: show the change to the person, then rerun with --yes once they confirm it.");
    return { written: false };
  }
  const written = writeConfig({ configPath, text, projectDir: ctx.projectDir });
  if (!written.ok) throw new ConfigError(written.reason);
  out(
    `written: ${configPath}${written.kept ? `; the replaced text is kept in ${written.kept}` : ""}`,
  );
  return { written: true };
}

async function offerRegistration(ctx, config, { allowApply = false } = {}) {
  const { out } = ctx;
  const built = descriptorFromConfig({
    config,
    configPath: ctx.configPath,
    stateDir: ctx.stateDir,
    projectDir: ctx.explicitProjectDir,
    name: ctx.name,
    environments: ctx.environments,
    write: ctx.write,
    approvalOptOut: ctx.approvalOptOut,
  });
  if (!built.ok) throw new ConfigError(built.reason);
  for (const note of built.notes) out(note);
  if (TRANSIENT_NODE.test(built.descriptor.transport.command)) {
    out(
      `warning: ${built.descriptor.transport.command} is a per-shell link; rerun setup from a node that stays installed`,
    );
  }
  const regOptions = {
    harness: ctx.harness,
    descriptor: built.descriptor,
    scope: ctx.scope,
    mode: ctx.mode,
    wrapper: parseWrapperTokens(ctx.wrapper),
    configPath: ctx.harnessConfigPath,
    pluginDir: ctx.pluginDir,
    disabled: ctx.disabled,
    unsafeAllowUnverifiedWrite: ctx.unsafeAllowUnverifiedWrite,
    registrar: ctx.deps.registrar,
  };
  const plan = await planRegistration(regOptions);
  const blocked = plan.blockedReason !== undefined;
  if (blocked || !allowApply || !ctx.yes) {
    out(formatRegistrationPlan(plan, { platform: ctx.platform }).trimEnd());
    return blocked ? 1 : 0;
  }
  const result = await applyRegistration(regOptions);
  for (const warning of result.plan.warnings) out(`WARNING: ${warning}`);
  for (const note of result.plan.notes) out(`NOTE: ${note}`);
  if (result.output === undefined) out(`registered ${ctx.name} on ${ctx.harness}`);
  else out(result.output.trimEnd());
  return 0;
}

const ACTION = {
  async check(ctx) {
    const rows = await checkSetup({
      ...ctx,
      registrar: ctx.deps.registrar,
      connectRows: ctx.deps.connectRows,
    });
    for (const row of rows) ctx.out(formatRow(row));
    if (ctx.effective) for (const line of effectiveLines(ctx)) ctx.out(line);
    if (rows.some((r) => r.status === "FAIL")) return 1;
    return ctx.strict && rows.some((r) => r.status === "WARN") ? 1 : 0;
  },
  async status(ctx) {
    for (const line of await statusLines({ ...ctx, registrar: ctx.deps.registrar })) {
      ctx.out(JSON.stringify(line));
    }
    return 0;
  },
  diff(ctx) {
    const other = ctx.proposed ?? previousConfigPath(ctx.configPath);
    const lines = diffLines(
      parseText(readText(ctx.configPath, "--config"), `--config ${ctx.configPath}`),
      parseText(readText(other, "the proposed config"), other),
    );
    ctx.out(lines.length ? lines.join("\n") : "no change");
    return 0;
  },
  apply(ctx) {
    if (ctx.proposed === undefined) throw new ConfigError("apply needs --proposed <file>");
    const text = readText(ctx.proposed, "the proposed config");
    const next = parseText(text, ctx.proposed);
    const currentText = readText(ctx.configPath, "--config");
    let current;
    try {
      current = parseText(currentText, `--config ${ctx.configPath}`);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
    }
    if (current !== undefined && widens(current, next)) ctx.out(handEditLine(ctx.configPath));
    else ctx.out(JSON.stringify(applyRequest(ctx.configPath, text)));
    return 0;
  },
  async init(ctx) {
    if (!existsSync(ctx.configPath)) {
      if (ctx.proposed === undefined) {
        throw new ConfigError(
          `${ctx.configPath} does not exist; pass --proposed <file> with the first config`,
        );
      }
      if (!(await changeConfig(ctx, readText(ctx.proposed, "the proposed config"))).written) {
        return 0;
      }
    }
    const config = loadConfig(ctx.configPath, { projectDir: ctx.projectDir });
    return offerRegistration(ctx, config);
  },
  async register(ctx) {
    const config = loadConfig(ctx.configPath, { projectDir: ctx.projectDir });
    return offerRegistration(ctx, config, { allowApply: true });
  },
  "add-environment": (ctx) => environmentChange(ctx, "add-environment"),
  "edit-environment": (ctx) => environmentChange(ctx, "edit-environment"),
  "remove-environment": (ctx) => environmentChange(ctx, "remove-environment"),
  async rollback(ctx) {
    const previous = previousConfigPath(ctx.configPath);
    await changeConfig(ctx, readText(previous, "the previous config"));
    return 0;
  },
  async "resolve-pending"(ctx) {
    const [pendingId] = ctx.positionals;
    if (!pendingId || !["committed", "not-committed"].includes(ctx.outcome)) {
      throw new ConfigError("resolve-pending <pendingId> --outcome committed|not-committed --yes");
    }
    const config = loadConfig(ctx.configPath, { projectDir: ctx.projectDir });
    const dir = config.audit?.dir;
    if (typeof dir !== "string") throw new ConfigError("the config sets no audit.dir");
    const acl =
      ctx.platform === "win32"
        ? createWindowsAcl({ env: ctx.env, timeoutMs: SECRET_CACHE_ACL_TIMEOUT_MS })
        : undefined;
    const sink = createJsonlAuditSink({
      dir,
      pid: process.pid,
      now: Date.now,
      refuseInside: [ctx.projectDir],
      ...(acl ? { protectDirectory: acl.protectDirectory, protectFile: acl.protectFile } : {}),
    });
    const { records } = await sink.unresolved();
    if (!records.some((record) => record.id === pendingId)) {
      throw new ConfigError(`${pendingId} is not an unresolved pending record in ${dir}`);
    }
    if (!ctx.yes) {
      ctx.out(
        `Not recorded: rerun with --yes once the person confirms ${pendingId} ${ctx.outcome}.`,
      );
      return 0;
    }
    await sink.outcome({ pendingId, outcome: ctx.outcome });
    ctx.out(`recorded: ${pendingId} ${ctx.outcome}`);
    return 0;
  },
};

const NAMED_ACTIONS = new Set([
  "add-environment",
  "edit-environment",
  "remove-environment",
  "resolve-pending",
]);

async function environmentChange(ctx, action) {
  const [environment] = ctx.positionals;
  if (!environment) throw new ConfigError(`${action} <name>`);
  let entry;
  if (action !== "remove-environment") {
    try {
      entry = JSON.parse(ctx.entry ?? "");
    } catch {
      throw new ConfigError(`${action} needs --entry <json> holding the environment`);
    }
  }
  const current = parseText(readText(ctx.configPath, "--config"), `--config ${ctx.configPath}`);
  const text = configText(nextConfig(current, { action, environment, entry }));
  await changeConfig(ctx, text);
  const next = parseText(text, "the proposed config");
  const environments = ctx.environments?.length
    ? ctx.environments.filter((name) => name !== environment || action !== "remove-environment")
    : undefined;
  if (action === "add-environment" && environments && !environments.includes(environment)) {
    environments.push(environment);
  }
  if (environments?.length === 0) {
    ctx.out(
      `No registration plan: --environment names only ${environment}, which this change removes.`,
    );
    return 0;
  }
  return offerRegistration({ ...ctx, environments }, next);
}

function usageProblem(action, rest, values) {
  if (!Object.hasOwn(ACTION, action)) {
    return action === undefined ? "an action is required" : `unknown action ${action}`;
  }
  const stray = rest[NAMED_ACTIONS.has(action) ? 1 : 0];
  if (stray !== undefined) {
    return `unexpected argument ${stray}; quote a --wrapper command that holds spaces`;
  }
  if (!values.config) return "--config is required";
  return values["state-dir"] === "" ? "--state-dir is empty" : undefined;
}

function setupContext(values, positionals, { env, platform, projectDir, out, deps }) {
  return {
    configPath: values.config,
    environments: values.environment,
    stateDir: values["state-dir"] ?? resolveStateDir({ env, platform }),
    explicitProjectDir: values["project-dir"],
    name: values.name ?? "sql-server",
    harness: values.harness ?? "claude-code",
    scope: values.scope,
    mode: values.mode,
    wrapper: values.wrapper,
    harnessConfigPath: values["config-path"],
    pluginDir: values["plugin-dir"],
    disabled: Boolean(values.disabled),
    unsafeAllowUnverifiedWrite: Boolean(values["unsafe-allow-unverified-write"]),
    entry: values.entry,
    proposed: values.proposed,
    outcome: values.outcome,
    write: values.write,
    approvalOptOut: Boolean(values["no-approval"]),
    yes: Boolean(values.yes),
    connect: Boolean(values.connect),
    effective: Boolean(values.effective),
    strict: Boolean(values.strict),
    positionals,
    env,
    platform,
    projectDir: projectDir ?? projectDirOf(values["project-dir"]),
    out,
    deps,
    run: deps.run,
  };
}

export async function runSetup(argv, io = {}) {
  const out = io.out ?? ((line) => process.stdout.write(`${line}\n`));
  const err = io.err ?? ((line) => process.stderr.write(`${line}\n`));
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: OPTIONS,
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    err(`${error.message}\n${USAGE}`);
    return 2;
  }
  const [action, ...rest] = positionals;
  if (values.help || action === "help") {
    out(USAGE);
    return 0;
  }
  const problem = usageProblem(action, rest, values);
  if (problem !== undefined) {
    err(`${problem}\n${USAGE}`);
    return 2;
  }
  const ctx = setupContext(values, rest, {
    env: io.env ?? process.env,
    platform: io.platform ?? process.platform,
    projectDir: io.projectDir,
    out,
    deps: { run: spawnRunner(), registrar: createRegistrar(), connectRows, ...io.deps },
  });
  try {
    return await ACTION[action](ctx);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof RegistrarError) {
      err(error.message);
      return 1;
    }
    throw error;
  }
}

if (isDirectEntry(import.meta.url)) process.exitCode = await runSetup(process.argv.slice(2));
