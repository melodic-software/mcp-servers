#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  createRegistrar,
  HARNESS_IDS,
  RegistrarError,
} from "@melodic-software/harness-registrar";

import { loadConfig, projectDirOf, resolveStateDir } from "#src/adapters/config/file.mjs";
import { ConfigError } from "#src/kernel/config/model.mjs";
import { approvalOptOutProblems } from "#src/kernel/config/registration.mjs";

import { formatRegistrationPlan, registrationDescriptor } from "./launch-command.mjs";

export { HARNESS_IDS };

/** How long one spawned probe call may run. */
export const SPAWN_TIMEOUT_MS = 60_000;

/** @returns {(file: string, args: string[], options?: { cwd?: string }) => { status: number | null, stdout: string, stderr: string, error?: Error }} */
export function spawnRunner(spawn = spawnSync, timeoutMs = SPAWN_TIMEOUT_MS) {
  return (file, args, { cwd } = {}) => {
    const { status, stdout, stderr, error } = spawn(file, args, {
      cwd,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      timeout: timeoutMs,
    });
    return { status, stdout, stderr, error };
  };
}

/** Where Claude Code keeps .claude.json: CLAUDE_CONFIG_DIR when set, else the home directory. */
export const claudeConfigFile = (env = process.env) =>
  join(env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");

const readJsonOrUndefined = (path, readFile) => {
  let text;
  try {
    text = readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ConfigError(`${path} does not parse as JSON`);
  }
};

const samePath = (a, b, platform) => {
  const norm = (path) => resolve(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

/**
 * Stored Claude Code registration entries read directly from disk (no subprocess spawn).
 */
export function readRegistrations({
  name,
  projectDir,
  env = process.env,
  platform = process.platform,
  readFile = readFileSync,
}) {
  const file = claudeConfigFile(env);
  const state = readJsonOrUndefined(file, readFile) ?? {};
  const projectKey = Object.keys(state.projects ?? {}).find((key) =>
    samePath(key, projectDir, platform),
  );
  const mcpJson = readJsonOrUndefined(join(projectDir, ".mcp.json"), readFile) ?? {};
  const pick = (servers) => (servers && Object.hasOwn(servers, name) ? servers[name] : undefined);
  const found = {
    user: pick(state.mcpServers),
    local: projectKey === undefined ? undefined : pick(state.projects[projectKey].mcpServers),
    project: pick(mcpJson.mcpServers),
  };
  return {
    file,
    ...Object.fromEntries(Object.entries(found).filter(([, entry]) => entry !== undefined)),
  };
}

/**
 * Every stored Claude Code registration entry across user, local, and project scopes.
 */
export function storedEntries({ projectDir, env = process.env, readFile = readFileSync }) {
  const file = claudeConfigFile(env);
  const state = readJsonOrUndefined(file, readFile) ?? {};
  const mcpJson = join(projectDir, ".mcp.json");
  const listed = (where, servers) =>
    Object.entries(servers && typeof servers === "object" ? servers : {}).map(([name, entry]) => ({
      where,
      name,
      entry,
    }));
  return [
    ...listed(`user scope in ${file}`, state.mcpServers),
    ...Object.entries(state.projects ?? {}).flatMap(([project, settings]) =>
      listed(`local scope for ${project} in ${file}`, settings?.mcpServers),
    ),
    ...listed(
      `project scope in ${mcpJson}`,
      readJsonOrUndefined(mcpJson, readFile)?.mcpServers,
    ),
  ];
}

const refsOf = (auth) => (auth?.type === "sql-login" ? [auth.user, auth.password] : []);

/** The variables the server reads for these environments' read and write principals, in first-seen order. */
export function forwardedNames(config, environments) {
  const names = [];
  for (const name of environments) {
    const entry = config.environments[name];
    if (entry === undefined) continue;
    for (const ref of [...refsOf(entry.auth), ...refsOf(entry.write?.auth)]) {
      for (const variable of Array.isArray(ref?.command) ? (ref.allowedEnv ?? []) : [ref?.env]) {
        if (typeof variable === "string" && !names.includes(variable)) names.push(variable);
      }
    }
  }
  return names;
}

const takesWrites = (entry) =>
  (entry.write !== undefined && entry.write.mode !== "off") ||
  (entry.scripts?.mode !== undefined && entry.scripts.mode !== "off");

/**
 * Builds a sql-server `ServerDescriptor` from a loaded config and registration choices,
 * computing `writeEnabled` and `localWriteOnly` per ADR 0002 / ADR 0086 Amendment E.
 */
export function descriptorFromConfig({
  config,
  configPath,
  stateDir,
  projectDir,
  name = "sql-server",
  environments,
  write,
  approvalOptOut = false,
  nodePath = process.execPath,
  entryPath,
  forwardEnv = true,
}) {
  const allowed = environments?.length ? [...environments] : Object.keys(config.environments);
  const missing = allowed.find((environment) => !Object.hasOwn(config.environments, environment));
  if (missing !== undefined) {
    return { ok: false, reason: `environment ${missing} is not in the config` };
  }
  const writeEnabled =
    write === undefined ? allowed.some((environment) => takesWrites(config.environments[environment])) : Boolean(write);
  const localWriteOnly =
    writeEnabled &&
    allowed.every((environment) => {
      const entry = config.environments[environment];
      return !takesWrites(entry) || entry.local === true;
    });
  const notes = [];
  let optOut = false;
  if (approvalOptOut) {
    const problems = approvalOptOutProblems(config, allowed, { write: writeEnabled });
    if (problems.length === 0) optOut = true;
    else notes.push(...problems.map((problem) => `--no-approval left out: ${problem}`));
  }
  const envNames = forwardEnv ? forwardedNames(config, allowed) : [];
  const built = registrationDescriptor({
    name,
    envNames,
    nodePath,
    ...(entryPath === undefined ? {} : { entryPath }),
    configPath: resolve(configPath),
    ...(stateDir === undefined ? {} : { stateDir }),
    ...(projectDir === undefined ? {} : { projectDir }),
    environments: allowed,
    write: writeEnabled,
    localWriteOnly,
    approvalOptOut: optOut,
  });
  if (!built.ok) return built;
  return {
    ok: true,
    descriptor: built.descriptor,
    environments: allowed,
    write: writeEnabled,
    localWriteOnly,
    approvalOptOut: optOut,
    envNames,
    notes,
  };
}

function assertSafeScope(harness, scope) {
  if (harness === "claude-code" && scope === "project") {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Refusing project scope for sql-server: project .mcp.json lives inside the repository that agents can edit. Use user or local scope.",
    );
  }
}

function buildRegisterOptions({
  scope,
  mode,
  wrapper,
  dryRun,
  unsafeAllowUnverifiedWrite,
  configPath,
  pluginDir,
  disabled,
}) {
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(mode === undefined ? {} : { mode }),
    ...(wrapper === undefined || wrapper.length === 0 ? {} : { wrapper }),
    ...(dryRun ? { dryRun: true } : {}),
    ...(unsafeAllowUnverifiedWrite ? { unsafeAllowUnverifiedWrite: true } : {}),
    ...(configPath === undefined ? {} : { configPath }),
    ...(pluginDir === undefined ? {} : { pluginDir }),
    ...(disabled ? { disabled: true } : {}),
  };
}

/**
 * Plans a multi-harness registration via `@melodic-software/harness-registrar`.
 */
export async function planRegistration({
  harness = "claude-code",
  descriptor,
  registrar = createRegistrar(),
  ...options
}) {
  assertSafeScope(harness, options.scope);
  return registrar.plan(harness, descriptor, buildRegisterOptions(options));
}

/**
 * Applies a multi-harness registration via `@melodic-software/harness-registrar`, enforcing
 * ADR 0002 cross-harness write safety (refusing remote `--write` on non-Claude harnesses unless
 * `unsafeAllowUnverifiedWrite: true`).
 */
export async function applyRegistration({
  harness = "claude-code",
  descriptor,
  registrar = createRegistrar(),
  ...options
}) {
  assertSafeScope(harness, options.scope);
  return registrar.apply(harness, descriptor, buildRegisterOptions(options));
}

/**
 * Removes (or plans removal of) a registration via `@melodic-software/harness-registrar`.
 */
export async function removeRegistration({
  harness = "claude-code",
  name = "sql-server",
  scope,
  mode,
  configPath,
  pluginDir,
  dryRun = false,
  registrar = createRegistrar(),
}) {
  const options = {
    ...(scope === undefined ? {} : { scope }),
    ...(mode === undefined ? {} : { mode }),
    ...(configPath === undefined ? {} : { configPath }),
    ...(pluginDir === undefined ? {} : { pluginDir }),
    ...(dryRun ? { dryRun: true } : {}),
  };
  return dryRun
    ? { plan: await registrar.planRemove(harness, name, options), applied: false }
    : registrar.remove(harness, name, options);
}

const HELP_TEXT = `Usage:
  register.mjs register --config <path> [--harness <claude-code|codex|antigravity|json>]
    [--environment <name>...] [--name <name>] [--write] [--no-approval]
    [--state-dir <abs-path>] [--project-dir <abs-path>]
    [--scope <user|local>] [--mode <plugin|global>]
    [--wrapper <cmd...>] [--no-env-forward]
    [--config-path <path>] [--plugin-dir <dir>] [--disabled]
    [--dry-run] [--unsafe-allow-unverified-write]

  register.mjs remove --harness <claude-code|codex|antigravity|json> [--name <name>]
    [--scope <user|local>] [--mode <plugin|global>]
    [--config-path <path>] [--plugin-dir <dir>] [--dry-run]
`;

function parseWrapperTokens(raw) {
  if (raw === undefined || raw.length === 0) return undefined;
  if (raw.length === 1) {
    const single = raw[0]?.trim() ?? "";
    return single === "" ? undefined : single.split(/\s+/);
  }
  return raw;
}

/**
 * Standalone multi-harness registration CLI for `@melodic-software/sql-server-mcp`.
 */
export async function runRegisterCli(argv, io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const registrar = io.registrar ?? createRegistrar();

  const [first, ...rest] = argv;
  if (first === undefined || first === "--help" || first === "-h" || first === "help") {
    stdout(HELP_TEXT);
    return 0;
  }
  const subcommand = first === "register" || first === "remove" ? first : "register";
  const flagArgs = first === "register" || first === "remove" ? rest : argv;

  let values;
  try {
    ({ values } = parseArgs({
      args: flagArgs,
      options: {
        harness: { type: "string" },
        config: { type: "string" },
        environment: { type: "string", multiple: true },
        name: { type: "string" },
        write: { type: "boolean" },
        "no-approval": { type: "boolean" },
        "state-dir": { type: "string" },
        "project-dir": { type: "string" },
        scope: { type: "string" },
        mode: { type: "string" },
        wrapper: { type: "string", multiple: true },
        "no-env-forward": { type: "boolean" },
        "config-path": { type: "string" },
        "plugin-dir": { type: "string" },
        disabled: { type: "boolean" },
        "dry-run": { type: "boolean" },
        "unsafe-allow-unverified-write": { type: "boolean" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    stderr(`register: ${error instanceof Error ? error.message : String(error)}\n${HELP_TEXT}`);
    return 2;
  }

  const harness = values.harness ?? "claude-code";
  const name = values.name ?? "sql-server";

  try {
    if (subcommand === "remove") {
      const result = await removeRegistration({
        harness,
        name,
        scope: values.scope,
        mode: values.mode,
        configPath: values["config-path"],
        pluginDir: values["plugin-dir"],
        dryRun: Boolean(values["dry-run"]),
        registrar,
      });
      if (values["dry-run"]) {
        stdout(formatRegistrationPlan(result.plan, { platform }));
        return 0;
      }
      for (const note of result.plan.notes) stderr(`NOTE: ${note}\n`);
      if (result.output !== undefined) stdout(result.output);
      return 0;
    }

    if (!values.config) {
      stderr(`register: --config is required\n${HELP_TEXT}`);
      return 2;
    }
    const projectDir = io.projectDir ?? projectDirOf(values["project-dir"]);
    const config = loadConfig(values.config, { projectDir });
    const stateDir = values["state-dir"] ?? resolveStateDir({ env, platform });
    const built = descriptorFromConfig({
      config,
      configPath: values.config,
      stateDir,
      projectDir: values["project-dir"],
      name,
      environments: values.environment,
      write: values.write === undefined ? false : Boolean(values.write),
      approvalOptOut: Boolean(values["no-approval"]),
      forwardEnv: !values["no-env-forward"],
    });
    if (!built.ok) {
      stderr(`register: ${built.reason}\n`);
      return 1;
    }
    for (const note of built.notes) stderr(`NOTE: ${note}\n`);

    const wrapper = parseWrapperTokens(values.wrapper);
    if (values["dry-run"]) {
      const plan = await planRegistration({
        harness,
        descriptor: built.descriptor,
        scope: values.scope,
        mode: values.mode,
        wrapper,
        configPath: values["config-path"],
        pluginDir: values["plugin-dir"],
        disabled: Boolean(values.disabled),
        unsafeAllowUnverifiedWrite: Boolean(values["unsafe-allow-unverified-write"]),
        registrar,
      });
      stdout(formatRegistrationPlan(plan, { platform }));
      return plan.blockedReason === undefined ? 0 : 1;
    }

    const result = await applyRegistration({
      harness,
      descriptor: built.descriptor,
      scope: values.scope,
      mode: values.mode,
      wrapper,
      configPath: values["config-path"],
      pluginDir: values["plugin-dir"],
      disabled: Boolean(values.disabled),
      unsafeAllowUnverifiedWrite: Boolean(values["unsafe-allow-unverified-write"]),
      registrar,
    });
    for (const warning of result.plan.warnings) stderr(`WARNING: ${warning}\n`);
    for (const note of result.plan.notes) stderr(`NOTE: ${note}\n`);
    if (result.output !== undefined) stdout(result.output);
    return 0;
  } catch (error) {
    if (error instanceof ConfigError || error instanceof RegistrarError) {
      stderr(`register: ${error.message}\n`);
      return 1;
    }
    throw error;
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
  process.exitCode = await runRegisterCli(process.argv.slice(2));
}
