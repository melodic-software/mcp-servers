import {
  assertRepositoryAllowed,
  assertWorkflowAllowed,
  type ResolvedCloudDelegateConfig,
  type WarningPort,
} from "./config.ts";
import { createHttpConsolePort } from "./console-port.ts";
import {
  applyBoundedRunMode,
  assertCallerInputKey,
  assertNoWorkflowOptions,
  type BoundedRunKind,
  buildTaskInputs,
  planContextDispatch,
  resolveContextDispatchInputs,
} from "./dispatch-context.ts";
import {
  CloudDelegateError,
  describeConsoleFallbackReason,
  formatDiagnosticError,
  isConsoleUnreachableError,
} from "./errors.ts";
import { PR_CHECK_SUITE_EVENT } from "./gh-change-waiter.ts";
import { nodeExecPort } from "./gh-cli-transport.ts";
import { createGhGitHubPort } from "./github-port.ts";
import { createKeyedQueue } from "./keyed-queue.ts";
import { type CloudTargetDescription, createPlacementGate } from "./placement-gate.ts";
import type {
  ArtifactSummary,
  ClockPort,
  CloudDelegateTransport,
  ConsolePort,
  CreatedIssue,
  DispatchWorkflowResult,
  ExecPort,
  FetchPort,
  GitHubPort,
  IssueStatusSummary,
  PrStatusSummary,
  RunStatusSummary,
  RunSummary,
  WaitObservation,
} from "./port-types.ts";

export type CloudTargetKind = "issue" | "pr" | "run";
/** Issues are absent because no source reports their changes. */
export type AwaitableTargetKind = Exclude<CloudTargetKind, "issue">;

const VALID_REF = /^[A-Za-z0-9._/-]{1,256}$/;
const UNSAFE_CHARS = /[\0\r\n]/;

const DEFAULT_REF = "main";
const FINISHED_PR_STATES: ReadonlySet<string> = new Set(["MERGED", "CLOSED"]);
const UNKNOWN_RUN_NOTE = "The run started but its ID is unknown. Do not start it again.";

export const MIN_WAIT_SECONDS = 1;
export const MAX_WAIT_SECONDS = 3_600;
export const DEFAULT_WAIT_SECONDS = 300;
export const DEFAULT_ARTIFACT_MAX_CHARS = 50_000;

export const DEFAULT_PR_EVENTS: readonly string[] = Object.freeze([
  "com.github.pull_request.review.submitted.v1",
  "com.github.pull_request.comment.created.v1",
  "com.github.pull_request.state.changed.v1",
  PR_CHECK_SUITE_EVENT,
]);

export interface StartCloudRunInput {
  readonly repository: string;
  readonly task: string;
  readonly contextRepos?: readonly string[] | undefined;
}

export interface StartCloudRunResult {
  readonly repository: string;
  readonly runId?: number | undefined;
  readonly url?: string | undefined;
  readonly note?: string | undefined;
}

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
  readonly kind: AwaitableTargetKind;
  readonly id: number;
  readonly events?: readonly string[] | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly fetchStatusAfter?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface TargetWaitResult {
  readonly timedOut: boolean;
  readonly event: unknown;
  readonly observedBy?: WaitObservation | undefined;
  readonly fallbackReason?: string | undefined;
  readonly status?: PrStatusSummary | RunStatusSummary | RunSummary | undefined;
  readonly statusError?: string | undefined;
}

export interface AwaitCloudEventResult extends TargetWaitResult {
  readonly repository: string;
  readonly kind: AwaitableTargetKind;
  readonly id: number;
  readonly resourceUrl: string;
  readonly elapsedMs: number;
  readonly timeoutSeconds: number;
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
  readonly transport?: CloudDelegateTransport | undefined;
  readonly fallbackReason?: string | undefined;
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
  describeTarget(input: { readonly repository: string }): Promise<CloudTargetDescription>;
  startBoundedRun(kind: BoundedRunKind, input: StartCloudRunInput): Promise<StartCloudRunResult>;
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
    readonly transport?: CloudDelegateTransport | undefined;
    readonly fallbackReason?: string | undefined;
    readonly cancelled: true;
  }>;
  deleteRun(input: CloudRunActionInput): Promise<{
    readonly repository: string;
    readonly runId: number;
    readonly via: "console" | "github";
    readonly transport?: CloudDelegateTransport | undefined;
    readonly fallbackReason?: string | undefined;
    readonly deleted: true;
  }>;
}

