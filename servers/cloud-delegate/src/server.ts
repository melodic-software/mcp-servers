import { fileURLToPath } from "node:url";

import { createStdioDescriptor, type ServerDescriptor } from "@melodic-software/harness-registrar";
import { loadSkillCatalog, type SkillCatalog } from "@melodic-software/mcp-skills";
import { registerSkillCatalog } from "@melodic-software/mcp-skills/sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  type ConfigEnvPort,
  type ConfigFsPort,
  isDeleteEnabledFromEnv,
  isDispatchEnabledFromEnv,
  loadCloudDelegateConfig,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
import {
  type CloudDelegateService,
  createCloudDelegateService,
  DEFAULT_ARTIFACT_MAX_CHARS,
} from "./core.ts";
import { formatDiagnosticError } from "./errors.ts";
import type { ConsolePort, ExecPort, FetchPort, GitHubPort } from "./port-types.ts";
import { errorResponse, jsonResponse } from "./response.ts";
import { writeStderr } from "./stderr.ts";

export const SERVER_NAME = "cloud-delegate-mcp";
export const SERVER_VERSION = "0.1.0";

export const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

const SERVER_INSTRUCTIONS =
  "Harness- and vendor-agnostic cloud workflow delegation over allowlisted repositories. " +
  "Exposes read-only status, waiting, and artifact tools by default; " +
  "workflow dispatch, issue delegation, and run cancellation require --allow-dispatch, and " +
  "irreversible run deletion requires explicit --allow-delete.";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const DISPATCH_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

const CANCEL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const DELETE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const REQUIRES_USER_INTERACTION_KEY = "anthropic/requiresUserInteraction";

const REQUIRES_USER_INTERACTION_META = Object.freeze({
  [REQUIRES_USER_INTERACTION_KEY]: true,
});

const TargetKindSchema = z.enum(["issue", "pr", "run"]);

