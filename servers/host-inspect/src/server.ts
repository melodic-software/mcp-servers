import { fileURLToPath } from "node:url";

import { createStdioDescriptor, type ServerDescriptor } from "@melodic-software/harness-registrar";
import type { SkillCatalog } from "@melodic-software/mcp-skills";
import {
  createMcpServerWithSkills,
  errorResponse,
  structuredJsonResponse,
} from "@melodic-software/mcp-skills/sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  type ConfigEnvPort,
  type ConfigFsPort,
  loadHostInspectConfig,
  type ResolvedHostInspectConfig,
  type TargetConfig,
} from "./config.ts";
import { type ExecPort, formatExecError, nodeExecPort, runSshProbe } from "./exec.ts";
import { probeHostHealth } from "./probes/health.ts";
import { probeHostHygiene } from "./probes/hygiene.ts";
import { DEFAULT_SYSTEMD_UNIT_TYPES, SYSTEMD_UNIT_TYPES } from "./probes/hygiene-scripts.ts";
import { probeActiveProcesses } from "./probes/processes.ts";
import { execFailed, runPowerShellProbe } from "./probes/shell-exec.ts";
import {
  DEFAULT_MAX_DIRTY_PATHS,
  DEFAULT_MAX_REPOS,
  MAX_DIRTY_PATHS,
  MAX_REPOS_LIMIT,
  probeGitWorkspaces,
} from "./probes/workspaces.ts";

export const SERVER_NAME = "host-inspect-mcp";
export const SERVER_VERSION = "0.1.0";

export const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
export const DEFAULT_ENTRY_PATH = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const SERVER_INSTRUCTIONS =
  "Read-only, pull-on-demand host inspection across local, SSH, and WSL-interop targets: " +
  "configured targets, OS/CPU/RAM/disk/battery health, redacted active processes (never argv/env), " +
  "read-only Git workspace status (zero network fetches), and host hygiene summaries with zero idle overhead.";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const TargetSummarySchema = z.object({
  name: z.string(),
  label: z.string().optional(),
  transport: z.string(),
  os: z.string(),
  hasReposRoot: z.boolean(),
  worktreeRootCount: z.number().int(),
  reachable: z.boolean().optional(),
  latencyMs: z.number().optional(),
  error: z.string().optional(),
});

const LIST_TARGETS_OUTPUT_SCHEMA = {
  configSource: z.string(),
  targets: z.array(TargetSummarySchema),
};

const PROBE_RESULTS_OUTPUT_SCHEMA = {
  configSource: z.string(),
  results: z.array(z.record(z.string(), z.unknown())),
};

const WORKSPACE_RESULTS_OUTPUT_SCHEMA = {
  configSource: z.string(),
  results: z.array(
    z.looseObject({
      target: z.string(),
      truncated: z.boolean().describe("True when discovery found more than maxRepos repositories."),
      partial: z.boolean().optional(),
    }),
  ),
};

