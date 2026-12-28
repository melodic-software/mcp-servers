export const USER_INTERACTION_META_KEY = "anthropic/requiresUserInteraction";

export const UNVERIFIED_WRITE_HARNESS = "UNVERIFIED_WRITE_HARNESS";
export const UNVERIFIED_WRITE_SERVER = "UNVERIFIED_WRITE_SERVER";
export type WriteSafetyErrorCode = typeof UNVERIFIED_WRITE_HARNESS | typeof UNVERIFIED_WRITE_SERVER;

export type RegistrarErrorCode =
  | "INVALID_DESCRIPTOR"
  | "INVALID_OPTIONS"
  | "WRAPPER_UNSUPPORTED_FOR_HTTP"
  | WriteSafetyErrorCode
  | "UNKNOWN_HARNESS"
  | "INVALID_CONFIG_FILE"
  | "COMMAND_FAILED";

export class RegistrarError extends Error {
  readonly code: RegistrarErrorCode;

  constructor(code: RegistrarErrorCode, message: string) {
    super(message);
    this.name = "RegistrarError";
    this.code = code;
  }
}

export interface StdioTransport {
  readonly kind: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface HttpTransport {
  readonly kind: "http";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly oauth?: boolean;
}

export type ServerTransport = StdioTransport | HttpTransport;

export interface ServerCapabilities {
  readonly requiresInteractiveApproval?: boolean;
  readonly emitsUserInteractionMeta?: boolean;
  readonly eagerContextWarning?: boolean;
}

export interface ServerDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly transport: ServerTransport;
  readonly capabilities?: ServerCapabilities;
}

const VALID_SERVER_NAME = /^[a-z0-9][a-z0-9._-]*$/i;

export function validateServerName(name: string): void {
  if (typeof name !== "string" || name.length === 0 || !VALID_SERVER_NAME.test(name)) {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      `Server name must match ${VALID_SERVER_NAME.source}; got ${JSON.stringify(name)}`,
    );
  }
}

