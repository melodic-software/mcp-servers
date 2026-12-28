interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly notStarted?: boolean | undefined;
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}

export type CloudDelegateTransport = "console" | "github" | "gh-fallback";

interface ExecBinaryResult {
  readonly stdout: Buffer;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}

export interface ExecPort {
  execFile(
    command: string,
    args: readonly string[],
    options: { readonly timeoutMs: number; readonly signal?: AbortSignal | undefined },
  ): Promise<ExecResult>;
  execFileBuffer?(
    command: string,
    args: readonly string[],
    options: {
      readonly timeoutMs: number;
      readonly maxBufferBytes?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<ExecBinaryResult>;
}

export interface ClockPort {
  now(): number;
  /** Rejects with an `ABORTED` error when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal | undefined): Promise<void>;
}

export type FetchPort = (url: string, init?: RequestInit) => Promise<Response>;

interface DispatchWorkflowRequest {
  readonly repository: string;
  readonly workflow: string;
  readonly ref: string;
  readonly inputs: Readonly<Record<string, string>>;
}

export interface DispatchWorkflowResult {
  readonly workflowRunId?: number | undefined;
  readonly runUrl?: string | undefined;
  readonly htmlUrl?: string | undefined;
  readonly via: "github" | "console";
  readonly transport?: CloudDelegateTransport | undefined;
  readonly fallbackReason?: string | undefined;
}

interface CreateIssueRequest {
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
}

export interface CreatedIssue {
  readonly number: number;
  readonly url: string;
}

export interface IssueStatusSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly labels: readonly string[];
  readonly labelsTruncated: boolean;
  readonly subIssues: readonly {
    readonly number: number;
    readonly title: string;
    readonly state: string;
  }[];
  readonly subIssuesTruncated: boolean;
}

export interface RunSummary {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly htmlUrl: string;
}

export interface ListedRun {
  readonly id: number | undefined;
  readonly status: string;
  readonly title?: string | undefined;
}

export interface RunJobSummary {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface RunStatusSummary extends RunSummary {
  readonly jobs: readonly RunJobSummary[];
}

export interface PrStatusSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergeStateStatus: string;
  readonly url: string;
}

export interface ArtifactSummary {
  readonly kind: "issue" | "pr" | "run";
  readonly id: string;
  readonly name: string;
  readonly type?: string | undefined;
  readonly sizeInBytes?: number | undefined;
  readonly updatedAt?: string | undefined;
}

interface AwaitEventRequest {
  readonly resourceUrl: string;
  readonly events: readonly string[];
  readonly timeoutSeconds: number;
  readonly signal?: AbortSignal | undefined;
}

interface AwaitEventResult {
  readonly timedOut: boolean;
  readonly event: unknown;
}

/** How a wait learned its answer: the state it first read, a live event, or a later check. */
export type WaitObservation = "first-read" | "live-event" | "status-check";

export interface RunWaitResult extends AwaitEventResult {
  readonly observedBy?: WaitObservation | undefined;
  /** Why live events were not used for a run that could have had them. */
  readonly fallbackReason?: string | undefined;
  /** The last state read, or undefined if no read succeeded. */
  readonly run?: RunSummary | undefined;
}

interface RepositoryMetadata {
  readonly id: number;
  readonly visibility: string;
  readonly isPrivate: boolean;
}

export interface ApiBudget {
  readonly remaining: number;
  readonly resetsAt: string;
}

export interface IssueRef {
  readonly repository: string;
  readonly number: number;
}

export interface LinkedIssue extends IssueRef {
  readonly state: "OPEN" | "CLOSED";
}

export interface CampaignParent extends LinkedIssue {
  readonly title: string;
  readonly url: string;
}

/** The unreadable counts cover what the source reports but does not show. */
export interface CampaignIssue extends CampaignParent {
  readonly labels: readonly string[];
  readonly blockedBy: readonly LinkedIssue[];
  readonly unreadableBlockerCount: number;
  readonly blocking: readonly LinkedIssue[];
  readonly openPullRequestUrls: readonly string[];
  readonly unreadablePullRequestCount: number;
  /** Linked branches in the issue's own repository. */
  readonly branches: readonly string[];
}

export interface CampaignSnapshot {
  readonly parent: CampaignParent;
  readonly subIssues: readonly CampaignIssue[];
  readonly unreadableSubIssueCount: number;
}

export interface ActiveRun {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly status: string;
  readonly workflow: string;
}

export interface ActiveRunsRequest {
  readonly repository: string;
  readonly issues: readonly Pick<CampaignIssue, "number" | "title" | "branches">[];
}

/** Reads only. */
export interface CampaignPort {
  readCampaign(
    parent: IssueRef & {
      isRepositoryAllowed(repository: string): boolean;
    },
  ): Promise<CampaignSnapshot>;
  findActiveRuns(request: ActiveRunsRequest): Promise<{
    readonly byIssue: ReadonlyMap<number, readonly ActiveRun[]>;
    readonly unattributed: readonly ActiveRun[];
  }>;
}

export interface GitHubPort extends CampaignPort {
  getRepositoryMetadata(request: { readonly repository: string }): Promise<RepositoryMetadata>;
  getApiBudget(): Promise<ApiBudget>;
  /** Resolves to undefined when the repository has no such workflow. */
  listRecentRuns(request: {
    readonly repository: string;
    readonly workflow: string;
  }): Promise<readonly ListedRun[] | undefined>;
  countOpenPullRequests(request: { readonly repository: string }): Promise<number>;
  dispatchWorkflow(request: DispatchWorkflowRequest): Promise<DispatchWorkflowResult>;
  createIssue(request: CreateIssueRequest): Promise<CreatedIssue>;
  linkSubIssue(request: {
    readonly repository: string;
    readonly parentIssueNumber: number;
    readonly childIssueNumber: number;
  }): Promise<void>;
  addIssueLabels(request: {
    readonly repository: string;
    readonly issueNumber: number;
    readonly labels: readonly string[];
  }): Promise<void>;
  getIssueStatus(request: {
    readonly repository: string;
    readonly issueNumber: number;
  }): Promise<IssueStatusSummary>;
  getRunStatus(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<RunStatusSummary>;
  getPrStatus(request: {
    readonly repository: string;
    readonly prNumber: number;
  }): Promise<PrStatusSummary>;
  listIssueArtifacts(request: {
    readonly repository: string;
    readonly issueNumber: number;
  }): Promise<readonly ArtifactSummary[]>;
  viewIssueArtifact(request: {
    readonly repository: string;
    readonly issueNumber: number;
    readonly artifactNumber: number;
  }): Promise<string>;
  listPrArtifacts(request: {
    readonly repository: string;
    readonly prNumber: number;
  }): Promise<readonly ArtifactSummary[]>;
  viewPrArtifact(request: {
    readonly repository: string;
    readonly prNumber: number;
    readonly artifactNumber: number;
  }): Promise<string>;
  listRunArtifacts(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly ArtifactSummary[]>;
  fetchRunArtifactText?(request: {
    readonly repository: string;
    readonly runId: number;
    readonly artifactId: number;
    readonly entry?: string | undefined;
  }): Promise<string>;
  awaitEvent(request: AwaitEventRequest): Promise<AwaitEventResult>;
  watchRun(request: {
    readonly repository: string;
    readonly runId: number;
    readonly timeoutSeconds: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<RunWaitResult>;
  listRunJobs(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly RunJobSummary[]>;
  cancelRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
  deleteRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
}

export interface ConsolePort {
  dispatchWorkflow(request: DispatchWorkflowRequest): Promise<DispatchWorkflowResult>;
  cancelRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
  deleteRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
  listRunArtifacts(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly ArtifactSummary[]>;
  fetchRunArtifactText(request: {
    readonly repository: string;
    readonly runId: number;
    readonly artifactId: number;
    readonly entry?: string | undefined;
  }): Promise<string>;
}
