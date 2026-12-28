import { join, posix as posixPath, win32 as win32Path } from "node:path";

import {
  RegistrarError,
  type ServerDescriptor,
  validateDescriptor,
  validateServerName,
} from "../descriptor.ts";
import {
  HTTP_MCP_ADD_TIMEOUT_MS,
  nodeEnvPort,
  nodeFsPort,
  STDIO_MCP_ADD_TIMEOUT_MS,
} from "../node-ports.ts";
import type {
  ApplyResult,
  AuditHardeningOptions,
  EnvPort,
  ExecPort,
  FsPort,
  HardeningAuditRow,
  HarnessAdapter,
  InspectRegistrationsOptions,
  PlannedCommand,
  ProtectedPath,
  RegisterOptions,
  RegistrationInspection,
  RegistrationPlan,
  RegistrationScope,
  RemoveOptions,
  StoredRegistrationEntry,
} from "../ports.ts";
import { assertInteractiveApprovalSafety, evaluateInteractiveApprovalSafety } from "../safety.ts";
import { composeWrapper } from "../wrapper.ts";

const VALID_SCOPES: readonly RegistrationScope[] = ["user", "project", "local"];
const EDIT_RULE = /^Edit\((.+)\)$/;
const BASH_RULE = /^Bash\((.*)\)$/;
const REGISTERING_COMMANDS: readonly string[] = Object.freeze([
  "claude mcp add",
  "claude mcp add-json",
  "claude mcp add-from-claude-desktop",
]);
const IN_PROJECT_SCOPES = new Set(["project", "local"]);

export interface ClaudeSettingsFileRef {
  readonly scope: "user" | "project" | "local" | "managed";
  readonly file: string;
  readonly root?: string;
}

export interface ClaudeLoadedSettingsScope {
  readonly scope: "user" | "project" | "local" | "managed";
  readonly file?: string;
  readonly root?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly unreadable?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveHomeDir(
  env: Readonly<Record<string, string | undefined>> | undefined,
  envPort: EnvPort,
  platform: NodeJS.Platform,
): string {
  if (env !== undefined) {
    if (platform === "win32" && env.USERPROFILE) return env.USERPROFILE;
    if (env.HOME) return env.HOME;
    if (env.USERPROFILE) return env.USERPROFILE;
  }
  return envPort.homedir();
}

export function claudeConfigFile(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = nodeEnvPort.homedir(),
): string {
  return join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");
}

// Settings scopes: https://code.claude.com/docs/en/settings#settings-files
export function claudeSettingsFiles(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly projectDir: string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
}): readonly ClaudeSettingsFileRef[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? nodeEnvPort.homedir();
  const managed =
    platform === "win32"
      ? "C:\\Program Files\\ClaudeCode\\managed-settings.json"
      : platform === "darwin"
        ? "/Library/Application Support/ClaudeCode/managed-settings.json"
        : "/etc/claude-code/managed-settings.json";
  return [
    {
      scope: "user",
      file: join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json"),
    },
    {
      scope: "project",
      file: join(options.projectDir, ".claude", "settings.json"),
      root: options.projectDir,
    },
    {
      scope: "local",
      file: join(options.projectDir, ".claude", "settings.local.json"),
      root: options.projectDir,
    },
    { scope: "managed", file: managed },
  ];
}

function resolveForPlatform(filePath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? win32Path.resolve(filePath) : posixPath.resolve(filePath);
}

function toPosixPath(filePath: string, platform: NodeJS.Platform): string {
  const forward = filePath.replaceAll("\\", "/");
  return platform === "win32"
    ? forward.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    : forward;
}

