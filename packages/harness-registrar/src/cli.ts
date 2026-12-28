import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  createHttpDescriptor,
  createStdioDescriptor,
  parseServerDescriptor,
  RegistrarError,
  type RegistrarErrorCode,
  type ServerDescriptor,
  UNVERIFIED_WRITE_HARNESS,
  UNVERIFIED_WRITE_SERVER,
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
import {
  isExplicitlyFalse,
  isExplicitlyTrue,
  UNSAFE_WRITE_OPTION,
  USER_INTERACTION_META,
} from "./safety.ts";

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly registrar?: Registrar;
  readonly readFile?: (path: string) => Promise<string>;
  readonly readStdin?: () => Promise<string>;
}

const READ_ONLY_OPTION = "read-only";
const REQUIRES_APPROVAL_OPTION = "requires-interactive-approval";
const EMITS_META_OPTION = "emits-user-interaction-meta";

const HELP_TEXT = `Usage:
  mcp-register register --harness <claude-code|codex|antigravity|json|...> [--name <name>]
    (--descriptor <json-file|-> | --command <cmd> [--arg <arg>...] | --url <url> | -- <cmd> [args...])
    [--env KEY=VALUE...] [--header KEY=VALUE...] [--description <text>]
    [--scope <user|project|local>] [--mode <global|plugin>]
    [--wrapper <cmd...>] [--config-path <path>] [--plugin-dir <dir>]
    [--disabled] [--${READ_ONLY_OPTION} | [--${REQUIRES_APPROVAL_OPTION}] [--${EMITS_META_OPTION}]]
    [--dry-run] [--${UNSAFE_WRITE_OPTION}]

  --${EMITS_META_OPTION} attests that every tool requiring approval emits
  ${USER_INTERACTION_META}. The harness must still enforce per-call approval.
  With --descriptor, adding --env, --header, or --wrapper resets inherited
  read-only and metadata claims. Use --${READ_ONLY_OPTION} only if the wrapped server
  remains read-only. Descriptor --env and --header overrides forbid --${READ_ONLY_OPTION}.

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
  readonly [READ_ONLY_OPTION]?: boolean;
  readonly [REQUIRES_APPROVAL_OPTION]?: boolean;
  readonly [EMITS_META_OPTION]?: boolean;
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

const READ_ONLY_CONFLICT_HINT = `Remove --${READ_ONLY_OPTION}. For a read-only server, regenerate the descriptor with the final settings. To register without verified approval, use --${UNSAFE_WRITE_OPTION} instead of --${READ_ONLY_OPTION}.`;

function mergeTransportFlagOverrides(
  parsed: ServerDescriptor,
  values: RegisterFlagValues,
  wrapper: readonly string[] | undefined,
): ServerDescriptor {
  const { transport } = parsed;
  const env = transport.kind === "stdio" ? parseKeyValuePairs(values.env, "--env") : undefined;
  const headers =
    transport.kind === "http" ? parseKeyValuePairs(values.header, "--header") : undefined;
  const overridesEnvOrHeaders = env !== undefined || headers !== undefined;
  if (!overridesEnvOrHeaders && wrapper === undefined) return parsed;
  if (overridesEnvOrHeaders && values[READ_ONLY_OPTION]) {
    const option = env === undefined ? "HTTP --header" : "stdio --env";
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Cannot use --${READ_ONLY_OPTION} when overriding ${option} on a descriptor. ${READ_ONLY_CONFLICT_HINT}`,
    );
  }
  const { requiresInteractiveApproval, emitsUserInteractionMeta, ...other } =
    parsed.capabilities ?? {};
  const capabilities = {
    ...other,
    ...(overridesEnvOrHeaders || isExplicitlyTrue(requiresInteractiveApproval)
      ? { requiresInteractiveApproval: true }
      : {}),
    ...(isExplicitlyFalse(emitsUserInteractionMeta) ? { emitsUserInteractionMeta } : {}),
  };
  if (!overridesEnvOrHeaders) return { ...parsed, capabilities };
  return {
    ...parsed,
    capabilities,
    transport:
      transport.kind === "stdio"
        ? { ...transport, env: { ...transport.env, ...env } }
        : { ...transport, headers: { ...transport.headers, ...headers } },
  };
}

