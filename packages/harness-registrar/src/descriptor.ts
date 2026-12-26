export type RegistrarErrorCode =
  | "INVALID_DESCRIPTOR"
  | "INVALID_OPTIONS"
  | "WRAPPER_UNSUPPORTED_FOR_HTTP"
  | "UNVERIFIED_WRITE_HARNESS"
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

export interface BuiltinDescriptorHelpers {
  sqlServer(options: {
    readonly name?: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly writeEnabled?: boolean;
    readonly localWriteOnly?: boolean;
  }): ServerDescriptor;
  miro(options: {
    readonly name?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly url?: string;
    readonly oauth?: boolean;
  }): ServerDescriptor;
  cloudDelegate(options?: {
    readonly name?: string;
    readonly command?: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly allowDispatch?: boolean;
    readonly allowDelete?: boolean;
  }): ServerDescriptor;
}

export const builtinDescriptors: BuiltinDescriptorHelpers = Object.freeze<BuiltinDescriptorHelpers>(
  {
    sqlServer({
      name = "sql-server",
      command,
      args,
      env,
      writeEnabled = false,
      localWriteOnly = false,
    }) {
      return createStdioDescriptor({
        name,
        command,
        args,
        ...(env === undefined ? {} : { env }),
        description: "SQL Server MCP server with read-only principal boundaries and gated writes.",
        capabilities: {
          requiresInteractiveApproval: writeEnabled && !localWriteOnly,
          eagerContextWarning: true,
        },
      });
    },
    miro({ name = "miro", command, args = [], env, url, oauth }) {
      const common = {
        name,
        description:
          "Miro MCP server for boards, sticky notes, shapes, frames, connectors, and tags.",
        capabilities: {
          requiresInteractiveApproval: true,
          eagerContextWarning: true,
        },
      };
      if (url !== undefined) {
        return createHttpDescriptor({
          ...common,
          url,
          ...(oauth === undefined ? {} : { oauth }),
        });
      }
      if (command === undefined) {
        throw new RegistrarError(
          "INVALID_DESCRIPTOR",
          "miro descriptor requires either a stdio command or an HTTP url.",
        );
      }
      return createStdioDescriptor({
        ...common,
        command,
        args,
        ...(env === undefined ? {} : { env }),
      });
    },
    cloudDelegate(options = {}) {
      const envDispatch =
        options.env?.CLOUD_DELEGATE_ALLOW_DISPATCH?.trim().toLowerCase() === "true";
      const envDelete = options.env?.CLOUD_DELEGATE_ALLOW_DELETE?.trim().toLowerCase() === "true";
      const argsDispatch = options.args?.includes("--allow-dispatch") ?? false;
      const argsDelete = options.args?.includes("--allow-delete") ?? false;
      const allowDispatch = Boolean(options.allowDispatch) || envDispatch || argsDispatch;
      const allowDelete = Boolean(options.allowDelete) || envDelete || argsDelete;
      const hasMutations = allowDispatch || allowDelete;
      const defaultArgs = ["-y", "@melodic-software/cloud-delegate-mcp"];
      if (allowDispatch) defaultArgs.push("--allow-dispatch");
      if (allowDelete) defaultArgs.push("--allow-delete");
      return createStdioDescriptor({
        name: options.name ?? "cloud-delegate",
        command: options.command ?? "npx",
        args: options.args ?? defaultArgs,
        ...(options.env === undefined ? {} : { env: options.env }),
        description: hasMutations
          ? "Cloud workflow delegation MCP server with opt-in dispatch, issue delegation, and run control."
          : "Read-only cloud delegation inspection, event-driven await, and artifact reader MCP server.",
        capabilities: {
          ...(hasMutations ? { requiresInteractiveApproval: true } : {}),
          eagerContextWarning: true,
        },
      });
    },
  },
);
