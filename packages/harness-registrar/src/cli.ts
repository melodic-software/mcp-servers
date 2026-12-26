import { parseArgs } from "node:util";

import {
  builtinDescriptors,
  createHttpDescriptor,
  createStdioDescriptor,
  RegistrarError,
  type ServerDescriptor,
} from "./descriptor.ts";
import {
  type AntigravityMode,
  HARNESS_IDS,
  type HarnessId,
  type RegisterOptions,
  type RegistrationPlan,
  type RegistrationScope,
  type RemoveOptions,
} from "./ports.ts";
import { createRegistrar, type Registrar } from "./registrar.ts";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly registrar?: Registrar;
}

const HELP_TEXT = `Usage:
  mcp-register register --harness <claude-code|codex|antigravity|json> [--name <name>]
    (--preset <cloud-delegate|miro> | --command <cmd> [--arg <arg>...] | --url <url> | -- <cmd> [args...])
    [--env KEY=VALUE...] [--header KEY=VALUE...] [--description <text>]
    [--scope <user|project|local>] [--mode <global|plugin>]
    [--wrapper <cmd...>] [--config-path <path>] [--plugin-dir <dir>]
    [--disabled] [--requires-interactive-approval]
    [--dry-run] [--unsafe-allow-unverified-write]

  mcp-register remove --harness <claude-code|codex|antigravity|json> --name <name>
    [--scope <user|project|local>] [--mode <global|plugin>]
    [--config-path <path>] [--plugin-dir <dir>] [--dry-run]
`;

function parseKeyValuePairs(
  entries: readonly string[] | undefined,
  flagName: string,
): Record<string, string> | undefined {
  if (entries === undefined || entries.length === 0) return undefined;
  const record: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new RegistrarError(
        "INVALID_OPTIONS",
        `${flagName} expects KEY=VALUE format; got ${JSON.stringify(entry)}`,
      );
    }
    const key = entry.slice(0, separator);
    const value = entry.slice(separator + 1);
    record[key] = value;
  }
  return record;
}

function parseHarness(raw: string | undefined): HarnessId {
  if (raw !== undefined && (HARNESS_IDS as readonly string[]).includes(raw)) {
    return raw as HarnessId;
  }
  throw new RegistrarError(
    "UNKNOWN_HARNESS",
    `--harness must be one of ${HARNESS_IDS.join(", ")}; got ${JSON.stringify(raw)}`,
  );
}

function parseWrapperTokens(raw: readonly string[] | undefined): readonly string[] | undefined {
  if (raw === undefined || raw.length === 0) return undefined;
  if (raw.length === 1) {
    const single = raw[0]?.trim() ?? "";
    if (single === "") return undefined;
    return single.split(/\s+/);
  }
  return raw;
}

function formatPlan(plan: RegistrationPlan): string {
  const lines: string[] = [`# Plan (${plan.harness}: ${plan.serverName})`];
  if (plan.blockedReason !== undefined) {
    lines.push(`BLOCKED: ${plan.blockedReason}`);
  }
  for (const action of plan.actions) {
    if (action.kind === "command") {
      lines.push(`$ ${[action.command, ...action.args].join(" ")}`);
    } else if (action.kind === "write-file") {
      lines.push(`WRITE ${action.path}\n${action.content.trimEnd()}`);
    } else if (action.kind === "remove-path") {
      lines.push(`REMOVE ${action.path}`);
    } else {
      lines.push(action.content.trimEnd());
    }
  }
  for (const warning of plan.warnings) {
    lines.push(`WARNING: ${warning}`);
  }
  for (const note of plan.notes) {
    lines.push(`NOTE: ${note}`);
  }
  return `${lines.join("\n")}\n`;
}

function splitAtDoubleDash(argv: readonly string[]): {
  readonly flags: string[];
  readonly passthrough: string[];
} {
  const index = argv.indexOf("--");
  if (index === -1) {
    return { flags: [...argv], passthrough: [] };
  }
  return {
    flags: argv.slice(0, index),
    passthrough: argv.slice(index + 1),
  };
}

interface RegisterFlagValues {
  readonly preset?: string;
  readonly name?: string;
  readonly description?: string;
  readonly url?: string;
  readonly command?: string;
  readonly arg?: string[];
  readonly env?: string[];
  readonly header?: string[];
  readonly "requires-interactive-approval"?: boolean;
}

function resolveStdioCommand(
  values: RegisterFlagValues,
  passthrough: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  const command = values.command ?? passthrough[0];
  if (command === undefined) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "register requires --url <url>, --command <cmd>, or `-- <cmd> [args...]`.",
    );
  }
  const args =
    values.command === undefined ? passthrough.slice(1) : [...(values.arg ?? []), ...passthrough];
  return { command, args };
}

