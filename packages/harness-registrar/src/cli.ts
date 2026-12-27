import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  createHttpDescriptor,
  createStdioDescriptor,
  parseServerDescriptor,
  RegistrarError,
  type ServerDescriptor,
  validateDescriptor,
} from "./descriptor.ts";
import type {
  AntigravityMode,
  HarnessId,
  RegisterOptions,
  RegistrationPlan,
  RegistrationScope,
  RemoveOptions,
} from "./ports.ts";
import { createRegistrar, type Registrar } from "./registrar.ts";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly registrar?: Registrar;
  readonly readFile?: (path: string) => Promise<string>;
  readonly readStdin?: () => Promise<string>;
}

const HELP_TEXT = `Usage:
  mcp-register register --harness <claude-code|codex|antigravity|json|...> [--name <name>]
    (--descriptor <json-file|-> | --command <cmd> [--arg <arg>...] | --url <url> | -- <cmd> [args...])
    [--env KEY=VALUE...] [--header KEY=VALUE...] [--description <text>]
    [--scope <user|project|local>] [--mode <global|plugin>]
    [--wrapper <cmd...>] [--config-path <path>] [--plugin-dir <dir>]
    [--disabled] [--read-only | --requires-interactive-approval]
    [--dry-run] [--unsafe-allow-unverified-write]

  mcp-register remove --harness <claude-code|codex|antigravity|json|...> --name <name>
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

function parseHarness(raw: string | undefined, registrar: Registrar): HarnessId {
  const registeredIds = registrar.listAdapters().map((adapter) => adapter.id);
  if (raw !== undefined && registeredIds.includes(raw)) {
    return raw;
  }
  throw new RegistrarError(
    "UNKNOWN_HARNESS",
    `--harness must be one of ${registeredIds.join(", ")}; got ${JSON.stringify(raw)}`,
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
  readonly descriptor?: string;
  readonly name?: string;
  readonly description?: string;
  readonly url?: string;
  readonly command?: string;
  readonly arg?: string[];
  readonly env?: string[];
  readonly header?: string[];
  readonly "read-only"?: boolean;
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
      "register requires --descriptor <json-file|->, --url <url>, --command <cmd>, or `-- <cmd> [args...]`.",
    );
  }
  const args =
    values.command === undefined ? passthrough.slice(1) : [...(values.arg ?? []), ...passthrough];
  return { command, args };
}

async function readProcessStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readRawDescriptorSource(source: string, io: CliIo): Promise<string> {
  if (source === "-") {
    return (io.readStdin ?? readProcessStdin)();
  }
  return (io.readFile ?? ((filePath: string) => readFile(filePath, "utf8")))(source);
}

function mergeTransportFlagOverrides(
  parsed: ServerDescriptor,
  values: RegisterFlagValues,
): ServerDescriptor["transport"] {
  if (parsed.transport.kind === "stdio") {
    const envOverrides = parseKeyValuePairs(values.env, "--env");
    return envOverrides === undefined
      ? parsed.transport
      : { ...parsed.transport, env: { ...parsed.transport.env, ...envOverrides } };
  }
  const headerOverrides = parseKeyValuePairs(values.header, "--header");
  return headerOverrides === undefined
    ? parsed.transport
    : { ...parsed.transport, headers: { ...parsed.transport.headers, ...headerOverrides } };
}

const UNDECLARED_READ_ONLY_HINT =
  "Approval was required by fail-closed default because read-only capability was not declared. Confirm this server exposes no mutating or write tools before re-running with --read-only instead of --unsafe-allow-unverified-write.";

const UNVERIFIED_READ_ONLY_CLAIM_WARNING =
  "Unverified read-only claim: --read-only attests that this server exposes no mutating tools; confirm before use on harnesses without per-call approval.";

interface ResolvedApproval {
  readonly requiresInteractiveApproval: boolean;
  readonly fromUndeclaredDefault: boolean;
  readonly readOnlyClaimedByCaller: boolean;
}

interface BuiltCliDescriptor {
  readonly descriptor: ServerDescriptor;
  readonly approvalFromUndeclaredDefault: boolean;
  readonly readOnlyClaimedByCaller: boolean;
}

function assertSafetyFlagsConsistent(values: RegisterFlagValues): void {
  if (values["read-only"] && values["requires-interactive-approval"]) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Cannot combine --read-only with --requires-interactive-approval.",
    );
  }
}

function resolveDescriptorApprovalRequirement(
  parsed: ServerDescriptor,
  values: RegisterFlagValues,
): ResolvedApproval {
  const declared = parsed.capabilities?.requiresInteractiveApproval;
  const declaredRequired = Boolean(declared);
  const hasStdioEnvOverride =
    parsed.transport.kind === "stdio" && values.env !== undefined && values.env.length > 0;
  if (declaredRequired && values["read-only"]) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Cannot use --read-only to downgrade a descriptor declaring requiresInteractiveApproval: true. Re-run with --unsafe-allow-unverified-write to override explicitly.",
    );
  }
  if (hasStdioEnvOverride && values["read-only"]) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Cannot use --read-only when overriding stdio --env on a descriptor; regenerate the descriptor with updated env or pass --unsafe-allow-unverified-write.",
    );
  }
  if (values["requires-interactive-approval"] || declaredRequired || hasStdioEnvOverride) {
    return {
      requiresInteractiveApproval: true,
      fromUndeclaredDefault: false,
      readOnlyClaimedByCaller: false,
    };
  }
  if (values["read-only"]) {
    return {
      requiresInteractiveApproval: false,
      fromUndeclaredDefault: false,
      readOnlyClaimedByCaller: declared === undefined,
    };
  }
  if (declared === undefined) {
    return {
      requiresInteractiveApproval: true,
      fromUndeclaredDefault: true,
      readOnlyClaimedByCaller: false,
    };
  }
  return {
    requiresInteractiveApproval: false,
    fromUndeclaredDefault: false,
    readOnlyClaimedByCaller: false,
  };
}

async function loadDescriptorFromInput(
  values: RegisterFlagValues,
  passthrough: readonly string[],
  io: CliIo,
): Promise<BuiltCliDescriptor> {
  const source = values.descriptor ?? "";
  if (
    values.url !== undefined ||
    values.command !== undefined ||
    values.arg !== undefined ||
    passthrough.length > 0
  ) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      "Cannot combine --descriptor with --url, --command, --arg, or `-- <cmd>`.",
    );
  }
  const rawText = await readRawDescriptorSource(source, io);
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      `Descriptor input (${source}) does not parse as JSON.`,
    );
  }
  const parsed = parseServerDescriptor(decoded);
  const { requiresInteractiveApproval, fromUndeclaredDefault, readOnlyClaimedByCaller } =
    resolveDescriptorApprovalRequirement(parsed, values);
  const merged: ServerDescriptor = {
    ...parsed,
    ...(values.name === undefined ? {} : { name: values.name }),
    ...(values.description === undefined ? {} : { description: values.description }),
    transport: mergeTransportFlagOverrides(parsed, values),
    capabilities: { ...parsed.capabilities, requiresInteractiveApproval },
  };
  validateDescriptor(merged);
  return {
    descriptor: merged,
    approvalFromUndeclaredDefault: fromUndeclaredDefault,
    readOnlyClaimedByCaller,
  };
}

async function buildDescriptorFromFlags(
  values: RegisterFlagValues,
  passthrough: readonly string[],
  io: CliIo,
): Promise<BuiltCliDescriptor> {
  assertSafetyFlagsConsistent(values);
  if (values.descriptor !== undefined) {
    return loadDescriptorFromInput(values, passthrough, io);
  }
  const name = values.name ?? "";
  const requiresInteractiveApproval = !values["read-only"];
  const approvalFromUndeclaredDefault =
    !values["read-only"] && !values["requires-interactive-approval"];
  const readOnlyClaimedByCaller = Boolean(values["read-only"]);
  const optionalCommon = {
    ...(values.description === undefined ? {} : { description: values.description }),
    capabilities: { requiresInteractiveApproval },
  };

  if (values.url !== undefined) {
    if (values.command !== undefined || passthrough.length > 0) {
      throw new RegistrarError(
        "INVALID_OPTIONS",
        "Specify either --url (HTTP transport) or --command / -- <cmd> (stdio transport), not both.",
      );
    }
    const headers = parseKeyValuePairs(values.header, "--header");
    return {
      descriptor: createHttpDescriptor({
        name,
        url: values.url,
        ...(headers === undefined ? {} : { headers }),
        ...optionalCommon,
      }),
      approvalFromUndeclaredDefault,
      readOnlyClaimedByCaller,
    };
  }

  const { command, args } = resolveStdioCommand(values, passthrough);
  const env = parseKeyValuePairs(values.env, "--env");
  return {
    descriptor: createStdioDescriptor({
      name,
      command,
      args,
      ...(env === undefined ? {} : { env }),
      ...optionalCommon,
    }),
    approvalFromUndeclaredDefault,
    readOnlyClaimedByCaller,
  };
}

function warnIgnoredFlags(
  values: RegisterFlagValues,
  descriptor: ServerDescriptor,
  io: CliIo,
): void {
  const isHttp = descriptor.transport.kind === "http";
  if (values.arg !== undefined && values.command === undefined) {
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

async function executeRegisterPlan(params: {
  readonly registrar: Registrar;
  readonly harness: HarnessId;
  readonly descriptor: ServerDescriptor;
  readonly options: RegisterOptions;
  readonly approvalFromUndeclaredDefault: boolean;
  readonly readOnlyClaimedByCaller: boolean;
  readonly io: CliIo;
}): Promise<number> {
  const {
    registrar,
    harness,
    descriptor,
    options,
    approvalFromUndeclaredDefault,
    readOnlyClaimedByCaller,
    io,
  } = params;
  const shouldWarnReadOnlyClaim =
    readOnlyClaimedByCaller && !registrar.getAdapter(harness).supportsInteractiveApproval;
  const extraWarnings = shouldWarnReadOnlyClaim ? [UNVERIFIED_READ_ONLY_CLAIM_WARNING] : [];

  if (options.dryRun) {
    const plan = await registrar.plan(harness, descriptor, options);
    const enrichedPlan: RegistrationPlan = {
      ...plan,
      warnings: [...plan.warnings, ...extraWarnings],
      notes:
        plan.blockedReason !== undefined && approvalFromUndeclaredDefault
          ? [...plan.notes, UNDECLARED_READ_ONLY_HINT]
          : plan.notes,
    };
    io.stdout(formatPlan(enrichedPlan));
    return enrichedPlan.blockedReason === undefined ? 0 : 1;
  }

  try {
    const result = await registrar.apply(harness, descriptor, options);
    writeNotices({ ...result.plan, warnings: [...result.plan.warnings, ...extraWarnings] }, io);
    if (result.output !== undefined) {
      io.stdout(result.output);
    }
    return 0;
  } catch (error) {
    if (
      approvalFromUndeclaredDefault &&
      error instanceof RegistrarError &&
      error.code === "UNVERIFIED_WRITE_HARNESS"
    ) {
      throw new RegistrarError(error.code, `${error.message} ${UNDECLARED_READ_ONLY_HINT}`);
    }
    throw error;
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
      descriptor: { type: "string" },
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
      "read-only": { type: "boolean" },
      "requires-interactive-approval": { type: "boolean" },
      "unsafe-allow-unverified-write": { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  const harness = parseHarness(values.harness, registrar);
  const { descriptor, approvalFromUndeclaredDefault, readOnlyClaimedByCaller } =
    await buildDescriptorFromFlags(values, passthrough, io);
  warnIgnoredFlags(values, descriptor, io);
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

  return executeRegisterPlan({
    registrar,
    harness,
    descriptor,
    options,
    approvalFromUndeclaredDefault,
    readOnlyClaimedByCaller,
    io,
  });
}

async function handleRemove(
  argv: readonly string[],
  registrar: Registrar,
  io: CliIo,
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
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

  const harness = parseHarness(values.harness, registrar);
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
