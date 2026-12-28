import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { writeStderr } from "@melodic-software/mcp-skills/sdk";
import { z } from "zod";

import { CloudDelegateError } from "./errors.ts";

export const CONFIG_ENV_VAR = "CLOUD_DELEGATE_CONFIG";
export const DISPATCH_ENABLED_ENV_VAR = "CLOUD_DELEGATE_DISPATCH_ENABLED";
export const DELETE_ENABLED_ENV_VAR = "CLOUD_DELEGATE_DELETE_ENABLED";
export const ALLOW_DISPATCH_ENV_VAR = "CLOUD_DELEGATE_ALLOW_DISPATCH";
export const ALLOW_DELETE_ENV_VAR = "CLOUD_DELEGATE_ALLOW_DELETE";
export const ALLOW_DISPATCH_OPTION = "allow-dispatch";
export const ALLOW_DELETE_OPTION = "allow-delete";
export const DEFAULT_GH_COMMAND = "gh";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_CONSOLE_PROBE_TIMEOUT_MS = 1_500;
const MIN_CONSOLE_PROBE_TIMEOUT_MS = 250;
const MAX_CONSOLE_PROBE_TIMEOUT_MS = 10_000;
export const CONSOLE_WRITE_ROUTING = Object.freeze({
  directGitHub: "direct-github",
  consoleFirst: "console-first",
} as const);
export type ConsoleWriteRouting =
  (typeof CONSOLE_WRITE_ROUTING)[keyof typeof CONSOLE_WRITE_ROUTING];
export const DEFAULT_CONSOLE_WRITE_ROUTING: ConsoleWriteRouting =
  CONSOLE_WRITE_ROUTING.directGitHub;
export const DEFAULT_VERIFY_MODE = "verify";
const FORBIDDEN_VERIFY_MODES = new Set(["pr", "draft-pr"]);
export const DEFAULT_RUN_CHECK_INTERVAL_SECONDS = 30;
const MIN_RUN_CHECK_INTERVAL_SECONDS = 5;
const MAX_RUN_CHECK_INTERVAL_SECONDS = 300;
const DEFAULT_API_RESERVE = 500;
const DEFAULT_PUBLIC_STARTS_ENABLED = false;
const DEFAULT_MAX_ACTIVE_RUNS = 1;
const MIN_MAX_ACTIVE_TOTAL = 1;
const MAX_ACTIVE_TOTAL_LIMIT = 100;
const DEFAULT_CAMPAIGN_EXCLUSION_LABELS = ["session-owned"];
export const MAX_COUNTED_RUNS = 30;
export const DEFAULT_ALLOWED_WORKFLOWS: readonly string[] = Object.freeze([]);

function isEnabledFlag(value: string | undefined): boolean {
  return value === "true";
}

function isLegacyEnabledFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}

function resolveBooleanEnvSwitch(
  env: Readonly<Record<string, string | undefined>> | undefined,
  canonicalKey: string,
  legacyKey: string,
): boolean {
  const canonical = env?.[canonicalKey];
  if (canonical !== undefined) return isEnabledFlag(canonical);
  return isLegacyEnabledFlag(env?.[legacyKey]);
}

export function isDispatchEnabledFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  return resolveBooleanEnvSwitch(env, DISPATCH_ENABLED_ENV_VAR, ALLOW_DISPATCH_ENV_VAR);
}

export function isDeleteEnabledFromEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  return resolveBooleanEnvSwitch(env, DELETE_ENABLED_ENV_VAR, ALLOW_DELETE_ENV_VAR);
}

