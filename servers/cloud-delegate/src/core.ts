import { type CampaignPolicy, readCampaignStatus } from "./campaign-status.ts";
import {
  assertRepositoryAllowed,
  assertWorkflowAllowed,
  CampaignIssueNumberSchema,
  CONSOLE_WRITE_ROUTING,
  DEFAULT_CONSOLE_WRITE_ROUTING,
  isRepositoryAllowed,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
import { createHttpConsolePort } from "./console-port.ts";
import {
  type CloudDelegator,
  type CloudTargetKind,
  type CreateCloudDelegatorOptions,
  DEFAULT_ARTIFACT_MAX_CHARS,
  DEFAULT_REF,
  type TargetWaitResult,
} from "./core-types.ts";
import {
  assertPositiveInt,
  assertValidRef,
  buildGitHubResourceUrl,
  formatArtifactTruncationGuidance,
  injectIssueNumberInput,
  planDelegateDispatch,
  resolvePrEvents,
  resolveTimeoutSeconds,
  sanitizeInputs,
  validateDelegateInput,
} from "./core-validation.ts";
import {
  applyBoundedRunMode,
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
import { nodeExecPort } from "./gh-cli-transport.ts";
import { createGhGitHubPort } from "./github-port.ts";
import { createKeyedQueue } from "./keyed-queue.ts";
import { createPlacementGate } from "./placement-gate.ts";
import type {
  CloudDelegateTransport,
  ConsolePort,
  DispatchWorkflowResult,
  GitHubPort,
} from "./port-types.ts";

export {
  type AwaitableTargetKind,
  type AwaitCloudEventInput,
  type AwaitCloudEventResult,
  type CloudDelegator,
  type CloudRunActionInput,
  type CloudStatusResult,
  type CloudTargetKind,
  type CloudTargetsSummary,
  type CreateCloudDelegatorOptions,
  DEFAULT_ARTIFACT_MAX_CHARS,
  DEFAULT_PR_EVENTS,
  DEFAULT_WAIT_SECONDS,
  type DelegateCloudIssueInput,
  type DelegateCloudIssueResult,
  type DispatchCloudWorkflowInput,
  type FetchCloudArtifactInput,
  type FetchCloudArtifactResult,
  type GetCampaignStatusInput,
  type GetCloudStatusInput,
  type ListCloudArtifactsInput,
  MAX_WAIT_SECONDS,
  MIN_WAIT_SECONDS,
  type StartCloudRunInput,
  type StartCloudRunResult,
} from "./core-types.ts";
export { buildGitHubResourceUrl } from "./core-validation.ts";

const FINISHED_PR_STATES: ReadonlySet<string> = new Set(["MERGED", "CLOSED"]);
const UNKNOWN_RUN_NOTE = "The run started but its ID is unknown. Do not start it again.";
const ORG_START_QUEUE_KEY = "__org__";

function toCampaignPolicy(config: ResolvedCloudDelegateConfig): CampaignPolicy {
  const startWorkflows = [config.readonlyRun, config.draftPrRun].flatMap((run) =>
    run === undefined ? [] : [run.workflow],
  );
  return {
    exclusionLabels: config.campaignExclusionLabels,
    cloudWorkflows: [...config.allowedWorkflows, ...startWorkflows],
    isRepositoryAllowed: (repository) => isRepositoryAllowed(config, repository),
  };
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

export function createCloudDelegator(options: CreateCloudDelegatorOptions): CloudDelegator {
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
          probeTimeoutMs: config.consoleProbeTimeoutMs,
        }));
  const writeConsolePort: ConsolePort | undefined =
    (config.consoleWriteRouting ?? DEFAULT_CONSOLE_WRITE_ROUTING) ===
    CONSOLE_WRITE_ROUTING.consoleFirst
      ? consolePort
      : undefined;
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
      consolePort: writeConsolePort,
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

  const service: CloudDelegator = {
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
      const queueKey = config.maxActiveTotal === undefined ? repository : ORG_START_QUEUE_KEY;
      const runTests = kind === "readonlyRun" && Boolean(input.runTests);
      const runId = await runInTurn(queueKey, async () => {
        const { workflow, capability, verifyMode } = await gate.authorizeBoundedRun(kind, {
          repository,
          usesContextRepositories: context.contextRepositories.length > 0,
          runTests,
        });
        const inputs = await resolveContextDispatchInputs(context, github);
        return dispatchBoundedRun(kind, {
          repository,
          workflow,
          ref: DEFAULT_REF,
          inputs: applyBoundedRunMode({
            kind,
            capability,
            inputs,
            verifyMode: runTests ? verifyMode : undefined,
          }),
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

    async getCampaignStatus(input) {
      const repository = assertRepositoryAllowed(config, input.repository);
      const number = CampaignIssueNumberSchema.safeParse(input.issueNumber);
      if (!number.success) {
        throw new CloudDelegateError("USAGE", "Expected a positive 32-bit issue number.");
      }
      return readCampaignStatus(
        github,
        { repository, number: number.data },
        toCampaignPolicy(config),
      );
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
        consolePort: writeConsolePort,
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
        consolePort: writeConsolePort,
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