export interface CreateHostInspectServerOptions {
  readonly config?: ResolvedHostInspectConfig | undefined;
  readonly configPath?: string | undefined;
  readonly fs?: ConfigFsPort | undefined;
  readonly env?: ConfigEnvPort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly skillsDir?: string | undefined;
  readonly skillCatalog?: SkillCatalog | undefined;
  readonly enableSkillsExtension?: boolean | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

function selectTargets(
  config: ResolvedHostInspectConfig,
  targetName: string | undefined,
):
  | { readonly ok: true; readonly targets: readonly TargetConfig[] }
  | { readonly ok: false; readonly message: string } {
  if (targetName === undefined || targetName.trim() === "") {
    return { ok: true, targets: config.targets };
  }
  const normalized = targetName.trim().toLowerCase();
  const match = config.targets.find((t) => t.name.toLowerCase() === normalized);
  if (match === undefined) {
    const names = config.targets.map((t) => t.name).join(", ");
    return { ok: false, message: `Unknown target "${targetName}". Available targets: ${names}` };
  }
  return { ok: true, targets: [match] };
}

async function checkTargetReachability(
  target: TargetConfig,
  exec: ExecPort,
): Promise<{ readonly reachable: boolean; readonly latencyMs: number; readonly error?: string }> {
  const startedAt = Date.now();
  if (target.transport === "local") {
    return { reachable: true, latencyMs: Date.now() - startedAt };
  }
  const res =
    target.transport === "wsl-interop"
      ? await runPowerShellProbe(exec, target, "Write-Output 'host-inspect-ok'")
      : await runSshProbe(exec, target, "echo host-inspect-ok");
  const latencyMs = Date.now() - startedAt;
  if (execFailed(res)) {
    return { reachable: false, latencyMs, error: formatExecError(res) };
  }
  return { reachable: true, latencyMs };
}

export function createHostInspectServer(options: CreateHostInspectServerOptions = {}): McpServer {
  const exec = options.exec ?? nodeExecPort;
  const resolveConfig = async (): Promise<ResolvedHostInspectConfig> =>
    options.config ??
    (await loadHostInspectConfig({
      configPath: options.configPath,
      fs: options.fs,
      env: options.env,
    }));

  const probeTargets = async (
    targetName: string | undefined,
    probe: (target: TargetConfig) => Promise<unknown>,
  ) => {
    try {
      const config = await resolveConfig();
      const selected = selectTargets(config, targetName);
      if (!selected.ok) {
        return errorResponse(selected.message);
      }
      const results = await Promise.all(selected.targets.map((target) => probe(target)));
      return structuredJsonResponse({ configSource: config.source, results });
    } catch (error) {
      return errorResponse(error instanceof Error ? error.message : String(error));
    }
  };

  return createMcpServerWithSkills(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      instructions: SERVER_INSTRUCTIONS,
      defaultSkillsDir: DEFAULT_SKILLS_DIR,
    },
    options,
    (server) => {
      server.registerTool(
        "host_inspect_list_targets",
        {
          description:
            "Lists configured inspection targets (or implicit local host) with optional live SSH reachability check.",
          inputSchema: {
            checkReachability: z
              .boolean()
              .optional()
              .describe(
                "When true, probes each target on demand for live reachability and latency.",
              ),
          },
          outputSchema: LIST_TARGETS_OUTPUT_SCHEMA,
          annotations: READ_ONLY_ANNOTATIONS,
        },
        async ({ checkReachability }) => {
          try {
            const config = await resolveConfig();
            const targets = await Promise.all(
              config.targets.map(async (target) => {
                const base = {
                  name: target.name,
                  ...(target.label === undefined ? {} : { label: target.label }),
                  transport: target.transport,
                  os: target.os,
                  hasReposRoot: target.reposRoot !== undefined,
                  worktreeRootCount: target.worktreeRoots.length,
                };
                if (!checkReachability) {
                  return base;
                }
                const status = await checkTargetReachability(target, exec);
                return { ...base, ...status };
              }),
            );
            return structuredJsonResponse({ configSource: config.source, targets });
          } catch (error) {
            return errorResponse(error instanceof Error ? error.message : String(error));
          }
        },
      );

      server.registerTool(
        "host_inspect_get_health",
        {
          description:
            "Returns on-demand OS, kernel, uptime, CPU/load, memory, disk, and battery/AC health. Omit target to query all configured hosts concurrently.",
          inputSchema: {
            target: z
              .string()
              .optional()
              .describe("Optional target name from host_inspect_list_targets."),
          },
          outputSchema: PROBE_RESULTS_OUTPUT_SCHEMA,
          annotations: READ_ONLY_ANNOTATIONS,
        },
        ({ target }) => probeTargets(target, (item) => probeHostHealth(item, { exec })),
      );

      server.registerTool(
        "host_inspect_get_active_processes",
        {
          description:
            "Returns top active processes (pid, name, cpuPercent, memoryMb, elapsed) with command-line arguments and environment variables strictly redacted.",
          inputSchema: {
            target: z
              .string()
              .optional()
              .describe("Optional target name from host_inspect_list_targets."),
            filter: z
              .string()
              .optional()
              .describe("Optional case-insensitive process name substring filter."),
            sortBy: z.enum(["cpu", "memory"]).optional().describe("Sort order (default: cpu)."),
            limit: z
              .number()
              .int()
              .min(1)
              .max(100)
              .optional()
              .describe("Maximum processes per target (default: 20)."),
          },
          outputSchema: PROBE_RESULTS_OUTPUT_SCHEMA,
          annotations: READ_ONLY_ANNOTATIONS,
        },
        ({ target, filter, sortBy, limit }) =>
          probeTargets(target, (item) =>
            probeActiveProcesses(item, { exec, filter, sortBy, limit }),
          ),
      );

      server.registerTool(
        "host_inspect_get_git_workspaces",
        {
          description:
            "Returns read-only Git repository and linked worktree status (branch, dirty count, ahead/behind) under configured roots with zero network fetches. Targets with more than maxRepos repositories report truncated=true and partial=true.",
          inputSchema: {
            target: z
              .string()
              .optional()
              .describe("Optional target name from host_inspect_list_targets."),
            includeClean: z
              .boolean()
              .optional()
              .describe(
                "When false (default), omits clean repositories on main/master with no ahead/behind delta.",
              ),
            maxRepos: z
              .number()
              .int()
              .min(1)
              .max(MAX_REPOS_LIMIT)
              .default(DEFAULT_MAX_REPOS)
              .describe(
                `Maximum repositories to inspect per target (default: ${DEFAULT_MAX_REPOS}).`,
              ),
            includeDirtyPaths: z
              .boolean()
              .optional()
              .describe(
                "When true, adds repo-relative dirtyPaths (never contents) and dirtyPathsTruncated to each inspected repository (default: false).",
              ),
            maxDirtyPaths: z
              .number()
              .int()
              .min(1)
              .max(MAX_DIRTY_PATHS)
              .optional()
              .describe(
                `Maximum dirty paths per repository when includeDirtyPaths is true (default: ${DEFAULT_MAX_DIRTY_PATHS}).`,
              ),
          },
          outputSchema: WORKSPACE_RESULTS_OUTPUT_SCHEMA,
          annotations: READ_ONLY_ANNOTATIONS,
        },
        ({ target, includeClean, maxRepos, includeDirtyPaths, maxDirtyPaths }) =>
          probeTargets(target, (item) =>
            probeGitWorkspaces(item, {
              exec,
              includeClean,
              maxRepos,
              includeDirtyPaths,
              maxDirtyPaths,
            }),
          ),
      );

      server.registerTool(
        "host_inspect_get_hygiene",
        {
          description:
            "Returns on-demand read-only host hygiene summaries: systemd user timers, failed units, and 24-hour journal errors (scoped by systemdUnitTypes) on Linux, WSL/Docker VHDX files and Scheduled Tasks on Windows, and stale [gone] local Git branches across configured reposRoot with zero network fetches.",
          inputSchema: {
            target: z
              .string()
              .optional()
              .describe("Optional target name from host_inspect_list_targets."),
            systemdUnitTypes: z
              .array(z.enum(SYSTEMD_UNIT_TYPES))
              .min(1)
              .max(SYSTEMD_UNIT_TYPES.length)
              .optional()
              .describe(
                `Optional Linux systemd user unit types to include in failed-unit and 24-hour journal error checks (default: ${DEFAULT_SYSTEMD_UNIT_TYPES.join(", ")}). Deduplicated in canonical order (${SYSTEMD_UNIT_TYPES.join(", ")}). Ignored on non-Linux targets.`,
              ),
            taskAuthor: z
              .string()
              .max(120)
              .optional()
              .describe(
                "Optional case-insensitive substring filter for Windows Scheduled Task Author.",
              ),
            includeHealthyTasks: z
              .boolean()
              .optional()
              .describe(
                "When false (default), lists only Windows Scheduled Tasks whose LastTaskResult indicates failure (excluding 0 and informational SCHED_S_* codes: running, ready, disabled, never-run); when true, includes healthy matching tasks.",
              ),
          },
          outputSchema: PROBE_RESULTS_OUTPUT_SCHEMA,
          annotations: READ_ONLY_ANNOTATIONS,
        },
        ({ target, systemdUnitTypes, taskAuthor, includeHealthyTasks }) =>
          probeTargets(target, (item) =>
            probeHostHygiene(item, { exec, systemdUnitTypes, taskAuthor, includeHealthyTasks }),
          ),
      );
    },
  );
}

