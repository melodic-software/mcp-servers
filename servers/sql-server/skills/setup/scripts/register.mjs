#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createRegistrar, RegistrarError } from "@melodic-software/harness-registrar";

import { loadConfig, projectDirOf, resolveStateDir } from "#src/adapters/config/file.mjs";
import { ConfigError } from "#src/kernel/config/model.mjs";
import { approvalOptOutProblems } from "#src/kernel/config/registration.mjs";

import { formatRegistrationPlan, registrationDescriptor } from "./launch-command.mjs";

const SPAWN_TIMEOUT_MS = 60_000;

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

const refsOf = (auth) => (auth?.type === "sql-login" ? [auth.user, auth.password] : []);
export const secretRefsOf = (entry) => [...refsOf(entry.auth), ...refsOf(entry.write?.auth)];

const variablesOf = (ref) => (Array.isArray(ref?.command) ? (ref.allowedEnv ?? []) : [ref?.env]);

function forwardedNames(config, environments) {
  const variables = environments
    .map((name) => config.environments[name])
    .filter((entry) => entry !== undefined)
    .flatMap(secretRefsOf)
    .flatMap(variablesOf);
  return [...new Set(variables.filter((variable) => typeof variable === "string"))];
}

const takesWrites = (entry) =>
  (entry.write !== undefined && entry.write.mode !== "off") ||
  (entry.scripts?.mode !== undefined && entry.scripts.mode !== "off");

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
    write === undefined
      ? allowed.some((environment) => takesWrites(config.environments[environment]))
      : Boolean(write);
  const localWriteOnly =
    writeEnabled &&
    allowed.every((environment) => {
      const entry = config.environments[environment];
      return !takesWrites(entry) || Boolean(entry.local);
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
    entryPath,
    configPath: resolve(configPath),
    stateDir,
    projectDir,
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

function assertSafeScope(scope) {
  if (scope === "project") {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Refusing project scope for sql-server: project configuration lives inside the repository that agents can edit. Use user or local scope.",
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

export async function planRegistration({
  harness = "claude-code",
  descriptor,
  registrar = createRegistrar(),
  ...options
}) {
  assertSafeScope(options.scope);
  return registrar.plan(harness, descriptor, buildRegisterOptions(options));
}

export async function applyRegistration({
  harness = "claude-code",
  descriptor,
  registrar = createRegistrar(),
  ...options
}) {
  assertSafeScope(options.scope);
  return registrar.apply(harness, descriptor, buildRegisterOptions(options));
}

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
  const options = buildRegisterOptions({ scope, mode, configPath, pluginDir, dryRun });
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

export function parseWrapperTokens(raw) {
  if (raw === undefined || raw.length === 0) return undefined;
  if (raw.length === 1) {
    const single = raw[0]?.trim() ?? "";
    return single === "" ? undefined : single.split(/\s+/);
  }
  return raw;
}

const CLI_OPTIONS = {
  harness: { type: "string", default: "claude-code" },
  config: { type: "string" },
  environment: { type: "string", multiple: true },
  name: { type: "string", default: "sql-server" },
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
};

function printResult({ plan, output }, { stdout, stderr }) {
  for (const note of plan.notes) stderr(`NOTE: ${note}\n`);
  if (output !== undefined) stdout(output);
  return 0;
}

async function runRemove(values, io) {
  const result = await removeRegistration({
    harness: values.harness,
    name: values.name,
    scope: values.scope,
    mode: values.mode,
    configPath: values["config-path"],
    pluginDir: values["plugin-dir"],
    dryRun: Boolean(values["dry-run"]),
    registrar: io.registrar,
  });
  if (!values["dry-run"]) return printResult(result, io);
  io.stdout(formatRegistrationPlan(result.plan, io));
  return 0;
}

function descriptorFromFlags(values, { env, platform, projectDir }) {
  const config = loadConfig(values.config, {
    projectDir: projectDir ?? projectDirOf(values["project-dir"]),
  });
  return descriptorFromConfig({
    config,
    configPath: values.config,
    stateDir: values["state-dir"] ?? resolveStateDir({ env, platform }),
    projectDir: values["project-dir"],
    name: values.name,
    environments: values.environment,
    write: Boolean(values.write),
    approvalOptOut: Boolean(values["no-approval"]),
    forwardEnv: !values["no-env-forward"],
  });
}

async function runRegister(values, io) {
  if (!values.config) {
    io.stderr(`register: --config is required\n${HELP_TEXT}`);
    return 2;
  }
  const built = descriptorFromFlags(values, io);
  if (!built.ok) {
    io.stderr(`register: ${built.reason}\n`);
    return 1;
  }
  for (const note of built.notes) io.stderr(`NOTE: ${note}\n`);

  const options = {
    harness: values.harness,
    descriptor: built.descriptor,
    scope: values.scope,
    mode: values.mode,
    wrapper: parseWrapperTokens(values.wrapper),
    configPath: values["config-path"],
    pluginDir: values["plugin-dir"],
    disabled: Boolean(values.disabled),
    unsafeAllowUnverifiedWrite: Boolean(values["unsafe-allow-unverified-write"]),
    registrar: io.registrar,
  };
  if (values["dry-run"]) {
    const plan = await planRegistration(options);
    io.stdout(formatRegistrationPlan(plan, io));
    return plan.blockedReason === undefined ? 0 : 1;
  }
  const result = await applyRegistration(options);
  for (const warning of result.plan.warnings) io.stderr(`WARNING: ${warning}\n`);
  return printResult(result, io);
}

const HELP_WORDS = [undefined, "--help", "-h", "help"];
const SUBCOMMANDS = new Map([
  ["register", runRegister],
  ["remove", runRemove],
]);

function parseCommandLine(argv) {
  const [first, ...rest] = argv;
  const named = SUBCOMMANDS.has(first);
  const { values } = parseArgs({
    args: named ? rest : argv,
    options: CLI_OPTIONS,
    strict: true,
    allowPositionals: false,
  });
  return { values, run: SUBCOMMANDS.get(named ? first : "register") };
}

export async function runRegisterCli(argv, overrides = {}) {
  const io = {
    stdout: overrides.stdout ?? ((text) => process.stdout.write(text)),
    stderr: overrides.stderr ?? ((text) => process.stderr.write(text)),
    env: overrides.env ?? process.env,
    platform: overrides.platform ?? process.platform,
    projectDir: overrides.projectDir,
    registrar: overrides.registrar ?? createRegistrar(),
  };
  if (HELP_WORDS.includes(argv[0])) {
    io.stdout(HELP_TEXT);
    return 0;
  }
  let command;
  try {
    command = parseCommandLine(argv);
  } catch (error) {
    io.stderr(`register: ${error instanceof Error ? error.message : String(error)}\n${HELP_TEXT}`);
    return 2;
  }
  try {
    return await command.run(command.values, io);
  } catch (error) {
    if (error instanceof ConfigError || error instanceof RegistrarError) {
      io.stderr(`register: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

export function isDirectEntry(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isDirectEntry(import.meta.url)) {
  process.exitCode = await runRegisterCli(process.argv.slice(2));
}