function refusalHint(code: RegistrarErrorCode | undefined, descriptor: ServerDescriptor): string {
  if (code !== UNVERIFIED_WRITE_SERVER && code !== UNVERIFIED_WRITE_HARNESS) return "";
  const { requiresInteractiveApproval, emitsUserInteractionMeta } = descriptor.capabilities ?? {};
  const hints = [];
  if (requiresInteractiveApproval === undefined) {
    hints.push(`Confirm this server exposes no mutating tools before using --${READ_ONLY_OPTION}.`);
  }
  if (
    (code === UNVERIFIED_WRITE_SERVER && !isExplicitlyFalse(emitsUserInteractionMeta)) ||
    (requiresInteractiveApproval === undefined && emitsUserInteractionMeta === undefined)
  ) {
    hints.push(
      `On a verified harness, use --${EMITS_META_OPTION} only after verifying emission on every protected tool.`,
    );
  }
  return hints.join(" ");
}

const UNVERIFIED_READ_ONLY_CLAIM_WARNING = `Unverified read-only claim: --${READ_ONLY_OPTION} attests that this server exposes no mutating tools. Confirm before use on harnesses without per-call approval.`;
const META_ATTESTATION_WARNING = `The caller attested via --${EMITS_META_OPTION} that this server emits ${USER_INTERACTION_META} on every tool requiring approval. The registrar cannot verify this claim.`;

interface BuiltCliDescriptor {
  readonly descriptor: ServerDescriptor;
  readonly readOnlyClaimedByCaller: boolean;
  readonly metaClaimedByCaller: boolean;
}

function assertSafetyFlagsConsistent(values: RegisterFlagValues): void {
  if (!values[READ_ONLY_OPTION]) return;
  for (const option of [REQUIRES_APPROVAL_OPTION, EMITS_META_OPTION] as const) {
    if (values[option]) {
      throw new RegistrarError(
        "INVALID_OPTIONS",
        `Cannot combine --${READ_ONLY_OPTION} with --${option}.`,
      );
    }
  }
}

function resolveApproval(parsed: ServerDescriptor, values: RegisterFlagValues): BuiltCliDescriptor {
  const { requiresInteractiveApproval: declared, emitsUserInteractionMeta } =
    parsed.capabilities ?? {};
  const readOnly = isExplicitlyTrue(values[READ_ONLY_OPTION]);
  const attestMeta = isExplicitlyTrue(values[EMITS_META_OPTION]);
  if (declared && readOnly) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Cannot use --${READ_ONLY_OPTION} to downgrade a descriptor declaring requiresInteractiveApproval: true. ${READ_ONLY_CONFLICT_HINT}`,
    );
  }
  if (attestMeta && isExplicitlyFalse(emitsUserInteractionMeta)) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Cannot use --${EMITS_META_OPTION} to override a descriptor declaring emitsUserInteractionMeta: false. Regenerate the descriptor or use --${UNSAFE_WRITE_OPTION}.`,
    );
  }
  return {
    descriptor: {
      ...parsed,
      capabilities: {
        ...parsed.capabilities,
        ...(readOnly ? { requiresInteractiveApproval: false } : {}),
        ...(values[REQUIRES_APPROVAL_OPTION] ? { requiresInteractiveApproval: true } : {}),
        ...(attestMeta ? { emitsUserInteractionMeta: true } : {}),
      },
    },
    readOnlyClaimedByCaller: readOnly && declared === undefined,
    metaClaimedByCaller: attestMeta && emitsUserInteractionMeta === undefined,
  };
}

async function loadDescriptorFromInput(
  values: RegisterFlagValues,
  passthrough: readonly string[],
  io: CliIo,
  wrapper: readonly string[] | undefined,
): Promise<ServerDescriptor> {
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
  const parsed = mergeTransportFlagOverrides(parseServerDescriptor(decoded), values, wrapper);
  const merged: ServerDescriptor = {
    ...parsed,
    ...(values.name === undefined ? {} : { name: values.name }),
    ...(values.description === undefined ? {} : { description: values.description }),
  };
  validateDescriptor(merged);
  return merged;
}