function globToRegExp(glob: string): RegExp {
  const pattern = glob
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) => {
      if (part === "**/") return "(?:.*/)?";
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      if (part === "?") return "[^/]";
      return part.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${pattern}$`);
}

// Rule anchors: https://code.claude.com/docs/en/permissions#read-and-edit
function buildRuleMatcher(
  pattern: string,
  options: { readonly root?: string; readonly home: string; readonly platform: NodeJS.Platform },
): (targetPath: string) => boolean {
  let anchored: string;
  if (pattern.startsWith("//")) {
    anchored = pattern.slice(1);
  } else if (pattern.startsWith("~/")) {
    anchored = `${toPosixPath(options.home, options.platform)}/${pattern.slice(2)}`;
  } else if (pattern.startsWith("/") && options.root !== undefined) {
    anchored = `${toPosixPath(options.root, options.platform)}${pattern}`;
  } else {
    return () => false;
  }
  const fold = (text: string) => (options.platform === "win32" ? text.toLowerCase() : text);
  const matcher = globToRegExp(fold(anchored.replace(/\/+$/, "")));
  return (targetPath: string) => {
    const parts = fold(
      toPosixPath(resolveForPlatform(targetPath, options.platform), options.platform),
    ).split("/");
    for (let end = parts.length; end > 1; end -= 1) {
      if (matcher.test(parts.slice(0, end).join("/"))) return true;
    }
    return false;
  };
}

export function claudeRuleCovers(
  pattern: string,
  targetPath: string,
  options: {
    readonly root?: string;
    readonly home?: string;
    readonly platform?: NodeJS.Platform;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? nodeEnvPort.homedir();
  return buildRuleMatcher(pattern, {
    ...(options.root === undefined ? {} : { root: options.root }),
    home,
    platform,
  })(targetPath);
}

// Rule syntax: https://code.claude.com/docs/en/permissions
export function claudeCoversCommand(rule: string, command: string): boolean {
  if (rule.trim() === "Bash") return true;
  const body = BASH_RULE.exec(rule.trim())?.[1]?.trim();
  if (body === undefined) return false;
  const spaced = /(?::\*| \*)$/.exec(body);
  if (spaced) {
    const prefix = body.slice(0, spaced.index).trim();
    return prefix === "" || command === prefix || command.startsWith(`${prefix} `);
  }
  return body.endsWith("*") && command.startsWith(body.slice(0, -1));
}

function inProjectNote(scope: string): string {
  return IN_PROJECT_SCOPES.has(scope)
    ? `; ${scope} settings live in the project, which the agent can edit`
    : "";
}

function getPermissionList(
  settings: Readonly<Record<string, unknown>> | undefined,
  key: "deny" | "ask",
): readonly unknown[] {
  const permissions = settings?.permissions;
  if (!isPlainRecord(permissions)) return [];
  const list = permissions[key];
  return Array.isArray(list) ? list : [];
}

function collectEditDenyRules(scopes: readonly ClaudeLoadedSettingsScope[]) {
  return scopes.flatMap(({ scope, root, settings }) =>
    getPermissionList(settings, "deny").flatMap((rule) => {
      const match = EDIT_RULE.exec(String(rule));
      return match
        ? [
            {
              scope,
              ...(root === undefined ? {} : { root }),
              rule: String(rule),
              pattern: match[1] ?? "",
            },
          ]
        : [];
    }),
  );
}

function unreadableSettingsRows(scopes: readonly ClaudeLoadedSettingsScope[]): HardeningAuditRow[] {
  const rows: HardeningAuditRow[] = [];
  for (const { scope, file, unreadable } of scopes) {
    if (unreadable !== undefined) {
      rows.push({
        status: "WARN",
        item: "settings",
        detail: `${scope} settings ${file ?? ""} could not be read (${unreadable})`,
      });
    }
  }
  return rows;
}

function editDenyRows(
  paths: readonly ProtectedPath[],
  scopes: readonly ClaudeLoadedSettingsScope[],
  platform: NodeJS.Platform,
  home: string,
): HardeningAuditRow[] {
  const editRules = collectEditDenyRules(scopes).map((rule) => ({
    ...rule,
    covers: buildRuleMatcher(rule.pattern, {
      ...(rule.root === undefined ? {} : { root: rule.root }),
      home,
      platform,
    }),
  }));
  return paths.map(({ kind, path }) => {
    const hit = editRules.find(({ covers }) => covers(path));
    if (hit !== undefined) {
      return {
        status: "PASS",
        item: `deny-set ${kind}`,
        detail: `${path} is covered by ${hit.rule} in ${hit.scope} settings${inProjectNote(hit.scope)}`,
      };
    }
    return {
      status: "WARN",
      item: `deny-set ${kind}`,
      detail: `${path} has no Edit deny rule in any settings scope, so file tools can change it`,
    };
  });
}

function bashRegisterDenyRow(scopes: readonly ClaudeLoadedSettingsScope[]): HardeningAuditRow {
  const bashRules = scopes.flatMap(({ scope, settings }) =>
    (["deny", "ask"] as const).flatMap((list) =>
      getPermissionList(settings, list).map((rule) => ({ scope, list, rule: String(rule) })),
    ),
  );
  const covering = REGISTERING_COMMANDS.map((command) => ({
    command,
    hit: bashRules.find(({ rule }) => claudeCoversCommand(rule, command)),
  }));
  const open = covering.filter(({ hit }) => hit === undefined).map(({ command }) => command);
  if (open.length === 0) {
    return {
      status: "PASS",
      item: "deny-set claude mcp add",
      detail: covering
        .map(
          ({ command, hit }) =>
            `${command} by ${hit?.rule} (${hit?.list}, ${hit?.scope} settings${inProjectNote(hit?.scope ?? "")})`,
        )
        .join("; "),
    };
  }
  return {
    status: "WARN",
    item: "deny-set claude mcp add",
    detail: `no deny or ask rule covers ${open.join(", ")} with any arguments, so an agent with Bash can widen a registration itself; Bash(claude mcp add*) covers all three`,
  };
}

function sandboxInfoRow(
  scopes: readonly ClaudeLoadedSettingsScope[],
  platform: NodeJS.Platform,
): HardeningAuditRow {
  if (platform === "win32") {
    return {
      status: "INFO",
      item: "sandbox",
      detail: "unavailable on native Windows; the deny rules above are the only file guard here",
    };
  }
  const hasSandboxFlag = (key: string, expected: boolean) =>
    scopes.some(({ settings }) => {
      const sandbox = isPlainRecord(settings?.sandbox) ? settings.sandbox : undefined;
      return Object.is(sandbox?.[key], expected);
    });
  const on = hasSandboxFlag("enabled", true);
  const retryOff = hasSandboxFlag("allowUnsandboxedCommands", false);
  return {
    status: "INFO",
    item: "sandbox",
    detail: `${on ? "on" : "off"}${on && retryOff ? ", unsandboxed retry off" : ""}; recommended: sandbox.enabled true with sandbox.allowUnsandboxedCommands false`,
  };
}

export function claudeDenySetRows(options: {
  readonly paths: readonly ProtectedPath[];
  readonly scopes: readonly ClaudeLoadedSettingsScope[];
  readonly configFile?: string;
  readonly platform?: NodeJS.Platform;
  readonly home?: string;
}): HardeningAuditRow[] {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? nodeEnvPort.homedir();
  const rows: HardeningAuditRow[] = [
    ...unreadableSettingsRows(options.scopes),
    ...editDenyRows(options.paths, options.scopes, platform, home),
    bashRegisterDenyRow(options.scopes),
    sandboxInfoRow(options.scopes, platform),
  ];
  if (options.configFile !== undefined) {
    rows.push({
      status: "INFO",
      item: "edit-deny rule to keep",
      detail: `keep Edit(/${toPosixPath(resolveForPlatform(options.configFile, platform), platform)}) in a deny list (user or managed settings); this row does not check it`,
    });
  }
  return rows;
}

function formatReadError(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    return String((error as { code?: unknown }).code);
  }
  return error instanceof Error ? error.message : String(error);
}

async function readSingleSettingsScope(
  ref: ClaudeSettingsFileRef,
  fs: FsPort,
): Promise<ClaudeLoadedSettingsScope | undefined> {
  const base = {
    scope: ref.scope,
    file: ref.file,
    ...(ref.root === undefined ? {} : { root: ref.root }),
  };
  let text: string | undefined;
  try {
    text = await fs.readFile(ref.file);
  } catch (error) {
    return { ...base, unreadable: formatReadError(error) };
  }
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return { ...base, settings: isPlainRecord(parsed) ? parsed : {} };
  } catch {
    return { ...base, unreadable: "not JSON" };
  }
}

async function readClaudeSettingsScopes(
  files: readonly ClaudeSettingsFileRef[],
  fs: FsPort,
): Promise<ClaudeLoadedSettingsScope[]> {
  const loaded: ClaudeLoadedSettingsScope[] = [];
  for (const ref of files) {
    const entry = await readSingleSettingsScope(ref, fs);
    if (entry !== undefined) loaded.push(entry);
  }
  return loaded;
}

async function readJsonFileOrEmpty(fs: FsPort, filePath: string): Promise<Record<string, unknown>> {
  const text = await fs.readFile(filePath);
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainRecord(parsed) ? parsed : {};
  } catch {
    throw new RegistrarError("INVALID_CONFIG_FILE", `${filePath} does not parse as JSON`);
  }
}

function sameNormalizedPath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const norm = (filePath: string) =>
    resolveForPlatform(filePath, platform).replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32"
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b);
}

function listServerEntries(
  scope: string,
  where: string,
  servers: unknown,
): StoredRegistrationEntry[] {
  if (!isPlainRecord(servers)) return [];
  const entries: StoredRegistrationEntry[] = [];
  for (const [name, entry] of Object.entries(servers)) {
    if (isPlainRecord(entry)) {
      entries.push({ scope, where, name, entry });
    }
  }
  return entries;
}

function pickNamedEntry(
  servers: unknown,
  name: string,
): Readonly<Record<string, unknown>> | undefined {
  if (!isPlainRecord(servers) || !Object.hasOwn(servers, name)) return undefined;
  const candidate = servers[name];
  return isPlainRecord(candidate) ? candidate : undefined;
}

function resolveScope(scope?: RegistrationScope): RegistrationScope {
  const effective = scope ?? "user";
  if (!VALID_SCOPES.includes(effective)) {
    throw new RegistrarError(
      "INVALID_OPTIONS",
      `Unsupported Claude Code scope ${JSON.stringify(effective)}; expected user, project, or local.`,
    );
  }
  return effective;
}

function appendSortedPairs(
  args: string[],
  record: Readonly<Record<string, string>> | undefined,
  flag: string,
  separator: string,
): void {
  if (record === undefined) return;
  const sortedKeys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const key of sortedKeys) {
    const value = record[key];
    if (value !== undefined) {
      args.push(flag, `${key}${separator}${value}`);
    }
  }
}

function buildAddArgs(descriptor: ServerDescriptor, options: RegisterOptions): readonly string[] {
  const scope = resolveScope(options.scope);
  const transport = composeWrapper(descriptor.transport, options.wrapper);

  if (transport.kind === "stdio") {
    const args: string[] = [
      "mcp",
      "add",
      "--transport",
      "stdio",
      "--scope",
      scope,
      descriptor.name,
    ];
    appendSortedPairs(args, transport.env, "-e", "=");
    args.push("--", transport.command, ...transport.args);
    return args;
  }

  const args: string[] = [
    "mcp",
    "add",
    "--transport",
    "http",
    "--scope",
    scope,
    descriptor.name,
    transport.url,
  ];
  appendSortedPairs(args, transport.headers, "--header", ": ");
  return args;
}

function buildRemoveArgs(name: string, options: RemoveOptions): readonly string[] {
  const args = ["mcp", "remove"];
  if (options.scope !== undefined) {
    args.push("--scope", resolveScope(options.scope));
  }
  args.push(name);
  return args;
}

function isAlreadyExistsFailure(stderr: string, stdout: string): boolean {
  return /already exists/i.test(`${stderr}\n${stdout}`);
}

function mergeWithClaudeConfigPath(
  paths: readonly ProtectedPath[],
  configFilePath: string,
): ProtectedPath[] {
  const merged: ProtectedPath[] = [];
  let inserted = false;
  const pushUnique = (entry: ProtectedPath) => {
    if (!merged.some((known) => known.path === entry.path)) {
      merged.push(entry);
    }
  };
  for (const entry of paths) {
    pushUnique(entry);
    if (!inserted && entry.kind === "config") {
      pushUnique({ kind: ".claude.json", path: configFilePath });
      inserted = true;
    }
  }
  if (!inserted) {
    pushUnique({ kind: ".claude.json", path: configFilePath });
  }
  return merged;
}

function resolveNamedScopeEntries(options: {
  readonly name: string | undefined;
  readonly projectDir: string;
  readonly platform: NodeJS.Platform;
  readonly state: Record<string, unknown>;
  readonly projects: Record<string, unknown>;
  readonly mcpJson: Record<string, unknown>;
}): Record<string, Readonly<Record<string, unknown>>> {
  const byScope: Record<string, Readonly<Record<string, unknown>>> = {};
  if (options.name === undefined) return byScope;

  const userEntry = pickNamedEntry(options.state.mcpServers, options.name);
  if (userEntry !== undefined) byScope.user = userEntry;

  const projectKey = Object.keys(options.projects).find((key) =>
    sameNormalizedPath(key, options.projectDir, options.platform),
  );
  const projectRecord = projectKey === undefined ? undefined : options.projects[projectKey];
  const localEntry = isPlainRecord(projectRecord)
    ? pickNamedEntry(projectRecord.mcpServers, options.name)
    : undefined;
  if (localEntry !== undefined) byScope.local = localEntry;

  const projectEntry = pickNamedEntry(options.mcpJson.mcpServers, options.name);
  if (projectEntry !== undefined) byScope.project = projectEntry;

  return byScope;
}

export function createClaudeCodeAdapter(
  exec: ExecPort,
  fs: FsPort = nodeFsPort,
  envPort: EnvPort = nodeEnvPort,
): HarnessAdapter {
  const adapter: HarnessAdapter = {
    id: "claude-code",
    supportsInteractiveApproval: true,

    async plan(descriptor, options = {}): Promise<RegistrationPlan> {
      validateDescriptor(descriptor);
      const args = buildAddArgs(descriptor, options);
      const safety = evaluateInteractiveApprovalSafety(descriptor, adapter, options);
      const action: PlannedCommand = { kind: "command", command: "claude", args };
      return {
        harness: "claude-code",
        serverName: descriptor.name,
        actions: [action],
        ...safety,
        notes: [],
      };
    },

    async apply(descriptor, options = {}): Promise<ApplyResult> {
      validateDescriptor(descriptor);
      assertInteractiveApprovalSafety(descriptor, adapter, options);
      const plan = await adapter.plan(descriptor, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      const commandAction = plan.actions[0];
      if (commandAction === undefined || commandAction.kind !== "command") {
        throw new RegistrarError("COMMAND_FAILED", "Missing planned claude command.");
      }

      const addTimeoutMs =
        descriptor.transport.kind === "http" ? HTTP_MCP_ADD_TIMEOUT_MS : STDIO_MCP_ADD_TIMEOUT_MS;
      let result = await exec.exec(commandAction.command, commandAction.args, {
        timeoutMs: addTimeoutMs,
      });
      if (result.exitCode !== 0 && isAlreadyExistsFailure(result.stderr, result.stdout)) {
        const removeArgs = buildRemoveArgs(descriptor.name, {
          scope: resolveScope(options.scope),
        });
        await exec.exec("claude", removeArgs);
        result = await exec.exec(commandAction.command, commandAction.args, {
          timeoutMs: addTimeoutMs,
        });
      }

      if (result.exitCode !== 0) {
        throw new RegistrarError(
          "COMMAND_FAILED",
          `claude mcp add failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
      return {
        plan,
        applied: true,
        ...(result.stdout.trim() === "" ? {} : { output: result.stdout }),
      };
    },

    async planRemove(name, options = {}): Promise<RegistrationPlan> {
      validateServerName(name);
      const args = buildRemoveArgs(name, options);
      return {
        harness: "claude-code",
        serverName: name,
        actions: [{ kind: "command", command: "claude", args }],
        warnings: [],
        notes: [],
      };
    },

    async remove(name, options = {}): Promise<ApplyResult> {
      const plan = await adapter.planRemove(name, options);
      if (options.dryRun) {
        return { plan, applied: false };
      }
      const commandAction = plan.actions[0];
      if (commandAction === undefined || commandAction.kind !== "command") {
        throw new RegistrarError("COMMAND_FAILED", "Missing planned claude remove command.");
      }
      const result = await exec.exec(commandAction.command, commandAction.args);
      if (result.exitCode !== 0) {
        throw new RegistrarError(
          "COMMAND_FAILED",
          `claude mcp remove failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
      return {
        plan,
        applied: true,
        ...(result.stdout.trim() === "" ? {} : { output: result.stdout }),
      };
    },

    async inspectRegistrations(
      options: InspectRegistrationsOptions,
    ): Promise<RegistrationInspection> {
      const platform = options.platform ?? process.platform;
      const env = options.env ?? process.env;
      const home = resolveHomeDir(options.env, envPort, platform);
      const configFile = claudeConfigFile(env, home);
      const state = await readJsonFileOrEmpty(fs, configFile);
      const mcpJsonPath = join(options.projectDir, ".mcp.json");
      const mcpJson = await readJsonFileOrEmpty(fs, mcpJsonPath);

      const projects = isPlainRecord(state.projects) ? state.projects : {};
      const entries: StoredRegistrationEntry[] = [
        ...listServerEntries("user", `user scope in ${configFile}`, state.mcpServers),
        ...Object.entries(projects).flatMap(([project, settings]) =>
          listServerEntries(
            "local",
            `local scope for ${project} in ${configFile}`,
            isPlainRecord(settings) ? settings.mcpServers : undefined,
          ),
        ),
        ...listServerEntries("project", `project scope in ${mcpJsonPath}`, mcpJson.mcpServers),
      ];

      const byScope = resolveNamedScopeEntries({
        name: options.name,
        projectDir: options.projectDir,
        platform,
        state,
        projects,
        mcpJson,
      });

      return { configFile, entries, byScope };
    },

    async auditHardening(options: AuditHardeningOptions): Promise<readonly HardeningAuditRow[]> {
      const platform = options.platform ?? process.platform;
      const env = options.env ?? process.env;
      const home = options.home ?? resolveHomeDir(options.env, envPort, platform);
      const configFilePath = claudeConfigFile(env, home);
      const scopes = await readClaudeSettingsScopes(
        claudeSettingsFiles({ env, projectDir: options.projectDir, platform, home }),
        fs,
      );
      const paths = mergeWithClaudeConfigPath(options.paths, configFilePath);
      const rows = claudeDenySetRows({
        paths,
        scopes,
        ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
        platform,
        home,
      });
      rows.push({ status: "INFO", item: "claude config", detail: configFilePath });
      return rows;
    },
  };

  return adapter;
}
