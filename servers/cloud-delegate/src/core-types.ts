import type { CampaignStatus } from "./campaign-status.ts";
import type { ResolvedCloudDelegateConfig, WarningPort } from "./config.ts";
import type { BoundedRunKind } from "./dispatch-context.ts";
import { PR_CHECK_SUITE_EVENT } from "./gh-change-waiter.ts";
import type { CloudTargetDescription } from "./placement-gate.ts";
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

export const DEFAULT_REF = "main";

export const MIN_WAIT_SECONDS = 1;
export const MAX_WAIT_SECONDS = 3_600;
/** Under the tool timeouts that clients apply by default, the MCP SDK's 60 seconds included. */
export const DEFAULT_WAIT_SECONDS = 45;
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
  readonly runTests?: boolean | undefined;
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

export interface GetCampaignStatusInput {
  readonly repository: string;
  readonly issueNumber: number;
}

export interface AwaitCloudEventInput {
  readonly repository: string;
  readonly kind: AwaitableTargetKind;
  readonly id: number;
  readonly events?: readonly string[] | undefined;
  readonly timeoutSeconds?: number | undefined;
  readonly fetchStatusAfter?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface TargetWaitResult {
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

export interface CloudDelegator {
  listTargets(): CloudTargetsSummary;
  describeTarget(input: { readonly repository: string }): Promise<CloudTargetDescription>;
  startBoundedRun(kind: BoundedRunKind, input: StartCloudRunInput): Promise<StartCloudRunResult>;
  dispatchWorkflow(input: DispatchCloudWorkflowInput): Promise<DispatchWorkflowResult>;
  delegateIssue(input: DelegateCloudIssueInput): Promise<DelegateCloudIssueResult>;
  getStatus(input: GetCloudStatusInput): Promise<CloudStatusResult>;
  /** Reads only. */
  getCampaignStatus(input: GetCampaignStatusInput): Promise<CampaignStatus>;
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

export interface CreateCloudDelegatorOptions {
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