export const VALID_REPO =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/(?:\.[A-Za-z0-9_-][A-Za-z0-9._-]{0,98}|[A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;
const VALID_WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(?:yml|yaml)$/i;
const VALID_CAPABILITY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const VALID_VERIFY_MODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UNSAFE_CMD_CHARS = /[\0\r\n]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export const RepositoryNameSchema = z
  .string()
  .regex(VALID_REPO, "Repository must be in owner/name format.")
  .refine((repo) => !repo.includes(".."), "Repository must not contain '..'.");
export const CampaignIssueNumberSchema = z.int32().positive();

const WorkflowFilenameSchema = z
  .string()
  .regex(VALID_WORKFLOW, "Workflow must be a .yml or .yaml filename.");

const BoundedRunSchema = z.strictObject({
  workflow: WorkflowFilenameSchema,
  capability: z.string().regex(VALID_CAPABILITY, "Capability must be a plain name.").optional(),
  maxActivePerRepository: z
    .number()
    .int()
    .min(1)
    .max(MAX_COUNTED_RUNS)
    .default(DEFAULT_MAX_ACTIVE_RUNS),
});

const ReadonlyRunSchema = BoundedRunSchema.extend({
  verifyMode: z
    .string()
    .regex(VALID_VERIFY_MODE, "Verify mode must be a plain name.")
    .refine(
      (mode) => !FORBIDDEN_VERIFY_MODES.has(mode.toLowerCase()),
      "Verify mode must not select a pull-request mode.",
    )
    .optional(),
}).strict();

export type BoundedRunSettings = Readonly<z.infer<typeof BoundedRunSchema>>;
export type ReadonlyRunSettings = Readonly<z.infer<typeof ReadonlyRunSchema>>;

export interface ResolvedCloudDelegateConfig {
  readonly source: "file" | "empty";
  readonly configPath?: string | undefined;
  readonly repositories: readonly string[];
  readonly allowedWorkflows: readonly string[];
  readonly consoleUrl?: string | undefined;
  readonly consoleWriteRouting?: ConsoleWriteRouting | undefined;
  readonly consoleProbeTimeoutMs?: number | undefined;
  readonly ghCommand: string;
  readonly defaultTimeoutMs: number;
  readonly runCheckIntervalSeconds?: number | undefined;
  readonly readonlyRun?: ReadonlyRunSettings | undefined;
  readonly draftPrRun?: BoundedRunSettings | undefined;
  readonly maxActiveTotal?: number | undefined;
  readonly factsCommand?: readonly string[] | undefined;
  readonly apiReserve: number;
  readonly publicStartsEnabled: boolean;
  readonly campaignExclusionLabels: readonly string[];
}

export interface ConfigFsPort {
  readFile(path: string): Promise<string | undefined>;
}

export interface ConfigEnvPort {
  get(name: string): string | undefined;
  homedir(): string;
}

function validateLoopbackConsoleUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CloudDelegateError(
      "CONFIG_INVALID",
      `Invalid consoleUrl "${rawUrl}": must be a valid loopback HTTP URL.`,
      "Use a loopback origin such as http://127.0.0.1:<port>.",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CloudDelegateError(
      "CONFIG_INVALID",
      `Invalid consoleUrl "${rawUrl}": protocol must be http or https.`,
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new CloudDelegateError(
      "CONFIG_INVALID",
      `Invalid consoleUrl "${rawUrl}": only loopback hosts (127.0.0.1, localhost, [::1]) are permitted.`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CloudDelegateError(
      "CONFIG_INVALID",
      `Invalid consoleUrl "${rawUrl}": embedded credentials are forbidden.`,
    );
  }
  return parsed.origin;
}

const RawConfigSchema = z.object({
  repositories: z
    .array(RepositoryNameSchema)
    .min(1, "At least one allowlisted repository is required."),
  allowedWorkflows: z.array(WorkflowFilenameSchema).optional(),
  consoleUrl: z.string().min(1).optional(),
  consoleWriteRouting: z
    .enum([CONSOLE_WRITE_ROUTING.directGitHub, CONSOLE_WRITE_ROUTING.consoleFirst])
    .default(DEFAULT_CONSOLE_WRITE_ROUTING),
  consoleProbeTimeoutMs: z
    .number()
    .int()
    .min(MIN_CONSOLE_PROBE_TIMEOUT_MS)
    .max(MAX_CONSOLE_PROBE_TIMEOUT_MS)
    .default(DEFAULT_CONSOLE_PROBE_TIMEOUT_MS),
  ghCommand: z.string().min(1).optional(),
  defaultTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
  runCheckIntervalSeconds: z
    .number()
    .int()
    .min(MIN_RUN_CHECK_INTERVAL_SECONDS)
    .max(MAX_RUN_CHECK_INTERVAL_SECONDS)
    .optional(),
  readonlyRun: ReadonlyRunSchema.optional(),
  draftPrRun: BoundedRunSchema.optional(),
  maxActiveTotal: z.number().int().min(MIN_MAX_ACTIVE_TOTAL).max(MAX_ACTIVE_TOTAL_LIMIT).optional(),
  factsCommand: z
    .array(
      z
        .string()
        .min(1)
        .refine((part) => !UNSAFE_CMD_CHARS.test(part), "Must be one line without NUL bytes."),
    )
    .min(1)
    .optional(),
  apiReserve: z.number().int().min(0).default(DEFAULT_API_RESERVE),
  publicStartsEnabled: z.boolean().default(DEFAULT_PUBLIC_STARTS_ENABLED),
  campaignExclusionLabels: z
    .array(z.string().trim().min(1))
    .default(DEFAULT_CAMPAIGN_EXCLUSION_LABELS),
});

export type WarningPort = (message: string) => void;

export function describeSchemaIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
      return `${path}${issue.message}`;
    })
    .join("; ");
}