export interface CreateHostInspectDescriptorOptions {
  readonly name?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly requiresInteractiveApproval?: boolean;
  readonly emitsUserInteractionMeta?: boolean;
}

export function createHostInspectDescriptor(
  options: CreateHostInspectDescriptorOptions = {},
): ServerDescriptor {
  const isDefaultLaunch = options.command === undefined && options.args === undefined;
  const {
    requiresInteractiveApproval = isDefaultLaunch ? false : undefined,
    emitsUserInteractionMeta,
  } = options;

  return createStdioDescriptor({
    name: options.name ?? "host-inspect",
    command: options.command ?? process.execPath,
    args: options.args ?? [DEFAULT_ENTRY_PATH],
    ...(options.env === undefined ? {} : { env: options.env }),
    description:
      "Read-only, pull-on-demand host health, redacted process, Git workspace, and host hygiene inspection across local, SSH, and WSL-interop targets.",
    capabilities: {
      ...(requiresInteractiveApproval === undefined ? {} : { requiresInteractiveApproval }),
      ...(emitsUserInteractionMeta === undefined ? {} : { emitsUserInteractionMeta }),
      eagerContextWarning: true,
    },
  });
}

export {
  CONFIG_ENV_VAR,
  DEFAULT_SSH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  loadHostInspectConfig,
  parseHostInspectConfig,
  type ResolvedHostInspectConfig,
  type TargetConfig,
} from "./config.ts";