function buildAdHocDescriptor(
  values: RegisterFlagValues,
  passthrough: readonly string[],
): ServerDescriptor {
  const common = {
    name: values.name ?? "",
    ...(values.description === undefined ? {} : { description: values.description }),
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
      ...common,
      url: values.url,
      ...(headers === undefined ? {} : { headers }),
    });
  }

  const { command, args } = resolveStdioCommand(values, passthrough);
  const env = parseKeyValuePairs(values.env, "--env");
  return createStdioDescriptor({
    ...common,
    command,
    args,
    ...(env === undefined ? {} : { env }),
  });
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

function callerClaimWarnings(
  { descriptor, readOnlyClaimedByCaller, metaClaimedByCaller }: BuiltCliDescriptor,
  supportsInteractiveApproval: boolean,
): readonly string[] {
  if (!supportsInteractiveApproval) {
    return readOnlyClaimedByCaller ? [UNVERIFIED_READ_ONLY_CLAIM_WARNING] : [];
  }
  if (
    metaClaimedByCaller &&
    !isExplicitlyFalse(descriptor.capabilities?.requiresInteractiveApproval)
  ) {
    return [META_ATTESTATION_WARNING];
  }
  return [];
}

async function executeRegisterPlan(
  params: BuiltCliDescriptor & {
    readonly registrar: Registrar;
    readonly harness: HarnessId;
    readonly options: RegisterOptions;
    readonly io: CliIo;
  },
): Promise<number> {
  const { registrar, harness, descriptor, options, io } = params;
  const { supportsInteractiveApproval } = registrar.getAdapter(harness);
  const extraWarnings = callerClaimWarnings(params, supportsInteractiveApproval);

  if (options.dryRun) {
    const plan = await registrar.plan(harness, descriptor, options);
    const hint = refusalHint(plan.blockedCode, descriptor);
    const enrichedPlan: RegistrationPlan = {
      ...plan,
      warnings: [...plan.warnings, ...extraWarnings],
      notes: hint ? [...plan.notes, hint] : plan.notes,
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
    if (error instanceof RegistrarError) {
      const hint = refusalHint(error.code, descriptor);
      if (hint) throw new RegistrarError(error.code, `${error.message} ${hint}`);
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
      [READ_ONLY_OPTION]: { type: "boolean" },
      [REQUIRES_APPROVAL_OPTION]: { type: "boolean" },
      [EMITS_META_OPTION]: { type: "boolean" },
      [UNSAFE_WRITE_OPTION]: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });

  const harness = parseHarness(values.harness, registrar);
  assertSafetyFlagsConsistent(values);
  const wrapper = parseWrapperTokens(values.wrapper);
  const descriptor =
    values.descriptor === undefined
      ? buildAdHocDescriptor(values, passthrough)
      : await loadDescriptorFromInput(values, passthrough, io, wrapper);
  const resolved = resolveApproval(descriptor, values);
  warnIgnoredFlags(values, resolved.descriptor, io);
  const options: RegisterOptions = {
    ...(values.scope === undefined ? {} : { scope: values.scope as RegistrationScope }),
    ...(values.mode === undefined ? {} : { mode: values.mode as AntigravityMode }),
    ...(wrapper === undefined ? {} : { wrapper }),
    ...(values["dry-run"] ? { dryRun: true } : {}),
    ...(values[UNSAFE_WRITE_OPTION] ? { unsafeAllowUnverifiedWrite: true } : {}),
    ...(values["config-path"] === undefined ? {} : { configPath: values["config-path"] }),
    ...(values["plugin-dir"] === undefined ? {} : { pluginDir: values["plugin-dir"] }),
    ...(values.disabled ? { disabled: true } : {}),
  };

  return executeRegisterPlan({
    registrar,
    harness,
    ...resolved,
    options,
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
    const code = error instanceof RegistrarError ? ` [${error.code}]` : "";
    io.stderr(`mcp-register: ${message}${code}\n`);
    return 1;
  }
}