function warnAboutUnknownKeys(decoded: unknown, warn: WarningPort): void {
  const unknownKeys = Object.keys(Object(decoded)).filter(
    (key) => !Object.hasOwn(RawConfigSchema.shape, key),
  );
  if (unknownKeys.length === 0) return;
  warn(`Ignoring unknown keys in the cloud-delegate config: ${unknownKeys.join(", ")}.`);
}

export function parseCloudDelegateConfig(
  rawJson: string,
  warn: WarningPort = writeStderr,
): Omit<ResolvedCloudDelegateConfig, "source" | "configPath"> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CloudDelegateError(
      "CONFIG_INVALID",
      `Invalid cloud-delegate config JSON: ${detail}`,
      "Fix JSON syntax in your cloud-delegate config file.",
    );
  }

  const parsed = RawConfigSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new CloudDelegateError(
      "CONFIG_INVALID",
      `Invalid cloud-delegate config (${parsed.error.issues.length} issue(s)): ${describeSchemaIssues(parsed.error)}`,
      'Ensure config JSON contains non-empty "repositories" in owner/name format.',
    );
  }

  warnAboutUnknownKeys(decoded, warn);

  const ghCommand = (parsed.data.ghCommand ?? DEFAULT_GH_COMMAND).trim();
  if (ghCommand === "" || UNSAFE_CMD_CHARS.test(ghCommand)) {
    throw new CloudDelegateError("CONFIG_INVALID", "Invalid ghCommand in cloud-delegate config.");
  }

  const repositories = dedupeCaseInsensitive(parsed.data.repositories, "repository");
  const allowedWorkflows = dedupeCaseInsensitive(
    parsed.data.allowedWorkflows ?? [...DEFAULT_ALLOWED_WORKFLOWS],
    "workflow",
  );
  const consoleUrl =
    parsed.data.consoleUrl === undefined
      ? undefined
      : validateLoopbackConsoleUrl(parsed.data.consoleUrl.trim());

  return {
    repositories,
    allowedWorkflows,
    ...(consoleUrl === undefined ? {} : { consoleUrl }),
    consoleWriteRouting: parsed.data.consoleWriteRouting,
    consoleProbeTimeoutMs: parsed.data.consoleProbeTimeoutMs,
    ghCommand,
    defaultTimeoutMs: parsed.data.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    runCheckIntervalSeconds:
      parsed.data.runCheckIntervalSeconds ?? DEFAULT_RUN_CHECK_INTERVAL_SECONDS,
    readonlyRun: parsed.data.readonlyRun,
    draftPrRun: parsed.data.draftPrRun,
    ...(parsed.data.maxActiveTotal === undefined
      ? {}
      : { maxActiveTotal: parsed.data.maxActiveTotal }),
    factsCommand: parsed.data.factsCommand,
    apiReserve: parsed.data.apiReserve,
    publicStartsEnabled: parsed.data.publicStartsEnabled,
    campaignExclusionLabels: parsed.data.campaignExclusionLabels,
  };
}

function dedupeCaseInsensitive(values: readonly string[], label: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) {
      throw new CloudDelegateError(
        "CONFIG_INVALID",
        `Duplicate ${label} in cloud-delegate config: ${value}`,
      );
    }
    seen.add(key);
    out.push(value);
  }
  return out;
}

function findAllowedRepository(
  config: ResolvedCloudDelegateConfig,
  repository: string,
): string | undefined {
  return config.repositories.find((r) => r.toLowerCase() === repository.toLowerCase());
}

export function isRepositoryAllowed(
  config: ResolvedCloudDelegateConfig,
  repository: string,
): boolean {
  return findAllowedRepository(config, repository) !== undefined;
}