function impliesCloudDelegateMutation(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> | undefined,
): boolean {
  const isCloudDelegate = [command, ...args].some((token) => token.includes("cloud-delegate-mcp"));
  if (!isCloudDelegate) return false;
  const flagEnabled = args.includes("--allow-dispatch") || args.includes("--allow-delete");
  const envDispatch = env?.CLOUD_DELEGATE_ALLOW_DISPATCH?.trim().toLowerCase() === "true";
  const envDelete = env?.CLOUD_DELEGATE_ALLOW_DELETE?.trim().toLowerCase() === "true";
  return flagEnabled || envDispatch || envDelete;
}

function impliesMiroServer(command: string, args: readonly string[]): boolean {
  return [command, ...args].some((token) => token.includes("miro-mcp"));
}

function impliesInteractiveApproval(
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> | undefined,
): boolean {
  return impliesCloudDelegateMutation(command, args, env) || impliesMiroServer(command, args);
}

function buildMiroPresetDescriptor(
  values: RegisterFlagValues,
  passthrough: readonly string[],
): ServerDescriptor {
  if (values.url !== undefined) {
    if (values.command !== undefined || passthrough.length > 0) {
      throw new RegistrarError(
        "INVALID_OPTIONS",
        "Specify either --url (HTTP transport) or --command / -- <cmd> (stdio transport), not both.",
      );
    }
    return builtinDescriptors.miro({
      ...(values.name === undefined ? {} : { name: values.name }),
      url: values.url,
    });
  }
  const env = parseKeyValuePairs(values.env, "--env");
  const hasCustomCommand = values.command !== undefined || passthrough.length > 0;
  const custom = hasCustomCommand ? resolveStdioCommand(values, passthrough) : undefined;
  const defaultArgs = ["-y", "@melodic-software/miro-mcp", ...(values.arg ?? [])];
  return builtinDescriptors.miro({
    ...(values.name === undefined ? {} : { name: values.name }),
    command: custom?.command ?? "npx",
    args: custom?.args ?? defaultArgs,
    ...(env === undefined ? {} : { env }),
  });
}

