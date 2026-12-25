import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

export const CONFIG_ENV_VAR = "CLOUD_DELEGATE_CONFIG";
export const ALLOW_DISPATCH_ENV_VAR = "CLOUD_DELEGATE_ALLOW_DISPATCH";
export const DEFAULT_GH_COMMAND = "gh";
export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_ALLOWED_WORKFLOWS: readonly string[] = Object.freeze([
  "on-ad-hoc-agent.yml",
  "on-issue-triage.yml",
  "on-command-label.yml",
]);

const VALID_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const VALID_WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.(?:yml|yaml)$/i;
const UNSAFE_CMD_CHARS = /[\0\r\n]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

export interface ResolvedCloudDelegateConfig {
  readonly source: "file" | "empty";
  readonly configPath?: string | undefined;
  readonly repositories: readonly string[];
  readonly allowedWorkflows: readonly string[];
  readonly consoleUrl?: string | undefined;
  readonly ghCommand: string;
  readonly defaultTimeoutMs: number;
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
    throw new Error(`Invalid consoleUrl "${rawUrl}": must be a valid loopback HTTP URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid consoleUrl "${rawUrl}": protocol must be http or https.`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `Invalid consoleUrl "${rawUrl}": only loopback hosts (127.0.0.1, localhost, [::1]) are permitted.`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`Invalid consoleUrl "${rawUrl}": embedded credentials are forbidden.`);
  }
  return parsed.origin;
}

const RawConfigSchema = z.object({
  repositories: z
    .array(z.string().regex(VALID_REPO, "Repository must be in owner/name format."))
    .min(1, "At least one allowlisted repository is required."),
  allowedWorkflows: z
    .array(z.string().regex(VALID_WORKFLOW, "Workflow must be a .yml or .yaml filename."))
    .min(1)
    .optional(),
  consoleUrl: z.string().min(1).optional(),
  ghCommand: z.string().min(1).optional(),
  defaultTimeoutMs: z.number().int().min(1000).max(600_000).optional(),
});

export function parseCloudDelegateConfig(
  rawJson: string,
): Omit<ResolvedCloudDelegateConfig, "source" | "configPath"> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawJson);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid cloud-delegate config JSON: ${detail}`);
  }

  const parsed = RawConfigSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new Error(
      `Invalid cloud-delegate config: ${parsed.error.issues[0]?.message ?? "schema"}`,
    );
  }

  const ghCommand = (parsed.data.ghCommand ?? DEFAULT_GH_COMMAND).trim();
  if (ghCommand === "" || UNSAFE_CMD_CHARS.test(ghCommand)) {
    throw new Error("Invalid ghCommand in cloud-delegate config.");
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
    ghCommand,
    defaultTimeoutMs: parsed.data.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

function dedupeCaseInsensitive(values: readonly string[], label: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate ${label} in cloud-delegate config: ${value}`);
    }
    seen.add(key);
    out.push(value);
  }
  return out;
}

export function assertRepositoryAllowed(
  config: ResolvedCloudDelegateConfig,
  repository: string,
): string {
  const trimmed = repository.trim();
  if (!VALID_REPO.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid repository "${repository}": expected owner/name.`);
  }
  const match = config.repositories.find((r) => r.toLowerCase() === trimmed.toLowerCase());
  if (match === undefined) {
    throw new Error(
      `Repository "${trimmed}" is not in the configured allowlist (${config.repositories.length} configured).`,
    );
  }
  return match;
}

export function assertWorkflowAllowed(
  config: ResolvedCloudDelegateConfig,
  workflow: string,
): string {
  const trimmed = workflow.trim();
  if (!VALID_WORKFLOW.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid workflow "${workflow}": expected a .yml or .yaml filename.`);
  }
  const match = config.allowedWorkflows.find((w) => w.toLowerCase() === trimmed.toLowerCase());
  if (match === undefined) {
    throw new Error(`Workflow "${trimmed}" is not in the configured workflow allowlist.`);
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
}

export function defaultConfigPath(env: ConfigEnvPort = defaultEnvPort): string {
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
      throw new Error(`Configured cloud-delegate config file not found: ${explicitPath}`);
    }
    return {
      source: "empty",
      repositories: [],
      allowedWorkflows: [...DEFAULT_ALLOWED_WORKFLOWS],
      ghCommand: DEFAULT_GH_COMMAND,
      defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
    };
  }

  const parsed = parseCloudDelegateConfig(raw);
  return {
    source: "file",
    configPath: targetPath,
    ...parsed,
  };
}