export function assertRepositoryAllowed(
  config: ResolvedCloudDelegateConfig,
  repository: string,
): string {
  const trimmed = repository.trim();
  if (!RepositoryNameSchema.safeParse(trimmed).success) {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid repository "${repository}": expected owner/name.`,
      "Pass a repository in owner/name format, e.g. acme/demo-app.",
    );
  }
  const match = findAllowedRepository(config, trimmed);
  if (match === undefined) {
    const location =
      config.configPath ?? "~/.config/cloud-delegate/config.json (or $CLOUD_DELEGATE_CONFIG)";
    const hint =
      config.repositories.length === 0
        ? `No allowlisted repositories loaded. Create ${location}, set ${CONFIG_ENV_VAR}, and run "cloud-delegate targets" to verify.`
        : `Add "${trimmed}" to "repositories" in ${location} or choose one of: ${config.repositories.join(", ")}.`;
    throw new CloudDelegateError(
      "ALLOWLIST_DENIED",
      `Repository "${trimmed}" is not in the configured allowlist (${config.repositories.length} configured).`,
      hint,
    );
  }
  return match;
}

export function assertWorkflowAllowed(
  config: ResolvedCloudDelegateConfig,
  workflow: string,
): string {
  const allowedHint =
    config.allowedWorkflows.length === 0
      ? 'No allowedWorkflows configured (fail-closed default). Add workflow filenames to "allowedWorkflows" in your cloud-delegate config and run "cloud-delegate targets" to verify.'
      : `Allowed workflows: ${config.allowedWorkflows.join(", ")}. Run "cloud-delegate targets" to inspect config.`;
  const trimmed = workflow.trim();
  if (!VALID_WORKFLOW.test(trimmed) || trimmed.includes("..")) {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid workflow "${workflow}": expected a .yml or .yaml filename.`,
      allowedHint,
    );
  }
  const match = config.allowedWorkflows.find((w) => w.toLowerCase() === trimmed.toLowerCase());
  if (match === undefined) {
    throw new CloudDelegateError(
      "ALLOWLIST_DENIED",
      `Workflow "${trimmed}" is not in the configured workflow allowlist.`,
      allowedHint,
    );
  }
  return match;
}

const defaultFsPort: ConfigFsPort = {
  async readFile(path: string): Promise<string | undefined> {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  },
};

const defaultEnvPort: ConfigEnvPort = {
  get: (name) => process.env[name],
  homedir: () => homedir(),
};

export interface LoadCloudDelegateConfigOptions {
  readonly configPath?: string | undefined;
  readonly fs?: ConfigFsPort | undefined;
  readonly env?: ConfigEnvPort | undefined;
  readonly warn?: WarningPort | undefined;
}

function defaultConfigPath(env: ConfigEnvPort = defaultEnvPort): string {
  const xdg = env.get("XDG_CONFIG_HOME")?.trim();
  if (xdg !== undefined && xdg !== "") {
    return join(xdg, "cloud-delegate", "config.json");
  }
  return join(env.homedir(), ".config", "cloud-delegate", "config.json");
}

export async function loadCloudDelegateConfig(
  options: LoadCloudDelegateConfigOptions = {},
): Promise<ResolvedCloudDelegateConfig> {
  const fs = options.fs ?? defaultFsPort;
  const env = options.env ?? defaultEnvPort;
  const explicitPath = options.configPath ?? env.get(CONFIG_ENV_VAR)?.trim();
  const targetPath =
    explicitPath !== undefined && explicitPath !== "" ? explicitPath : defaultConfigPath(env);
  const raw = await fs.readFile(targetPath);

  if (raw === undefined) {
    if (explicitPath !== undefined && explicitPath !== "") {
      throw new CloudDelegateError(
        "CONFIG_NOT_FOUND",
        `Configured cloud-delegate config file not found: ${explicitPath}`,
        `Verify the path passed to --config or ${CONFIG_ENV_VAR}.`,
      );
    }
    return {
      source: "empty",
      configPath: targetPath,
      repositories: [],
      allowedWorkflows: [...DEFAULT_ALLOWED_WORKFLOWS],
      consoleWriteRouting: DEFAULT_CONSOLE_WRITE_ROUTING,
      consoleProbeTimeoutMs: DEFAULT_CONSOLE_PROBE_TIMEOUT_MS,
      ghCommand: DEFAULT_GH_COMMAND,
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
      runCheckIntervalSeconds: DEFAULT_RUN_CHECK_INTERVAL_SECONDS,
      apiReserve: DEFAULT_API_RESERVE,
      publicStartsEnabled: DEFAULT_PUBLIC_STARTS_ENABLED,
      campaignExclusionLabels: DEFAULT_CAMPAIGN_EXCLUSION_LABELS,
    };
  }

  const parsed = parseCloudDelegateConfig(raw, options.warn);
  return {
    source: "file",
    configPath: targetPath,
    ...parsed,
  };
}