export interface CreateCloudDelegateServiceOptions {
  readonly config: ResolvedCloudDelegateConfig;
  readonly allowDispatch?: boolean | undefined;
  readonly allowDelete?: boolean | undefined;
  readonly github?: GitHubPort | undefined;
  readonly console?: ConsolePort | undefined;
  readonly exec?: ExecPort | undefined;
  readonly fetchImpl?: FetchPort | undefined;
  /** Receives the raw cause of a failed read, which the caller never sees. */
  readonly log?: WarningPort | undefined;
  readonly clock?: Pick<ClockPort, "now"> | undefined;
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
    assertCallerInputKey(key);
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
  const resolved = timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isInteger(resolved) || resolved < MIN_WAIT_SECONDS || resolved > MAX_WAIT_SECONDS) {
    throw new CloudDelegateError(
      "USAGE",
      `timeoutSeconds must be an integer between ${MIN_WAIT_SECONDS} and ${MAX_WAIT_SECONDS}.`,
    );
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
  if (workflow === undefined) assertNoWorkflowOptions(input);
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

function planDelegateDispatch(
  targetRepository: string,
  workflow: string,
  input: DelegateCloudIssueInput,
) {
  const ref = assertValidRef(input.ref ?? DEFAULT_REF);
  const includeIssueNumber = input.includeIssueNumberInput ?? true;
  const issueKey = includeIssueNumber ? (input.issueNumberInputKey ?? "issue-number") : undefined;
  if (issueKey !== undefined) assertCallerInputKey(issueKey);
  const context = planContextDispatch({
    targetRepository,
    contextRepos: input.contextRepos,
    prefetchUrls: input.prefetchUrls,
    baseInputs: sanitizeInputs(input.inputs),
  });
  return { workflow, ref, issueKey, context };
}

async function withConsoleFallback<T>(options: {
  readonly consolePort: ConsolePort | undefined;
  readonly mutating?: boolean | undefined;
  readonly runConsole: (port: ConsolePort) => Promise<T>;
  readonly runGitHub: () => Promise<T>;
}): Promise<{
  readonly value: T;
  readonly transport: CloudDelegateTransport;
  readonly fallbackReason?: string | undefined;
}> {
  if (options.consolePort === undefined) {
    return { value: await options.runGitHub(), transport: "github" };
  }
  try {
    return { value: await options.runConsole(options.consolePort), transport: "console" };
  } catch (error) {
    if (!isConsoleUnreachableError(error, { mutating: options.mutating })) throw error;
    return {
      value: await options.runGitHub(),
      transport: "gh-fallback",
      fallbackReason: describeConsoleFallbackReason(error),
    };
  }
}

interface TargetWaitRequest {
  readonly github: GitHubPort;
  readonly repository: string;
  readonly id: number;
  readonly timeoutSeconds: number;
  readonly fetchStatusAfter: boolean;
  readonly signal: AbortSignal | undefined;
}

async function readAfterWait<T>(
  read: () => Promise<T>,
): Promise<{ readonly value?: T; readonly statusError?: string }> {
  try {
    return { value: await read() };
  } catch (error) {
    if (error instanceof CloudDelegateError && error.code === "ABORTED") throw error;
    return { statusError: error instanceof Error ? error.message : String(error) };
  }
}

async function awaitRunCompletion(request: TargetWaitRequest): Promise<TargetWaitResult> {
  const { github, repository, id: runId, timeoutSeconds, signal } = request;
  const { run, ...waited } = await github.watchRun({ repository, runId, timeoutSeconds, signal });
  if (!request.fetchStatusAfter || run === undefined) return waited;
  if (waited.timedOut) return { ...waited, status: run };
  const { value: jobs, statusError } = await readAfterWait(() =>
    github.listRunJobs({ repository, runId }),
  );
  return jobs === undefined
    ? { ...waited, status: run, statusError }
    : { ...waited, status: { ...run, jobs } };
}

async function awaitPullRequestChange(
  request: TargetWaitRequest & {
    readonly resourceUrl: string;
    readonly events: readonly string[] | undefined;
  },
): Promise<TargetWaitResult> {
  const { github, repository, id: prNumber, resourceUrl, timeoutSeconds, signal } = request;
  const events = resolvePrEvents(request.events);
  const current = await github.getPrStatus({ repository, prNumber });
  if (FINISHED_PR_STATES.has(current.state.toUpperCase())) {
    return { timedOut: false, event: null, observedBy: "first-read", status: current };
  }
  const waited = await github.awaitEvent({ resourceUrl, events, timeoutSeconds, signal });
  const observed: TargetWaitResult = waited.timedOut
    ? waited
    : { ...waited, observedBy: "live-event" };
  if (!request.fetchStatusAfter) return observed;
  const { value: status, statusError } = await readAfterWait(() =>
    github.getPrStatus({ repository, prNumber }),
  );
  return { ...observed, status, statusError };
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
}): Promise<{
  readonly content: string;
  readonly transport: CloudDelegateTransport;
  readonly fallbackReason?: string | undefined;
}> {
  if (options.kind === "issue") {
    const content = await options.github.viewIssueArtifact({
      repository: options.repository,
      issueNumber: options.id,
      artifactNumber: options.artifactId,
    });
    return { content, transport: "github" };
  }
  if (options.kind === "pr") {
    const content = await options.github.viewPrArtifact({
      repository: options.repository,
      prNumber: options.id,
      artifactNumber: options.artifactId,
    });
    return { content, transport: "github" };
  }
  const fetchViaGitHub = async (): Promise<string> => {
    if (typeof options.github.fetchRunArtifactText !== "function") {
      throw new CloudDelegateError(
        "PRECONDITION_FAILED",
        "Fetching Actions run artifact content requires consoleUrl or GitHub run-artifact download support.",
        `Download directly via "gh run download ${options.id} -R ${options.repository}", configure loopback consoleUrl, or read issue/pr artifacts.`,
      );
    }
    return options.github.fetchRunArtifactText({
      repository: options.repository,
      runId: options.id,
      artifactId: options.artifactId,
      entry: options.entry,
    });
  };
  const resolved = await withConsoleFallback({
    consolePort: options.consolePort,
    runConsole: (port) =>
      port.fetchRunArtifactText({
        repository: options.repository,
        runId: options.id,
        artifactId: options.artifactId,
        entry: options.entry,
      }),
    runGitHub: fetchViaGitHub,
  });
  return {
    content: resolved.value,
    transport: resolved.transport,
    ...(resolved.fallbackReason === undefined ? {} : { fallbackReason: resolved.fallbackReason }),
  };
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
      runCheckIntervalSeconds: config.runCheckIntervalSeconds,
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
  const gate = createPlacementGate({
    config,
    allowDispatch: options.allowDispatch ?? false,
    allowDelete: options.allowDelete ?? false,
    github,
    exec: options.exec ?? nodeExecPort,
    log: options.log,
    clock: options.clock,
  });
  const runInTurn = createKeyedQueue();

  async function dispatchResolvedWorkflow(request: {
    readonly repository: string;
    readonly workflow: string;
    readonly ref: string;
    readonly inputs: Record<string, string>;
  }): Promise<DispatchWorkflowResult> {
    const resolved = await withConsoleFallback({
      consolePort,
      mutating: true,
      runConsole: (port) => port.dispatchWorkflow(request),
      runGitHub: () => github.dispatchWorkflow(request),
    });
    return {
      ...resolved.value,
      transport: resolved.transport,
      ...(resolved.fallbackReason === undefined ? {} : { fallbackReason: resolved.fallbackReason }),
    };
  }

  async function dispatchBoundedRun(
    kind: BoundedRunKind,
    request: Parameters<typeof dispatchResolvedWorkflow>[0],
  ): Promise<number | undefined> {
    try {
      const { workflowRunId } = await dispatchResolvedWorkflow(request);
      gate.recordBoundedRun(kind, request, workflowRunId);
      return workflowRunId;
    } catch (error) {
      if (error instanceof CloudDelegateError && error.noEffect) throw error;
      gate.recordBoundedRun(kind, request, undefined);
      options.log?.(`A cloud-delegate start has no answer: ${formatDiagnosticError(error).error}`);
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `The run on ${request.repository} may have started, but no clear answer came back.`,
        `Look for it at https://github.com/${request.repository}/actions before you start it again.`,
        { cause: error },
      );
    }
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

    async describeTarget(input) {
      return gate.describe(assertRepositoryAllowed(config, input.repository));
    },

    async startBoundedRun(kind, input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const context = planContextDispatch({
        targetRepository: repository,
        contextRepos: input.contextRepos,
        baseInputs: sanitizeInputs(buildTaskInputs(input.task)),
      });
      for (const contextRepository of context.contextRepositories) {
        assertRepositoryAllowed(config, contextRepository);
      }
      const runId = await runInTurn(repository, async () => {
        const { workflow, capability } = await gate.authorizeBoundedRun(kind, {
          repository,
          usesContextRepositories: context.contextRepositories.length > 0,
        });
        const inputs = await resolveContextDispatchInputs(context, github);
        return dispatchBoundedRun(kind, {
          repository,
          workflow,
          ref: DEFAULT_REF,
          inputs: applyBoundedRunMode({ kind, capability, inputs }),
        });
      });
      return runId === undefined
        ? { repository, note: UNKNOWN_RUN_NOTE }
        : { repository, runId, url: buildGitHubResourceUrl(repository, "run", runId) };
    },

    async dispatchWorkflow(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const workflow = assertWorkflowAllowed(config, input.workflow);
      const ref = assertValidRef(input.ref ?? DEFAULT_REF);
      const context = planContextDispatch({
        targetRepository: repository,
        contextRepos: input.contextRepos,
        prefetchUrls: input.prefetchUrls,
        baseInputs: sanitizeInputs(input.inputs),
      });
      await gate.authorizeOtherRun({
        repository,
        usesContextRepositories: context.contextRepositories.length > 0,
      });
      const inputs = await resolveContextDispatchInputs(context, github);
      return dispatchResolvedWorkflow({ repository, workflow, ref, inputs });
    },

    async delegateIssue(input) {
      const validated = validateDelegateInput(config, input);
      const plan =
        validated.workflow === undefined
          ? undefined
          : planDelegateDispatch(validated.repository, validated.workflow, input);
      if (plan === undefined && validated.triggerLabels.length === 0) {
        await gate.authorizeIssue(validated.repository);
      } else {
        await gate.authorizeOtherRun({
          repository: validated.repository,
          usesContextRepositories: (plan?.context.contextRepositories.length ?? 0) > 0,
        });
      }
      const prepared =
        plan === undefined
          ? undefined
          : { ...plan, inputs: await resolveContextDispatchInputs(plan.context, github) };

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
        prepared === undefined
          ? undefined
          : await dispatchResolvedWorkflow({
              repository: validated.repository,
              workflow: prepared.workflow,
              ref: prepared.ref,
              inputs: injectIssueNumberInput(prepared.inputs, issue.number, prepared.issueKey),
            });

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
      const { kind } = input;
      const repository = assertRepositoryAllowed(config, input.repository);
      const id = assertPositiveInt(input.id, `${kind} id`);
      const timeoutSeconds = resolveTimeoutSeconds(input.timeoutSeconds);
      const resourceUrl = buildGitHubResourceUrl(repository, kind, id);
      const startedAt = Date.now();
      const request = {
        github,
        repository,
        id,
        timeoutSeconds,
        fetchStatusAfter: input.fetchStatusAfter ?? true,
        signal: input.signal,
      };
      const waited =
        kind === "run"
          ? await awaitRunCompletion(request)
          : await awaitPullRequestChange({ ...request, resourceUrl, events: input.events });
      return {
        repository,
        kind,
        id,
        resourceUrl,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        timeoutSeconds,
        ...waited,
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
        case "run": {
          const resolved = await withConsoleFallback({
            consolePort,
            runConsole: (port) => port.listRunArtifacts({ repository, runId: id }),
            runGitHub: () => github.listRunArtifacts({ repository, runId: id }),
          });
          return resolved.value;
        }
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
      const raw = await readRawArtifactContent({
        repository,
        kind: input.kind,
        id,
        artifactId,
        entry: input.entry,
        github,
        consolePort,
      });
      const totalChars = raw.content.length;
      const totalBytes = Buffer.byteLength(raw.content, "utf8");
      const truncated = totalChars > maxChars;
      const content = truncated ? raw.content.slice(0, maxChars) : raw.content;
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
        transport: raw.transport,
        ...(raw.fallbackReason === undefined ? {} : { fallbackReason: raw.fallbackReason }),
        ...(guidance === undefined ? {} : { guidance }),
      };
    },

    async cancelRun(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const runId = assertPositiveInt(input.runId, "runId");
      gate.authorizeCancel(repository);
      const resolved = await withConsoleFallback({
        consolePort,
        mutating: true,
        runConsole: (port) => port.cancelRun({ repository, runId }),
        runGitHub: () => github.cancelRun({ repository, runId }),
      });
      return {
        repository,
        runId,
        via: resolved.transport === "console" ? "console" : "github",
        transport: resolved.transport,
        ...(resolved.fallbackReason === undefined
          ? {}
          : { fallbackReason: resolved.fallbackReason }),
        cancelled: true,
      };
    },

    async deleteRun(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const runId = assertPositiveInt(input.runId, "runId");
      gate.authorizeDelete(repository);
      const resolved = await withConsoleFallback({
        consolePort,
        mutating: true,
        runConsole: (port) => port.deleteRun({ repository, runId }),
        runGitHub: () => github.deleteRun({ repository, runId }),
      });
      return {
        repository,
        runId,
        via: resolved.transport === "console" ? "console" : "github",
        transport: resolved.transport,
        ...(resolved.fallbackReason === undefined
          ? {}
          : { fallbackReason: resolved.fallbackReason }),
        deleted: true,
      };
    },
  };

  return service;
}

export { CloudDelegateError, type CloudDelegateErrorCode } from "./errors.ts";