export interface CreateCloudDelegateServerOptions {
  readonly allowDispatch?: boolean | undefined;
  readonly allowDelete?: boolean | undefined;
  readonly config?: ResolvedCloudDelegateConfig | undefined;
  readonly configPath?: string | undefined;
  readonly fs?: ConfigFsPort | undefined;
  readonly env?: ConfigEnvPort | undefined;
  readonly github?: GitHubPort | undefined;
  readonly console?: ConsolePort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly fetchImpl?: FetchPort | undefined;
  readonly skillsDir?: string | undefined;
  readonly skillCatalog?: SkillCatalog | undefined;
  readonly enableSkillsExtension?: boolean | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

export function createCloudDelegateServer(
  options: CreateCloudDelegateServerOptions = {},
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const allowDispatch = Boolean(options.allowDispatch);
  const allowDelete = Boolean(options.allowDelete);

  const resolveService = async (): Promise<CloudDelegateService> => {
    const config =
      options.config ??
      (await loadCloudDelegateConfig({
        configPath: options.configPath,
        fs: options.fs,
        env: options.env,
      }));
    return createCloudDelegateService({
      config,
      github: options.github,
      console: options.console,
      exec: options.exec,
      fetchImpl: options.fetchImpl,
    });
  };

  const runTool = async (fn: (service: CloudDelegateService) => Promise<unknown> | unknown) => {
    try {
      const service = await resolveService();
      return jsonResponse(await fn(service));
    } catch (error) {
      return errorResponse(formatDiagnosticError(error));
    }
  };

  server.registerTool(
    "list_cloud_targets",
    {
      description:
        "Lists allowlisted repositories, allowed workflow filenames, and whether a local loopback console is configured.",
      inputSchema: {},
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () => runTool((service) => ({ ...service.listTargets(), allowDispatch, allowDelete })),
  );

  server.registerTool(
    "get_cloud_status",
    {
      description:
        "Returns live status for a delegated GitHub issue (including native Sub-Issues), pull request, or Actions workflow run.",
      inputSchema: {
        repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
        kind: TargetKindSchema.describe("Target resource kind: issue, pr, or run."),
        id: z.number().int().positive().describe("Issue number, PR number, or workflow run ID."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ repository, kind, id }) => runTool((service) => service.getStatus({ repository, kind, id })),
  );

  server.registerTool(
    "await_cloud_event",
    {
      description:
        "Waits until a workflow run completes or a pull request changes, or until the timeout passes, then returns its status. Call it again after a timeout; do not add your own loop.",
      inputSchema: {
        repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
        kind: TargetKindSchema.exclude(["issue"]).describe("Target resource kind: pr or run."),
        id: z.number().int().positive().describe("PR number or workflow run ID."),
        events: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional pull request event names to listen for."),
        timeoutSeconds: z
          .number()
          .int()
          .min(1)
          .max(3600)
          .optional()
          .describe("Maximum seconds to wait for an event (default: 300)."),
        fetchStatusAfter: z
          .boolean()
          .optional()
          .describe(
            "When true (default), fetches fresh resource status after the event or timeout.",
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ repository, kind, id, events, timeoutSeconds, fetchStatusAfter }, extra) =>
      runTool((service) =>
        service.awaitEvent({
          repository,
          kind,
          id,
          events,
          timeoutSeconds,
          fetchStatusAfter,
          signal: extra.signal,
        }),
      ),
  );

  server.registerTool(
    "list_cloud_artifacts",
    {
      description:
        "Lists structured artifacts attached to an issue, pull request, or Actions workflow run.",
      inputSchema: {
        repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
        kind: TargetKindSchema.describe("Target resource kind: issue, pr, or run."),
        id: z.number().int().positive().describe("Issue number, PR number, or workflow run ID."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ repository, kind, id }) =>
      runTool((service) => service.listArtifacts({ repository, kind, id })),
  );

  server.registerTool(
    "fetch_cloud_artifact",
    {
      description:
        "Reads the text content of an issue artifact, pull request artifact, or Actions workflow run artifact (via local console when reachable, with automatic gh zip fallback).",
      inputSchema: {
        repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
        kind: TargetKindSchema.describe("Target resource kind: issue, pr, or run."),
        id: z.number().int().positive().describe("Issue number, PR number, or workflow run ID."),
        artifactId: z
          .number()
          .int()
          .positive()
          .describe("Artifact number (for issue/pr) or artifact ID (for run)."),
        entry: z
          .string()
          .optional()
          .describe("Optional zip entry path when reading an Actions run artifact."),
        maxChars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `Maximum characters to return before truncating with metadata and steering guidance (default: ${DEFAULT_ARTIFACT_MAX_CHARS}).`,
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    ({ repository, kind, id, artifactId, entry, maxChars }) =>
      runTool((service) =>
        service.fetchArtifact({ repository, kind, id, artifactId, entry, maxChars }),
      ),
  );

  if (allowDispatch) {
    server.registerTool(
      "dispatch_cloud_workflow",
      {
        description:
          "Dispatches an allowlisted GitHub Actions workflow on an allowlisted repository and returns workflow run details.",
        inputSchema: {
          repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
          workflow: z.string().min(5).describe("Allowlisted workflow filename (.yml or .yaml)."),
          ref: z.string().optional().describe("Git ref to dispatch against (default: main)."),
          inputs: z
            .record(z.string(), z.string())
            .optional()
            .describe("Optional workflow_dispatch input key/value strings."),
          contextRepos: z
            .array(z.string().min(3))
            .optional()
            .describe(
              "Optional same-owner read-only context repository slugs (auto-resolved to verified numeric repository IDs).",
            ),
          prefetchUrls: z
            .array(z.string().min(8))
            .optional()
            .describe(
              "Optional HTTPS documentation URLs to prefetch deterministically before sandbox startup.",
            ),
        },
        annotations: DISPATCH_ANNOTATIONS,
        _meta: REQUIRES_USER_INTERACTION_META,
      },
      ({ repository, workflow, ref, inputs, contextRepos, prefetchUrls }) =>
        runTool((service) =>
          service.dispatchWorkflow({
            repository,
            workflow,
            ref,
            inputs,
            contextRepos,
            prefetchUrls,
          }),
        ),
    );

    server.registerTool(
      "delegate_cloud_issue",
      {
        description:
          "Creates a scoped GitHub issue, optionally links it as a native Sub-Issue, applies trigger labels, and optionally dispatches an allowlisted cloud workflow.",
        inputSchema: {
          repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
          title: z.string().min(1).describe("Issue title."),
          body: z.string().describe("Scoped task brief and acceptance criteria."),
          labels: z.array(z.string()).optional().describe("Initial issue labels."),
          parentIssueNumber: z
            .number()
            .int()
            .positive()
            .optional()
            .describe("Optional parent issue number to link via native GitHub Sub-Issues."),
          triggerLabels: z
            .array(z.string())
            .optional()
            .describe("Optional command labels applied after issue creation."),
          workflow: z
            .string()
            .optional()
            .describe("Optional allowlisted workflow filename to dispatch after issue creation."),
          ref: z.string().optional().describe("Git ref for workflow dispatch (default: main)."),
          inputs: z
            .record(z.string(), z.string())
            .optional()
            .describe("Optional workflow_dispatch inputs."),
          contextRepos: z
            .array(z.string().min(3))
            .optional()
            .describe(
              "Optional same-owner read-only context repository slugs (auto-resolved to verified numeric repository IDs).",
            ),
          prefetchUrls: z
            .array(z.string().min(8))
            .optional()
            .describe("Optional HTTPS documentation URLs to prefetch for the dispatched workflow."),
          includeIssueNumberInput: z
            .boolean()
            .optional()
            .describe(
              'When true (default), injects "issue-number" (or issueNumberInputKey) into dispatched workflow inputs.',
            ),
          issueNumberInputKey: z
            .string()
            .optional()
            .describe('Workflow input key for the created issue number (default: "issue-number").'),
        },
        annotations: DISPATCH_ANNOTATIONS,
        _meta: REQUIRES_USER_INTERACTION_META,
      },
      (args) => runTool((service) => service.delegateIssue(args)),
    );

    server.registerTool(
      "cancel_cloud_run",
      {
        description: "Cancels an in-progress Actions workflow run on an allowlisted repository.",
        inputSchema: {
          repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
          runId: z.number().int().positive().describe("Workflow run ID to cancel."),
        },
        annotations: CANCEL_ANNOTATIONS,
        _meta: REQUIRES_USER_INTERACTION_META,
      },
      ({ repository, runId }) => runTool((service) => service.cancelRun({ repository, runId })),
    );
  }

  if (allowDelete) {
    server.registerTool(
      "delete_cloud_run",
      {
        description:
          "IRREVERSIBLE: Permanently deletes a completed Actions workflow run and destroys all its logs and artifacts on an allowlisted repository.",
        inputSchema: {
          repository: z.string().min(3).describe("Allowlisted repository in owner/name format."),
          runId: z.number().int().positive().describe("Workflow run ID to permanently delete."),
        },
        annotations: DELETE_ANNOTATIONS,
        _meta: REQUIRES_USER_INTERACTION_META,
      },
      ({ repository, runId }) => runTool((service) => service.deleteRun({ repository, runId })),
    );
  }

  const catalog =
    options.skillCatalog ??
    loadSkillCatalog(options.skillsDir ?? DEFAULT_SKILLS_DIR, {
      log: options.log ?? writeStderr,
      logPrefix: SERVER_NAME,
    });

  registerSkillCatalog(
    server,
    catalog,
    options.enableSkillsExtension === undefined
      ? {}
      : { enableSkillsExtension: options.enableSkillsExtension },
  );

  return server;
}

export interface CreateCloudDelegateDescriptorOptions {
  readonly name?: string | undefined;
  readonly command?: string | undefined;
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly allowDispatch?: boolean | undefined;
  readonly allowDelete?: boolean | undefined;
}

export function createCloudDelegateDescriptor(
  options: CreateCloudDelegateDescriptorOptions = {},
): ServerDescriptor {
  const envAllowsDispatch = isDispatchEnabledFromEnv(options.env);
  const envAllowsDelete = isDeleteEnabledFromEnv(options.env);
  const argsAllowDispatch = options.args?.includes("--allow-dispatch") ?? false;
  const argsAllowDelete = options.args?.includes("--allow-delete") ?? false;
  const allowDispatch = Boolean(options.allowDispatch) || envAllowsDispatch || argsAllowDispatch;
  const allowDelete = Boolean(options.allowDelete) || envAllowsDelete || argsAllowDelete;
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
      : "Read-only cloud delegation inspection, waiting, and artifact reader MCP server.",
    capabilities: {
      requiresInteractiveApproval: hasMutations,
      eagerContextWarning: true,
    },
  });
}

export {
  ALLOW_DELETE_ENV_VAR,
  ALLOW_DISPATCH_ENV_VAR,
  CONFIG_ENV_VAR,
  DEFAULT_ALLOWED_WORKFLOWS,
  DEFAULT_GH_COMMAND,
  DEFAULT_TIMEOUT_MS,
  DELETE_ENABLED_ENV_VAR,
  DISPATCH_ENABLED_ENV_VAR,
  isDeleteEnabledFromEnv,
  isDispatchEnabledFromEnv,
  loadCloudDelegateConfig,
  parseCloudDelegateConfig,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
export {
  type AwaitCloudEventInput,
  type AwaitCloudEventResult,
  buildGitHubResourceUrl,
  CloudDelegateError,
  type CloudDelegateErrorCode,
  type CloudDelegateService,
  type CloudRunActionInput,
  type CloudStatusResult,
  type CloudTargetKind,
  type CloudTargetsSummary,
  createCloudDelegateService,
  DEFAULT_ARTIFACT_MAX_CHARS,
  DEFAULT_PR_EVENTS,
  type DelegateCloudIssueInput,
  type DelegateCloudIssueResult,
  type DispatchCloudWorkflowInput,
  type FetchCloudArtifactInput,
  type FetchCloudArtifactResult,
  type GetCloudStatusInput,
  type ListCloudArtifactsInput,
} from "./core.ts";
export { MAX_PROMPT_CHARS } from "./dispatch-context.ts";
