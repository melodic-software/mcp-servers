import {
  assertRepositoryAllowed,
  assertWorkflowAllowed,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
import { createHttpConsolePort } from "./console-port.ts";
import { resolveContextDispatchInputs } from "./dispatch-context.ts";
import { CloudDelegateError } from "./errors.ts";
import { createGhGitHubPort } from "./github-port.ts";
import type {
  ArtifactSummary,
  AwaitEventResult,
  ConsolePort,
  CreatedIssue,
  DispatchWorkflowResult,
  ExecPort,
  FetchPort,
  GitHubPort,
  IssueStatusSummary,
  PrStatusSummary,
  RunStatusSummary,
} from "./port-types.ts";

export type CloudTargetKind = "issue" | "pr" | "run";

const VALID_REF = /^[A-Za-z0-9._/-]{1,256}$/;
const VALID_INPUT_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const UNSAFE_CHARS = /[\0\r\n]/;

export const DEFAULT_ARTIFACT_MAX_CHARS = 50_000;

export const DEFAULT_PR_EVENTS: readonly string[] = Object.freeze([
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.comment.created.v1",
  "com.github.pull_request.state.changed.v1",
  "com.github.pull_request.check_suite.status.changed.v1",
]);

export interface DispatchCloudWorkflowInput {
  readonly repository: string;
  readonly workflow: string;
  readonly ref?: string | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly contextRepos?: readonly string[] | undefined;
  readonly prefetchUrls?: readonly string[] | undefined;
}

export interface DelegateCloudIssueInput {
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly labels?: readonly string[] | undefined;
  readonly parentIssueNumber?: number | undefined;
  readonly triggerLabels?: readonly string[] | undefined;
  readonly workflow?: string | undefined;
  readonly ref?: string | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly contextRepos?: readonly string[] | undefined;
  readonly prefetchUrls?: readonly string[] | undefined;
  readonly includeIssueNumberInput?: boolean | undefined;
  readonly issueNumberInputKey?: string | undefined;
}

export interface DelegateCloudIssueResult {
  readonly repository: string;
  readonly issue: CreatedIssue;
  readonly parentIssueNumber?: number | undefined;
  readonly linkedSubIssue: boolean;
  readonly triggerLabels: readonly string[];
  readonly dispatch?: DispatchWorkflowResult | undefined;
}

export interface GetCloudStatusInput {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
}

export type CloudStatusResult =
  | { readonly repository: string; readonly kind: "issue"; readonly status: IssueStatusSummary }
  | { readonly repository: string; readonly kind: "pr"; readonly status: PrStatusSummary }
  | { readonly repository: string; readonly kind: "run"; readonly status: RunStatusSummary };

export interface AwaitCloudEventInput {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly events?: readonly string[] | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly fetchStatusAfter?: boolean | undefined;
  readonly preCheckTerminal?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface AwaitCloudEventResult extends AwaitEventResult {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly resourceUrl: string;
  readonly status?: CloudStatusResult["status"] | undefined;
}

export interface ListCloudArtifactsInput {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
}

export interface FetchCloudArtifactInput {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly artifactId: number;
  readonly entry?: string | undefined;
  readonly maxChars?: number | undefined;
}

export interface FetchCloudArtifactResult {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly artifactId: number;
  readonly content: string;
  readonly truncated: boolean;
  readonly totalChars: number;
  readonly totalBytes: number;
  readonly maxChars: number;
  readonly guidance?: string | undefined;
}

export interface CloudRunActionInput {
  readonly repository: string;
  readonly runId: number;
}

export interface CloudTargetsSummary {
  readonly source: ResolvedCloudDelegateConfig["source"];
  readonly configPath?: string | undefined;
  readonly repositories: readonly string[];
  readonly allowedWorkflows: readonly string[];
  readonly consoleConfigured: boolean;
}

export interface CloudDelegateService {
  listTargets(): CloudTargetsSummary;
  dispatchWorkflow(input: DispatchCloudWorkflowInput): Promise<DispatchWorkflowResult>;
  delegateIssue(input: DelegateCloudIssueInput): Promise<DelegateCloudIssueResult>;
  getStatus(input: GetCloudStatusInput): Promise<CloudStatusResult>;
  awaitEvent(input: AwaitCloudEventInput): Promise<AwaitCloudEventResult>;
  listArtifacts(input: ListCloudArtifactsInput): Promise<readonly ArtifactSummary[]>;
  fetchArtifact(input: FetchCloudArtifactInput): Promise<FetchCloudArtifactResult>;
  cancelRun(input: CloudRunActionInput): Promise<{
    readonly repository: string;
    readonly runId: number;
    readonly via: "console" | "github";
    readonly cancelled: true;
  }>;
  deleteRun(input: CloudRunActionInput): Promise<{
    readonly repository: string;
    readonly runId: number;
    readonly via: "console" | "github";
    readonly deleted: true;
  }>;
}

export interface CreateCloudDelegateServiceOptions {
  readonly config: ResolvedCloudDelegateConfig;
  readonly github?: GitHubPort | undefined;
  readonly console?: ConsolePort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly fetchImpl?: FetchPort | undefined;
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new CloudDelegateError("USAGE", `Invalid ${label}: expected a positive integer.`);
  }
  return value;
}

function assertValidRef(ref: string): string {
  const trimmed = ref.trim();
  if (!VALID_REF.test(trimmed) || trimmed.includes("..")) {
    throw new CloudDelegateError("USAGE", `Invalid git ref "${ref}".`);
  }
  return trimmed;
}

function sanitizeInputs(
  inputs: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (inputs === undefined) return out;
  for (const [key, value] of Object.entries(inputs)) {
    if (!VALID_INPUT_KEY.test(key)) {
      throw new CloudDelegateError("USAGE", `Invalid workflow input key "${key}".`);
    }
    if (value.includes("\0")) {
      throw new CloudDelegateError("USAGE", `Workflow input "${key}" contains a NUL byte.`);
    }
    out[key] = value;
  }
  return out;
}

function sanitizeLabels(labels: readonly string[] | undefined): string[] {
  if (labels === undefined) return [];
  const out: string[] = [];
  for (const raw of labels) {
    const trimmed = raw.trim();
    if (trimmed === "" || UNSAFE_CHARS.test(trimmed)) {
      throw new CloudDelegateError(
        "USAGE",
        `Invalid label "${raw}".`,
        "Labels must be non-empty single-line strings without NUL bytes.",
      );
    }
    out.push(trimmed);
  }
  return out;
}

function resolvePrEvents(events: readonly string[] | undefined): readonly string[] {
  const chosen = events !== undefined && events.length > 0 ? events : DEFAULT_PR_EVENTS;
  for (const evt of chosen) {
    if (!/^[a-z0-9_.:-]+$/i.test(evt)) {
      throw new CloudDelegateError("USAGE", `Invalid event name "${evt}".`);
    }
  }
  return chosen;
}

function resolveTimeoutSeconds(timeoutSeconds: number | undefined): number {
  const resolved = timeoutSeconds ?? 300;
  if (!Number.isInteger(resolved) || resolved < 1 || resolved > 3600) {
    throw new CloudDelegateError("USAGE", "timeoutSeconds must be an integer between 1 and 3600.");
  }
  return resolved;
}

function validateDelegateInput(
  config: ResolvedCloudDelegateConfig,
  input: DelegateCloudIssueInput,
) {
  const repository = assertRepositoryAllowed(config, input.repository);
  const title = input.title.trim();
  if (title === "" || UNSAFE_CHARS.test(title)) {
    throw new CloudDelegateError(
      "USAGE",
      "Invalid issue title.",
      "Title must be a non-empty single-line string without NUL bytes or line breaks.",
    );
  }
  const workflow =
    input.workflow !== undefined && input.workflow.trim() !== ""
      ? assertWorkflowAllowed(config, input.workflow)
      : undefined;
  const parentIssueNumber =
    input.parentIssueNumber === undefined
      ? undefined
      : assertPositiveInt(input.parentIssueNumber, "parentIssueNumber");
  return {
    repository,
    title,
    labels: sanitizeLabels(input.labels),
    triggerLabels: sanitizeLabels(input.triggerLabels),
    workflow,
    parentIssueNumber,
  };
}

function injectIssueNumberInput(
  baseInputs: Readonly<Record<string, string>>,
  issueNumber: number,
  issueKey: string | undefined,
): Record<string, string> {
  const inputs: Record<string, string> = { ...baseInputs };
  if (issueKey === undefined) return inputs;
  const alreadyPresent =
    inputs[issueKey] !== undefined ||
    inputs["issue-number"] !== undefined ||
    inputs.issue_number !== undefined;
  if (!alreadyPresent) {
    inputs[issueKey] = String(issueNumber);
  }
  return inputs;
}

async function prepareDelegateDispatch(options: {
  readonly repository: string;
  readonly input: DelegateCloudIssueInput;
  readonly github: GitHubPort;
}): Promise<{
  readonly ref: string;
  readonly inputs: Record<string, string>;
  readonly issueKey: string | undefined;
}> {
  const ref = assertValidRef(options.input.ref ?? "main");
  const baseInputs = sanitizeInputs(options.input.inputs);
  const includeIssueNumber = options.input.includeIssueNumberInput ?? true;
  const issueKey = includeIssueNumber
    ? (options.input.issueNumberInputKey ?? "issue-number")
    : undefined;
  if (issueKey !== undefined && !VALID_INPUT_KEY.test(issueKey)) {
    throw new CloudDelegateError("USAGE", `Invalid issueNumberInputKey "${issueKey}".`);
  }
  const inputs = await resolveContextDispatchInputs({
    targetRepository: options.repository,
    contextRepos: options.input.contextRepos,
    prefetchUrls: options.input.prefetchUrls,
    baseInputs,
    github: options.github,
  });
  return { ref, inputs, issueKey };
}

function isTerminalStatus(result: CloudStatusResult): boolean {
  switch (result.kind) {
    case "run":
      return result.status.status.toLowerCase() === "completed";
    case "pr": {
      const state = result.status.state.toUpperCase();
      return state === "MERGED" || state === "CLOSED";
    }
    case "issue":
      return result.status.state.toUpperCase() === "CLOSED";
  }
}

async function waitForTargetEvent(options: {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly resourceUrl: string;
  readonly events: readonly string[] | undefined;
  readonly timeoutSeconds: number;
  readonly signal: AbortSignal | undefined;
  readonly github: GitHubPort;
  readonly consolePort: ConsolePort | undefined;
}): Promise<AwaitEventResult> {
  const hasExplicitGitHubEvents = options.events !== undefined && options.events.length > 0;
  if (options.consolePort !== undefined && !(options.kind === "pr" && hasExplicitGitHubEvents)) {
    return options.consolePort.awaitConsoleEvent({
      repository: options.repository,
      kind: options.kind,
      id: options.id,
      timeoutSeconds: options.timeoutSeconds,
      signal: options.signal,
    });
  }
  if (options.kind === "pr") {
    return options.github.awaitEvent({
      resourceUrl: options.resourceUrl,
      events: resolvePrEvents(options.events),
      timeoutSeconds: options.timeoutSeconds,
      signal: options.signal,
    });
  }
  if (options.kind === "run") {
    return options.github.watchRun({
      repository: options.repository,
      runId: options.id,
      timeoutSeconds: options.timeoutSeconds,
      signal: options.signal,
    });
  }
  throw new CloudDelegateError(
    "PRECONDITION_FAILED",
    'Direct GitHub event streaming ("gh event listen") only supports pull requests (kind: "pr").',
    'Use kind "pr" or "run", or configure loopback consoleUrl in cloud-delegate config for issue SSE events.',
  );
}

export function buildGitHubResourceUrl(
  repository: string,
  kind: CloudTargetKind,
  id: number,
): string {
  switch (kind) {
    case "issue":
      return `https://github.com/${repository}/issues/${id}`;
    case "pr":
      return `https://github.com/${repository}/pull/${id}`;
    case "run":
      return `https://github.com/${repository}/actions/runs/${id}`;
  }
}

function formatArtifactTruncationGuidance(options: {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly maxChars: number;
  readonly totalChars: number;
  readonly totalBytes: number;
}): string {
  const prefix = `Artifact output was truncated to ${options.maxChars} of ${options.totalChars} characters (${options.totalBytes} bytes).`;
  if (options.kind === "run") {
    return `${prefix} Pass a narrower zip entry via "entry", raise "maxChars", or download locally with "gh run download ${options.id} -R ${options.repository}".`;
  }
  return `${prefix} Raise "maxChars" or inspect the full artifact with the GitHub CLI.`;
}

async function readRawArtifactContent(options: {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly artifactId: number;
  readonly entry: string | undefined;
  readonly github: GitHubPort;
  readonly consolePort: ConsolePort | undefined;
}): Promise<string> {
  if (options.kind === "issue") {
    return options.github.viewIssueArtifact({
      repository: options.repository,
      issueNumber: options.id,
      artifactNumber: options.artifactId,
    });
  }
  if (options.kind === "pr") {
    return options.github.viewPrArtifact({
      repository: options.repository,
      prNumber: options.id,
      artifactNumber: options.artifactId,
    });
  }
  if (options.consolePort === undefined) {
    throw new CloudDelegateError(
      "PRECONDITION_FAILED",
      "Fetching Actions run artifact content requires consoleUrl in cloud-delegate config.",
      `Download directly via "gh run download ${options.id} -R ${options.repository}", configure loopback consoleUrl, or read issue/pr artifacts.`,
    );
  }
  return options.consolePort.fetchRunArtifactText({
    repository: options.repository,
    runId: options.id,
    artifactId: options.artifactId,
    entry: options.entry,
  });
}

export function createCloudDelegateService(
  options: CreateCloudDelegateServiceOptions,
): CloudDelegateService {
  const { config } = options;
  const github: GitHubPort =
    options.github ??
    createGhGitHubPort({
      exec: options.exec,
      ghCommand: config.ghCommand,
      defaultTimeoutMs: config.defaultTimeoutMs,
    });
  const consolePort: ConsolePort | undefined =
    options.console ??
    (config.consoleUrl === undefined
      ? undefined
      : createHttpConsolePort({
          baseUrl: config.consoleUrl,
          fetchImpl: options.fetchImpl,
          defaultTimeoutMs: config.defaultTimeoutMs,
        }));

  async function dispatchResolvedWorkflow(request: {
    readonly repository: string;
    readonly workflow: string;
    readonly ref: string;
    readonly inputs: Record<string, string>;
  }): Promise<DispatchWorkflowResult> {
    return consolePort === undefined
      ? github.dispatchWorkflow(request)
      : consolePort.dispatchWorkflow(request);
  }

  async function applyIssueMetadata(options: {
    readonly repository: string;
    readonly issueNumber: number;
    readonly parentIssueNumber: number | undefined;
    readonly triggerLabels: readonly string[];
  }): Promise<boolean> {
    let linkedSubIssue = false;
    if (options.parentIssueNumber !== undefined) {
      await github.linkSubIssue({
        repository: options.repository,
        parentIssueNumber: options.parentIssueNumber,
        childIssueNumber: options.issueNumber,
      });
      linkedSubIssue = true;
    }
    if (options.triggerLabels.length > 0) {
      await github.addIssueLabels({
        repository: options.repository,
        issueNumber: options.issueNumber,
        labels: options.triggerLabels,
      });
    }
    return linkedSubIssue;
  }

  const service: CloudDelegateService = {
    listTargets() {
      return {
        source: config.source,
        ...(config.configPath === undefined ? {} : { configPath: config.configPath }),
        repositories: config.repositories,
        allowedWorkflows: config.allowedWorkflows,
        consoleConfigured: consolePort !== undefined,
      };
    },

    async dispatchWorkflow(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const workflow = assertWorkflowAllowed(config, input.workflow);
      const ref = assertValidRef(input.ref ?? "main");
      const baseInputs = sanitizeInputs(input.inputs);
      const inputs = await resolveContextDispatchInputs({
        targetRepository: repository,
        contextRepos: input.contextRepos,
        prefetchUrls: input.prefetchUrls,
        baseInputs,
        github,
      });
      return dispatchResolvedWorkflow({ repository, workflow, ref, inputs });
    },

    async delegateIssue(input) {
      const validated = validateDelegateInput(config, input);
      const preparedDispatch =
        validated.workflow === undefined
          ? undefined
          : await prepareDelegateDispatch({
              repository: validated.repository,
              input,
              github,
            });

      const issue = await github.createIssue({
        repository: validated.repository,
        title: validated.title,
        body: input.body,
        labels: validated.labels,
      });

      const linkedSubIssue = await applyIssueMetadata({
        repository: validated.repository,
        issueNumber: issue.number,
        parentIssueNumber: validated.parentIssueNumber,
        triggerLabels: validated.triggerLabels,
      });

      const dispatch =
        validated.workflow !== undefined && preparedDispatch !== undefined
          ? await dispatchResolvedWorkflow({
              repository: validated.repository,
              workflow: validated.workflow,
              ref: preparedDispatch.ref,
              inputs: injectIssueNumberInput(
                preparedDispatch.inputs,
                issue.number,
                preparedDispatch.issueKey,
              ),
            })
          : undefined;

      return {
        repository: validated.repository,
        issue,
        ...(validated.parentIssueNumber === undefined
          ? {}
          : { parentIssueNumber: validated.parentIssueNumber }),
        linkedSubIssue,
        triggerLabels: validated.triggerLabels,
        ...(dispatch === undefined ? {} : { dispatch }),
      };
    },

    async getStatus(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const id = assertPositiveInt(input.id, `${input.kind} id`);
      switch (input.kind) {
        case "issue":
          return {
            repository,
            kind: "issue",
            status: await github.getIssueStatus({ repository, issueNumber: id }),
          };
        case "pr":
          return {
            repository,
            kind: "pr",
            status: await github.getPrStatus({ repository, prNumber: id }),
          };
        case "run":
          return {
            repository,
            kind: "run",
            status: await github.getRunStatus({ repository, runId: id }),
          };
      }
    },

    async awaitEvent(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const id = assertPositiveInt(input.id, `${input.kind} id`);
      const timeoutSeconds = resolveTimeoutSeconds(input.timeoutSeconds);
      const resourceUrl = buildGitHubResourceUrl(repository, input.kind, id);

      const shouldPreCheck = input.preCheckTerminal ?? consolePort !== undefined;
      if (shouldPreCheck) {
        const current = await service.getStatus({ repository, kind: input.kind, id });
        if (isTerminalStatus(current)) {
          return {
            repository,
            kind: input.kind,
            id,
            resourceUrl,
            timedOut: false,
            event: { source: "pre-check", terminal: true },
            status: current.status,
          };
        }
      }

      const waitResult = await waitForTargetEvent({
        repository,
        kind: input.kind,
        id,
        resourceUrl,
        events: input.events,
        timeoutSeconds,
        signal: input.signal,
        github,
        consolePort,
      });

      const shouldFetchStatus = input.fetchStatusAfter ?? true;
      const status = shouldFetchStatus
        ? (await service.getStatus({ repository, kind: input.kind, id })).status
        : undefined;

      return {
        repository,
        kind: input.kind,
        id,
        resourceUrl,
        timedOut: waitResult.timedOut,
        event: waitResult.event,
        ...(status === undefined ? {} : { status }),
      };
    },

    async listArtifacts(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const id = assertPositiveInt(input.id, `${input.kind} id`);
      switch (input.kind) {
        case "issue":
          return github.listIssueArtifacts({ repository, issueNumber: id });
        case "pr":
          return github.listPrArtifacts({ repository, prNumber: id });
        case "run":
          if (consolePort !== undefined) {
            return consolePort.listRunArtifacts({ repository, runId: id });
          }
          return github.listRunArtifacts({ repository, runId: id });
      }
    },

    async fetchArtifact(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const id = assertPositiveInt(input.id, `${input.kind} id`);
      const artifactId = assertPositiveInt(input.artifactId, "artifactId");
      const maxChars =
        input.maxChars === undefined
          ? DEFAULT_ARTIFACT_MAX_CHARS
          : assertPositiveInt(input.maxChars, "maxChars");
      const rawContent = await readRawArtifactContent({
        repository,
        kind: input.kind,
        id,
        artifactId,
        entry: input.entry,
        github,
        consolePort,
      });
      const totalChars = rawContent.length;
      const totalBytes = Buffer.byteLength(rawContent, "utf8");
      const truncated = totalChars > maxChars;
      const content = truncated ? rawContent.slice(0, maxChars) : rawContent;
      const guidance = truncated
        ? formatArtifactTruncationGuidance({
            repository,
            kind: input.kind,
            id,
            maxChars,
            totalChars,
            totalBytes,
          })
        : undefined;
      return {
        repository,
        kind: input.kind,
        id,
        artifactId,
        content,
        truncated,
        totalChars,
        totalBytes,
        maxChars,
        ...(guidance === undefined ? {} : { guidance }),
      };
    },

    async cancelRun(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const runId = assertPositiveInt(input.runId, "runId");
      if (consolePort !== undefined) {
        await consolePort.cancelRun({ repository, runId });
        return { repository, runId, via: "console", cancelled: true };
      }
      await github.cancelRun({ repository, runId });
      return { repository, runId, via: "github", cancelled: true };
    },

    async deleteRun(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const runId = assertPositiveInt(input.runId, "runId");
      if (consolePort !== undefined) {
        await consolePort.deleteRun({ repository, runId });
        return { repository, runId, via: "console", deleted: true };
      }
      await github.deleteRun({ repository, runId });
      return { repository, runId, via: "github", deleted: true };
    },
  };

  return service;
}

export { CloudDelegateError, type CloudDelegateErrorCode } from "./errors.ts";