function buildPresetDescriptor(
  values: RegisterFlagValues,
  passthrough: readonly string[],
): ServerDescriptor {
  if (values.preset === "miro") {
    return buildMiroPresetDescriptor(values, passthrough);
  }
  if (values.preset !== "cloud-delegate") {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Unknown --preset ${JSON.stringify(values.preset)}. Supported presets: cloud-delegate, miro.`,
    );
  }
  const env = parseKeyValuePairs(values.env, "--env");
  const hasCustomCommand = values.command !== undefined || passthrough.length > 0;
  const custom = hasCustomCommand ? resolveStdioCommand(values, passthrough) : undefined;
  const presetArgs =
    custom === undefined
      ? values.arg !== undefined && values.arg.length > 0
        ? ["-y", "@melodic-software/cloud-delegate-mcp", ...values.arg]
        : undefined
      : custom.args;
  const base = builtinDescriptors.cloudDelegate({
    ...(values.name === undefined ? {} : { name: values.name }),
    ...(custom === undefined ? {} : { command: custom.command }),
    ...(presetArgs === undefined ? {} : { args: presetArgs }),
    ...(env === undefined ? {} : { env }),
  });
  if (!values["requires-interactive-approval"]) return base;
  return {
    ...base,
    capabilities: { ...base.capabilities, requiresInteractiveApproval: true },
  };
}

function buildDescriptorFromFlags(
  values: RegisterFlagValues,
  passthrough: readonly string[],
): ServerDescriptor {
  if (values.preset !== undefined) {
    return buildPresetDescriptor(values, passthrough);
  }
  const name = values.name ?? "";
  const optionalCommon = {
    ...(values.description === undefined ? {} : { description: values.description }),
    ...(values["requires-interactive-approval"]
      ? { capabilities: { requiresInteractiveApproval: true } }
      : {}),
  };

  if (values.url !== undefined) {
    if (values.command !== undefined || passthrough.length > 0) {
      throw new RegistrarError(
        "INVALID_OPTIONS",
        "Specify either --url (HTTP transport) or --command / -- <cmd> (stdio transport), not both.",
      );
    }
    const headers = parseKeyValuePairs(values.header, "--header");
    return createHttpDescriptor({
      name,
      url: values.url,
      ...(headers === undefined ? {} : { headers }),
      ...optionalCommon,
    });
  }

  const { command, args } = resolveStdioCommand(values, passthrough);
  const env = parseKeyValuePairs(values.env, "--env");
  const requiresApproval =
    Boolean(values["requires-interactive-approval"]) ||
    impliesInteractiveApproval(command, args, env);
  return createStdioDescriptor({
    name,
    command,
    args,
    ...(env === undefined ? {} : { env }),
    ...(values.description === undefined ? {} : { description: values.description }),
    ...(requiresApproval ? { capabilities: { requiresInteractiveApproval: true } } : {}),
  });
}

function warnIgnoredFlags(values: RegisterFlagValues, io: CliIo): void {
  const isHttp = values.url !== undefined;
  if (values.arg !== undefined && values.command === undefined && values.preset === undefined) {
    io.stderr("WARNING: --arg applies only with --command; ignored.\n");
  }
  if (values.env !== undefined && isHttp) {
    io.stderr("WARNING: --env applies only to stdio servers; ignored with --url.\n");
  }
  if (values.header !== undefined && !isHttp) {
    io.stderr("WARNING: --header applies only to HTTP servers; ignored without --url.\n");
  }
}

function writeNotices(plan: RegistrationPlan, io: CliIo): void {
  for (const warning of plan.warnings) {
    io.stderr(`WARNING: ${warning}\n`);
  }
  for (const note of plan.notes) {
    io.stderr(`NOTE: ${note}\n`);
  }
}

async function handleRegister(
  argv: readonly string[],
  registrar: Registrar,
  io: CliIo,
): Promise<number> {
  const { flags, passthrough } = splitAtDoubleDash(argv);
  const { values } = parseArgs({
    args: flags,
    options: {
      preset: { type: "string" },
      harness: { type: "string" },
      name: { type: "string" },
      command: { type: "string" },
      arg: { type: "string", multiple: true },
      url: { type: "string" },
      env: { type: "string", multiple: true },
      header: { type: "string", multiple: true },
      description: { type: "string" },
      scope: { type: "string" },
      mode: { type: "string" },
      wrapper: { type: "string", multiple: true },
      "config-path": { type: "string" },
      "plugin-dir": { type: "string" },
      disabled: { type: "boolean" },
      "dry-run": { type: "boolean" },
      "requires-interactive-approval": { type: "boolean" },
      "unsafe-allow-unverified-write": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  const harness = parseHarness(values.harness);
  const descriptor = buildDescriptorFromFlags(values, passthrough);
  warnIgnoredFlags(values, io);
  const wrapper = parseWrapperTokens(values.wrapper);
  const options: RegisterOptions = {
    ...(values.scope === undefined ? {} : { scope: values.scope as RegistrationScope }),
    ...(values.mode === undefined ? {} : { mode: values.mode as AntigravityMode }),
    ...(wrapper === undefined ? {} : { wrapper }),
    ...(values["dry-run"] ? { dryRun: true } : {}),
    ...(values["unsafe-allow-unverified-write"] ? { unsafeAllowUnverifiedWrite: true } : {}),
    ...(values["config-path"] === undefined ? {} : { configPath: values["config-path"] }),
    ...(values["plugin-dir"] === undefined ? {} : { pluginDir: values["plugin-dir"] }),
    ...(values.disabled ? { disabled: true } : {}),
  };

  if (options.dryRun) {
    const plan = await registrar.plan(harness, descriptor, options);
    io.stdout(formatPlan(plan));
    return plan.blockedReason === undefined ? 0 : 1;
  }

  const result = await registrar.apply(harness, descriptor, options);
  writeNotices(result.plan, io);
  if (result.output !== undefined) {
    io.stdout(result.output);
  }
  return 0;
}

async function handleRemove(
  argv: readonly string[],
  registrar: Registrar,
  io: CliIo,
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      preset: { type: "string" },
      harness: { type: "string" },
      name: { type: "string" },
      scope: { type: "string" },
      mode: { type: "string" },
      "config-path": { type: "string" },
      "plugin-dir": { type: "string" },
      "dry-run": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  const harness = parseHarness(values.harness);
  const name = values.name ?? "";
  const options: RemoveOptions = {
    ...(values.scope === undefined ? {} : { scope: values.scope as RegistrationScope }),
    ...(values.mode === undefined ? {} : { mode: values.mode as AntigravityMode }),
    ...(values["config-path"] === undefined ? {} : { configPath: values["config-path"] }),
    ...(values["plugin-dir"] === undefined ? {} : { pluginDir: values["plugin-dir"] }),
    ...(values["dry-run"] ? { dryRun: true } : {}),
  };

  if (options.dryRun) {
    const plan = await registrar.planRemove(harness, name, options);
    io.stdout(formatPlan(plan));
    return 0;
  }

  const result = await registrar.remove(harness, name, options);
  writeNotices(result.plan, io);
  if (result.output !== undefined) {
    io.stdout(result.output);
  }
  return 0;
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const registrar = io.registrar ?? createRegistrar();
  try {
    if (command === "register") {
      return await handleRegister(rest, registrar, io);
    }
    if (command === "remove") {
      return await handleRemove(rest, registrar, io);
    }
    io.stderr(`Unknown command: ${command}\n\n${HELP_TEXT}`);
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`mcp-register: ${message}\n`);
    return 1;
  }
}
