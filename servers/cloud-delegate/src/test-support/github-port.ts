import type { CampaignSnapshot, GitHubPort } from "../port-types.ts";
import { activeRun, campaignSnapshot } from "./campaign.ts";
import { TEST_RUN_ID } from "./config.ts";

type RepositoryMetadata = Awaited<ReturnType<GitHubPort["getRepositoryMetadata"]>>;

const API_RESET = "2030-01-01T00:00:00.000Z";

export function createFakeGitHub(
  state: {
    readonly runStatus?: string;
    readonly metadata?: Readonly<Record<string, RepositoryMetadata>>;
    readonly workflowRunId?: number | undefined;
    readonly remainingApiCalls?: number;
    readonly activeRuns?: number | undefined;
    readonly openPullRequests?: number;
    readonly campaign?: CampaignSnapshot;
    /** Issues that an active run works on. */
    readonly issuesWithRun?: readonly number[];
  } = {},
): {
  readonly port: GitHubPort;
  readonly calls: string[];
} {
  const { runStatus, metadata, workflowRunId, remainingApiCalls, activeRuns, openPullRequests } = {
    runStatus: "in_progress",
    metadata: {} as Readonly<Record<string, RepositoryMetadata>>,
    workflowRunId: TEST_RUN_ID,
    remainingApiCalls: 5_000,
    activeRuns: 0,
    openPullRequests: 0,
    ...state,
  };
  const calls: string[] = [];
  const port: GitHubPort = {
    async getRepositoryMetadata(req) {
      calls.push(`gh.repoMeta:${req.repository}`);
      return metadata[req.repository] ?? { id: 1001, visibility: "private", isPrivate: true };
    },
    async getApiBudget() {
      calls.push("gh.apiBudget");
      return { remaining: remainingApiCalls, resetsAt: API_RESET };
    },
    async listRecentRuns(req) {
      calls.push(`gh.recentRuns:${req.workflow}`);
      return activeRuns === undefined
        ? undefined
        : Array.from({ length: activeRuns }, (_, index) => ({ id: index, status: "queued" }));
    },
    async countOpenPullRequests() {
      calls.push("gh.openPullRequests");
      return openPullRequests;
    },
    async dispatchWorkflow(req) {
      calls.push(
        `gh.dispatch:${req.repository}:${req.workflow}@${req.ref}:${JSON.stringify(req.inputs)}`,
      );
      return { workflowRunId, via: "github" };
    },
    async createIssue(req) {
      calls.push(`gh.createIssue:${req.repository}:${req.title}`);
      return { number: 77, url: `https://github.com/${req.repository}/issues/77` };
    },
    async linkSubIssue(req) {
      calls.push(`gh.linkSubIssue:${req.parentIssueNumber}->${req.childIssueNumber}`);
    },
    async addIssueLabels(req) {
      calls.push(`gh.addLabels:${req.issueNumber}:${req.labels.join(",")}`);
    },
    async getIssueStatus(req) {
      calls.push(`gh.issueStatus:${req.issueNumber}`);
      return {
        number: req.issueNumber,
        title: "Delegated task",
        state: "OPEN",
        url: `https://github.com/${req.repository}/issues/${req.issueNumber}`,
        labels: ["agent"],
        labelsTruncated: false,
        subIssues: [],
        subIssuesTruncated: false,
      };
    },
    async readCampaign(req) {
      calls.push(`gh.campaign:${req.repository}#${req.number}`);
      return state.campaign ?? campaignSnapshot([]);
    },
    async findActiveRuns(req) {
      calls.push(`gh.activeRuns:${req.repository}`);
      const numbers = state.issuesWithRun ?? [];
      return {
        byIssue: new Map(numbers.map((number) => [number, [activeRun(TEST_RUN_ID)]])),
        unattributed: [],
      };
    },
    async getRunStatus(req) {
      calls.push(`gh.runStatus:${req.runId}`);
      return {
        id: req.runId,
        name: "Ad-hoc Agent",
        status: runStatus,
        conclusion: runStatus === "completed" ? "success" : null,
        htmlUrl: `https://github.com/${req.repository}/actions/runs/${req.runId}`,
        jobs: [],
      };
    },
    async getPrStatus(req) {
      calls.push(`gh.prStatus:${req.prNumber}`);
      return {
        number: req.prNumber,
        title: "Demo PR",
        state: "OPEN",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        url: `https://github.com/${req.repository}/pull/${req.prNumber}`,
      };
    },
    async listIssueArtifacts() {
      return [{ kind: "issue", id: "1", name: "explore.md" }];
    },
    async viewIssueArtifact() {
      return "# Explore";
    },
    async listPrArtifacts() {
      return [{ kind: "pr", id: "2", name: "report.md" }];
    },
    async viewPrArtifact() {
      return "# Report";
    },
    async listRunArtifacts() {
      return [{ kind: "run", id: "3", name: "bundle" }];
    },
    async awaitEvent(req) {
      calls.push(`gh.await:${req.resourceUrl}:${req.events.join(",")}`);
      return { timedOut: false, event: { type: "com.github.pull_request.review.submitted.v1" } };
    },
    async watchRun(req) {
      calls.push(`gh.watchRun:${req.runId}`);
      const completed = runStatus === "completed";
      return {
        timedOut: !completed,
        event: null,
        ...(completed ? { observedBy: "first-read" } : {}),
        run: {
          id: req.runId,
          name: "Ad-hoc Agent",
          status: runStatus,
          conclusion: completed ? "success" : null,
          htmlUrl: `https://github.com/${req.repository}/actions/runs/${req.runId}`,
        },
      };
    },
    async listRunJobs(req) {
      calls.push(`gh.runJobs:${req.runId}`);
      return [{ name: "agent", status: "completed", conclusion: "success" }];
    },
    async cancelRun(req) {
      calls.push(`gh.cancel:${req.runId}`);
    },
    async deleteRun(req) {
      calls.push(`gh.delete:${req.runId}`);
    },
  };
  return { port, calls };
}
