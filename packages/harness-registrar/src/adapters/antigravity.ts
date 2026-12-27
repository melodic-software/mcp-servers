import { join } from "node:path";

import {
  RegistrarError,
  type ServerTransport,
  validateDescriptor,
  validateServerName,
} from "../descriptor.ts";
import type {
  AntigravityMode,
  ApplyResult,
  EnvPort,
  FsPort,
  HarnessAdapter,
  HarnessId,
  RegistrationPlan,
  RemoveOptions,
} from "../ports.ts";
import { assertInteractiveApprovalSafety, evaluateInteractiveApprovalSafety } from "../safety.ts";
import { composeWrapper } from "../wrapper.ts";

const EAGER_CONTEXT_WARNING =
  "Antigravity eagerly injects tools from global ~/.gemini/config/mcp_config.json servers into every conversation's system prompt. Prefer `--mode plugin` to generate a toggleable local plugin with zero idle prompt bloat.";

const DISABLED_GLOBAL_WARNING =
  "The `--disabled` option applies only to Antigravity `--mode plugin` (`plugin.json`) and is ignored in `--mode global`.";

function resolveMode(mode?: AntigravityMode): AntigravityMode {
  const effective = mode ?? "plugin";
  if (effective !== "global" && effective !== "plugin") {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Unsupported Antigravity mode ${JSON.stringify(effective)}; expected global or plugin.`,
    );
  }
  return effective;
}

function defaultGlobalConfigPath(env: EnvPort): string {
  return join(env.homedir(), ".gemini", "config", "mcp_config.json");
}

function defaultPluginsRoot(env: EnvPort): string {
  return join(env.homedir(), ".gemini", "config", "plugins");
}

function toMcpServerEntry(transport: ServerTransport): Record<string, unknown> {
  if (transport.kind === "stdio") {
    return {
      command: transport.command,
      args: [...transport.args],
      ...(transport.env !== undefined && Object.keys(transport.env).length > 0
        ? { env: { ...transport.env } }
        : {}),
    };
  }
  return {
    url: transport.url,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface McpConfigDocument {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

function parseMcpConfig(raw: string | undefined, filePath: string): McpConfigDocument {
  if (raw === undefined || raw.trim() === "") {
    return { mcpServers: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new RegistrarError(
      "INVALID_CONFIG_FILE",
      `Existing Antigravity config at ${filePath} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new RegistrarError(
      "INVALID_CONFIG_FILE",
      `Existing Antigravity config at ${filePath} must be a JSON object.`,
    );
  }
  const doc = parsed as McpConfigDocument;
  if (doc.mcpServers !== undefined && !isPlainRecord(doc.mcpServers)) {
    throw new RegistrarError(
      "INVALID_CONFIG_FILE",
      `Existing Antigravity config at ${filePath} has a non-object "mcpServers" property.`,
    );
  }
  return doc;
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function planGlobalInstall(
  fs: FsPort,
  env: EnvPort,
  descriptor: { readonly name: string },
  transport: ServerTransport,
  configPathOverride?: string,
): Promise<{ readonly path: string; readonly content: string }> {
  const configPath = configPathOverride ?? defaultGlobalConfigPath(env);
  const existing = parseMcpConfig(await fs.readFile(configPath), configPath);
  const existingServers = isPlainRecord(existing.mcpServers) ? existing.mcpServers : {};
  const merged = {
    ...existing,
    mcpServers: {
      ...existingServers,
      [descriptor.name]: toMcpServerEntry(transport),
    },
  };
  return { path: configPath, content: formatJson(merged) };
}

function planPluginInstall(
  env: EnvPort,
  descriptor: { readonly name: string; readonly description?: string },
  transport: ServerTransport,
  pluginDirOverride?: string,
  disabled?: boolean,
): readonly { readonly kind: "write-file"; readonly path: string; readonly content: string }[] {
  const pluginsRoot = pluginDirOverride ?? defaultPluginsRoot(env);
  const pluginFolder = join(pluginsRoot, descriptor.name);
  const manifest: Record<string, unknown> = {
    name: descriptor.name,
    description: descriptor.description ?? `Toggleable MCP server plugin for ${descriptor.name}.`,
    ...(disabled ? { disabled: true } : {}),
  };
  const mcpConfig = {
    mcpServers: {
      [descriptor.name]: toMcpServerEntry(transport),
    },
  };
  return [
    { kind: "write-file", path: join(pluginFolder, "plugin.json"), content: formatJson(manifest) },
    {
      kind: "write-file",
      path: join(pluginFolder, "mcp_config.json"),
      content: formatJson(mcpConfig),
    },
  ];
}

function collectTransportWarnings(transport: ServerTransport): string[] {
  if (
    transport.kind === "http" &&
    transport.headers !== undefined &&
    Object.keys(transport.headers).length > 0
  ) {
    return [
      "Antigravity mcp_config.json HTTP entries only declare `url`; custom static HTTP headers are not written.",
    ];
  }
  return [];
}

export function createAntigravityAdapter(
  fs: FsPort,
  env: EnvPort,
  context: { readonly getVerifiedHarnesses?: () => readonly HarnessId[] } = {},
): HarnessAdapter {
  const adapter: HarnessAdapter = {
    id: "antigravity",
    supportsInteractiveApproval: false,

    async plan(descriptor, options = {}): Promise<RegistrationPlan> {
      validateDescriptor(descriptor);
      const mode = resolveMode(options.mode);
      const transport = composeWrapper(descriptor.transport, options.wrapper);
      const safety = evaluateInteractiveApprovalSafety(
        descriptor,
        adapter,
        options,
        context.getVerifiedHarnesses?.(),
      );
      const warnings = [...safety.warnings, ...collectTransportWarnings(transport)];
      const blocked =
        safety.blockedReason === undefined ? {} : { blockedReason: safety.blockedReason };

      if (mode === "global") {
        const write = await planGlobalInstall(fs, env, descriptor, transport, options.configPath);
        const globalWarnings = [
          ...warnings,
          EAGER_CONTEXT_WARNING,
          ...(options.disabled ? [DISABLED_GLOBAL_WARNING] : []),
        ];
        return {
          harness: "antigravity",
          serverName: descriptor.name,
          actions: [{ kind: "write-file", path: write.path, content: write.content }],
          warnings: globalWarnings,
          notes: [],
          ...blocked,
        };
      }

      const actions = planPluginInstall(
        env,
        descriptor,
        transport,
        options.pluginDir,
        options.disabled,
      );
      return {
        harness: "antigravity",
        serverName: descriptor.name,
        actions,
        warnings,
        notes: [
          `Toggle this plugin on or off in Antigravity Customizations / Plugins UI (directory: ${descriptor.name}).`,
        ],
        ...blocked,
      };
    },

    async apply(descriptor, options = {}): Promise<ApplyResult> {
      validateDescriptor(descriptor);
      assertInteractiveApprovalSafety(
        descriptor,
        adapter,
        options,
        context.getVerifiedHarnesses?.(),
      );
      const plan = await adapter.plan(descriptor, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      for (const action of plan.actions) {
        if (action.kind === "write-file") {
          await fs.writeFileAtomic(action.path, action.content);
        }
      }
      return { plan, applied: true };
    },

    async planRemove(name, options: RemoveOptions = {}): Promise<RegistrationPlan> {
      validateServerName(name);
      const mode = resolveMode(options.mode);

      if (mode === "global") {
        const configPath = options.configPath ?? defaultGlobalConfigPath(env);
        const raw = await fs.readFile(configPath);
        if (raw === undefined) {
          return {
            harness: "antigravity",
            serverName: name,
            actions: [],
            warnings: [],
            notes: [`No Antigravity global config found at ${configPath}; nothing to remove.`],
          };
        }
        const existing = parseMcpConfig(raw, configPath);
        const existingServers = isPlainRecord(existing.mcpServers)
          ? { ...existing.mcpServers }
          : {};
        if (!Object.hasOwn(existingServers, name)) {
          return {
            harness: "antigravity",
            serverName: name,
            actions: [],
            warnings: [],
            notes: [`Server "${name}" is not present in ${configPath}; nothing to remove.`],
          };
        }
        delete existingServers[name];
        const updated = { ...existing, mcpServers: existingServers };
        return {
          harness: "antigravity",
          serverName: name,
          actions: [{ kind: "write-file", path: configPath, content: formatJson(updated) }],
          warnings: [],
          notes: [],
        };
      }

      const pluginsRoot = options.pluginDir ?? defaultPluginsRoot(env);
      const pluginFolder = join(pluginsRoot, name);
      return {
        harness: "antigravity",
        serverName: name,
        actions: [{ kind: "remove-path", path: pluginFolder }],
        warnings: [],
        notes: [],
      };
    },

    async remove(name, options = {}): Promise<ApplyResult> {
      const plan = await adapter.planRemove(name, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      let applied = false;
      for (const action of plan.actions) {
        if (action.kind === "write-file") {
          await fs.writeFileAtomic(action.path, action.content);
          applied = true;
        } else if (action.kind === "remove-path") {
          const removed = await fs.removePath(action.path);
          if (removed) {
            applied = true;
          }
        }
      }
      return { plan, applied };
    },
  };

  return adapter;
}