export function validateDescriptor(descriptor: ServerDescriptor): void {
  validateServerName(descriptor.name);
  if (descriptor.transport.kind === "stdio") {
    if (descriptor.transport.command.trim() === "") {
      throw new RegistrarError(
        "INVALID_DESCRIPTOR",
        "Stdio transport requires a non-empty command.",
      );
    }
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(descriptor.transport.url);
  } catch {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      `HTTP transport url must be a valid URL; got ${JSON.stringify(descriptor.transport.url)}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      `HTTP transport url must use http: or https:; got ${parsed.protocol}`,
    );
  }
}

export interface BuiltinStdioDescriptorOptions {
  readonly name: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly description?: string;
  readonly capabilities?: ServerCapabilities;
}

export function createStdioDescriptor(options: BuiltinStdioDescriptorOptions): ServerDescriptor {
  const descriptor: ServerDescriptor = {
    name: options.name,
    ...(options.description === undefined ? {} : { description: options.description }),
    transport: {
      kind: "stdio",
      command: options.command,
      args: options.args ?? [],
      ...(options.env === undefined ? {} : { env: options.env }),
    },
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
  };
  validateDescriptor(descriptor);
  return descriptor;
}

export interface BuiltinHttpDescriptorOptions {
  readonly name: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly oauth?: boolean;
  readonly description?: string;
  readonly capabilities?: ServerCapabilities;
}

export function createHttpDescriptor(options: BuiltinHttpDescriptorOptions): ServerDescriptor {
  const descriptor: ServerDescriptor = {
    name: options.name,
    ...(options.description === undefined ? {} : { description: options.description }),
    transport: {
      kind: "http",
      url: options.url,
      ...(options.headers === undefined ? {} : { headers: options.headers }),
      ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
    },
    ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
  };
  validateDescriptor(descriptor);
  return descriptor;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringRecord(
  value: unknown,
  fieldName: string,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      `Descriptor field "${fieldName}" must be a JSON object of string values.`,
    );
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new RegistrarError(
        "INVALID_DESCRIPTOR",
        `Descriptor field "${fieldName}.${key}" must be a string.`,
      );
    }
    out[key] = entry;
  }
  return out;
}

const BOOLEAN_CAPABILITIES = [
  "requiresInteractiveApproval",
  "emitsUserInteractionMeta",
  "eagerContextWarning",
] as const satisfies readonly (keyof ServerCapabilities)[];

function parseCapabilities(value: unknown): ServerCapabilities | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      'Descriptor field "capabilities" must be a JSON object.',
    );
  }
  const capabilities: Partial<Record<keyof ServerCapabilities, boolean>> = {};
  for (const key of BOOLEAN_CAPABILITIES) {
    const flag = value[key];
    if (flag === undefined) continue;
    if (typeof flag !== "boolean") {
      throw new RegistrarError(
        "INVALID_DESCRIPTOR",
        `Descriptor field "capabilities.${key}" must be a boolean.`,
      );
    }
    capabilities[key] = flag;
  }
  return capabilities;
}

interface DescriptorCommonFields {
  readonly name: string;
  readonly description?: string;
  readonly capabilities?: ServerCapabilities;
}

function parseStdioTransportDescriptor(
  common: DescriptorCommonFields,
  transport: Record<string, unknown>,
): ServerDescriptor {
  if (typeof transport.command !== "string") {
    throw new RegistrarError("INVALID_DESCRIPTOR", 'Stdio transport requires a string "command".');
  }
  if (
    transport.args !== undefined &&
    (!Array.isArray(transport.args) || !transport.args.every((item) => typeof item === "string"))
  ) {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      'Stdio transport "args" must be an array of strings.',
    );
  }
  const env = parseStringRecord(transport.env, "transport.env");
  return createStdioDescriptor({
    ...common,
    command: transport.command,
    args: (transport.args as readonly string[] | undefined) ?? [],
    ...(env === undefined ? {} : { env }),
  });
}

function parseHttpTransportDescriptor(
  common: DescriptorCommonFields,
  transport: Record<string, unknown>,
): ServerDescriptor {
  if (typeof transport.url !== "string") {
    throw new RegistrarError("INVALID_DESCRIPTOR", 'HTTP transport requires a string "url".');
  }
  if (transport.oauth !== undefined && typeof transport.oauth !== "boolean") {
    throw new RegistrarError("INVALID_DESCRIPTOR", 'HTTP transport "oauth" must be a boolean.');
  }
  const headers = parseStringRecord(transport.headers, "transport.headers");
  return createHttpDescriptor({
    ...common,
    url: transport.url,
    ...(headers === undefined ? {} : { headers }),
    ...(transport.oauth === undefined ? {} : { oauth: transport.oauth }),
  });
}

export function parseServerDescriptor(raw: unknown): ServerDescriptor {
  if (!isPlainRecord(raw)) {
    throw new RegistrarError("INVALID_DESCRIPTOR", "Server descriptor must be a JSON object.");
  }
  if (typeof raw.name !== "string") {
    throw new RegistrarError("INVALID_DESCRIPTOR", 'Server descriptor requires a string "name".');
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      'Server descriptor field "description" must be a string.',
    );
  }
  if (!isPlainRecord(raw.transport)) {
    throw new RegistrarError(
      "INVALID_DESCRIPTOR",
      'Server descriptor requires a "transport" object.',
    );
  }
  const capabilities = parseCapabilities(raw.capabilities);
  const common: DescriptorCommonFields = {
    name: raw.name,
    ...(raw.description === undefined ? {} : { description: raw.description }),
    ...(capabilities === undefined ? {} : { capabilities }),
  };
  if (raw.transport.kind === "stdio") {
    return parseStdioTransportDescriptor(common, raw.transport);
  }
  if (raw.transport.kind === "http") {
    return parseHttpTransportDescriptor(common, raw.transport);
  }
  throw new RegistrarError(
    "INVALID_DESCRIPTOR",
    `Unsupported transport kind ${JSON.stringify(raw.transport.kind)}; expected "stdio" or "http".`,
  );
}
