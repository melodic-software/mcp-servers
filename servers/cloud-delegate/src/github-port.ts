import { constants } from "node:http2";

import { DEFAULT_RUN_CHECK_INTERVAL_SECONDS, MAX_COUNTED_RUNS } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import { createGhArtifactReader } from "./gh-artifact-reader.ts";
import { createGhCampaignReader } from "./gh-campaign-reader.ts";
import { createGhChangeWaiter } from "./gh-change-waiter.ts";
import {
  asNumber,
  asString,
  createGhRunner,
  type GhRunner,
  parseJsonObject,
  parsePaginatedArray,
  splitRepo,
} from "./gh-cli-transport.ts";
import { toRunSummary } from "./gh-run-status.ts";
import type { ClockPort, ExecPort, GitHubPort, RunJobSummary } from "./port-types.ts";
import { REPOSITORY_VISIBILITY } from "./repository-facts.ts";
import { MS_PER_SECOND } from "./time-units.ts";

async function resolveIssueNodeId(
  runner: GhRunner,
  repository: string,
  issueNumber: number,
): Promise<string> {
  const { owner, name } = splitRepo(repository);
  const query =
    "query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){issue(number:$num){id}}}";
  const out = await runner.runGh([
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `num=${issueNumber}`,
  ]);
  const doc = parseJsonObject(out, "graphql issue id");
  const data = doc.data as Record<string, unknown> | undefined;
  const repo = data?.repository as Record<string, unknown> | undefined;
  const issue = repo?.issue as Record<string, unknown> | undefined;
  const id = asString(issue?.id);
  if (id === "") {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Could not resolve GraphQL node ID for ${repository}#${issueNumber}.`,
    );
  }
  return id;
}

function isNotFoundFailure(error: unknown): boolean {
  return (
    error instanceof CloudDelegateError &&
    error.message.includes(`HTTP ${constants.HTTP_STATUS_NOT_FOUND}`)
  );
}

export function createGhGitHubPort(options: {
  readonly exec?: ExecPort | undefined;
  readonly ghCommand?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly runCheckIntervalSeconds?: number | undefined;
  readonly clock?: ClockPort | undefined;
}): GitHubPort {
  const runner = createGhRunner(options);

  async function listRunJobs(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly RunJobSummary[]> {
    const out = await runner.runGh([
      "api",
      "--paginate",
      "--slurp",
      `/repos/${request.repository}/actions/runs/${request.runId}/jobs?per_page=100`,
    ]);
    return parsePaginatedArray(out, "jobs").map((job) => ({
      name: asString(job.name),
      status: asString(job.status),
      conclusion: typeof job.conclusion === "string" ? job.conclusion : null,
    }));
  }

  return {
    async getRepositoryMetadata(request) {
      const { owner, name } = splitRepo(request.repository);
      const out = await runner.runGh([
        "api",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      ]);
      const doc = parseJsonObject(out, `repository metadata (${request.repository})`);
      const id = asNumber(doc.id);
      if (id === undefined || !Number.isSafeInteger(id) || id <= 0) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `GitHub repository metadata for "${request.repository}" returned no valid positive integer id.`,
        );
      }
      const fullName = asString(doc.full_name).trim();
      if (fullName !== "" && fullName.toLowerCase() !== request.repository.toLowerCase()) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Repository "${request.repository}" resolved to unexpected full_name "${fullName}".`,
          "Use the canonical owner/name slug for contextRepos.",
        );
      }
      const isPrivate = typeof doc.private === "boolean" ? doc.private : true;
      const rawVisibility = asString(doc.visibility).trim().toLowerCase();
      const impliedVisibility = isPrivate
        ? REPOSITORY_VISIBILITY.private
        : REPOSITORY_VISIBILITY.public;
      const visibility = rawVisibility === "" ? impliedVisibility : rawVisibility;
      return { id, visibility, isPrivate };
    },

    async getApiBudget() {
      const doc = parseJsonObject(await runner.runGh(["api", "rate_limit"]), "rate limit");
      const resources = doc.resources as Record<string, unknown> | undefined;
      const core = resources?.core as Record<string, unknown> | undefined;
      const remaining = asNumber(core?.remaining);
      const resetSec = asNumber(core?.reset);
      if (remaining === undefined || resetSec === undefined) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          "GitHub rate limit response is missing its core remaining or reset value.",
        );
      }
      return { remaining, resetsAt: new Date(resetSec * MS_PER_SECOND).toISOString() };
    },

    async listRecentRuns(request) {
      const workflow = encodeURIComponent(request.workflow);
      try {
        const out = await runner.runGh([
          "api",
          `/repos/${request.repository}/actions/workflows/${workflow}/runs?per_page=${MAX_COUNTED_RUNS}&exclude_pull_requests=true`,
        ]);
        const runs = parseJsonObject(out, "workflow runs").workflow_runs;
        if (!Array.isArray(runs)) {
          throw new CloudDelegateError(
            "UPSTREAM_FAILED",
            "GitHub workflow runs response is missing its list of runs.",
          );
        }
        return runs.map((run) => {
          const title = asString(run?.display_title) || asString(run?.name);
          return {
            id: asNumber(run?.id),
            status: asString(run?.status),
            ...(title === "" ? {} : { title }),
          };
        });
      } catch (error) {
        if (isNotFoundFailure(error)) return undefined;
        throw error;
      }
    },

    async countOpenPullRequests(request) {
      const { owner, name } = splitRepo(request.repository);
      const query =
        "query($owner:String!,$name:String!){repository(owner:$owner,name:$name){pullRequests(states:OPEN){totalCount}}}";
      const out = await runner.runGh([
        "api",
        "graphql",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
      ]);
      const data = parseJsonObject(out, "open pull requests").data as
        | { readonly repository?: { readonly pullRequests?: { readonly totalCount?: unknown } } }
        | undefined;
      const count = asNumber(data?.repository?.pullRequests?.totalCount);
      if (count === undefined) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Could not count the open pull requests of ${request.repository}.`,
        );
      }
      return count;
    },

    async dispatchWorkflow(request) {
      const args: string[] = [
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/actions/workflows/${encodeURIComponent(request.workflow)}/dispatches`,
        "-f",
        `ref=${request.ref}`,
        "-F",
        "return_run_details=true",
      ];
      for (const [key, value] of Object.entries(request.inputs)) {
        args.push("-f", `inputs[${key}]=${value}`);
      }
      const out = await runner.runGh(args);
      if (out.trim() === "") {
        return { via: "github" };
      }
      const doc = parseJsonObject(out, "workflow dispatch");
      return {
        workflowRunId: asNumber(doc.workflow_run_id),
        runUrl: asString(doc.run_url) || undefined,
        htmlUrl: asString(doc.html_url) || undefined,
        via: "github",
      };
    },

    async createIssue(request) {
      const args: string[] = [
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/issues`,
        "-f",
        `title=${request.title}`,
        "-f",
        `body=${request.body}`,
      ];
      for (const label of request.labels) {
        args.push("-f", `labels[]=${label}`);
      }
      const out = await runner.runGh(args);
      const doc = parseJsonObject(out, "create issue");
      const number = asNumber(doc.number);
      const url = asString(doc.html_url);
      if (number === undefined || url === "") {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          "GitHub create issue response missing number or html_url.",
        );
      }
      return { number, url };
    },

    async linkSubIssue(request) {
      const [parentId, childId] = await Promise.all([
        resolveIssueNodeId(runner, request.repository, request.parentIssueNumber),
        resolveIssueNodeId(runner, request.repository, request.childIssueNumber),
      ]);
      const mutation =
        "mutation($parentId:ID!,$childId:ID!){addSubIssue(input:{issueId:$parentId,subIssueId:$childId}){subIssue{number}}}";
      await runner.runGh([
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: sub_issues",
        "-f",
        `query=${mutation}`,
        "-f",
        `parentId=${parentId}`,
        "-f",
        `childId=${childId}`,
      ]);
    },

    async addIssueLabels(request) {
      if (request.labels.length === 0) return;
      const args: string[] = [
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/issues/${request.issueNumber}/labels`,
      ];
      for (const label of request.labels) {
        args.push("-f", `labels[]=${label}`);
      }
      await runner.runGh(args);
    },

    async getIssueStatus(request) {
      const { owner, name } = splitRepo(request.repository);
      const query =
        "query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){issue(number:$num){number title state url labels(first:30){pageInfo{hasNextPage} nodes{name}} subIssues(first:50){pageInfo{hasNextPage} nodes{number title state}}}}}";
      const out = await runner.runGh([
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: sub_issues",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `num=${request.issueNumber}`,
      ]);
      const doc = parseJsonObject(out, "issue status");
      const issue = (
        (doc.data as Record<string, unknown> | undefined)?.repository as
          | Record<string, unknown>
          | undefined
      )?.issue as Record<string, unknown> | undefined;
      if (!issue) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Issue ${request.repository}#${request.issueNumber} not found.`,
        );
      }
      const labelsConn = issue.labels as Record<string, unknown> | undefined;
      const subsConn = issue.subIssues as Record<string, unknown> | undefined;
      const labelNodes =
        (labelsConn?.nodes as readonly Record<string, unknown>[] | undefined) ?? [];
      const subNodes = (subsConn?.nodes as readonly Record<string, unknown>[] | undefined) ?? [];
      return {
        number: asNumber(issue.number) ?? request.issueNumber,
        title: asString(issue.title),
        state: asString(issue.state),
        url: asString(issue.url),
        labels: labelNodes.map((n) => asString(n.name)).filter((n) => n !== ""),
        labelsTruncated: Boolean(
          (labelsConn?.pageInfo as Record<string, unknown> | undefined)?.hasNextPage,
        ),
        subIssues: subNodes.map((n) => ({
          number: asNumber(n.number) ?? 0,
          title: asString(n.title),
          state: asString(n.state),
        })),
        subIssuesTruncated: Boolean(
          (subsConn?.pageInfo as Record<string, unknown> | undefined)?.hasNextPage,
        ),
      };
    },

    async getRunStatus(request) {
      const [runRaw, jobs] = await Promise.all([
        runner.runGh(["api", `/repos/${request.repository}/actions/runs/${request.runId}`]),
        listRunJobs(request),
      ]);
      return { ...toRunSummary(parseJsonObject(runRaw, "run status"), request.runId), jobs };
    },

    listRunJobs,

    async getPrStatus(request) {
      const out = await runner.runGh([
        "pr",
        "view",
        String(request.prNumber),
        "-R",
        request.repository,
        "--json",
        "number,title,state,isDraft,mergeStateStatus,url",
      ]);
      const doc = parseJsonObject(out, "pr status");
      return {
        number: asNumber(doc.number) ?? request.prNumber,
        title: asString(doc.title),
        state: asString(doc.state),
        isDraft: Boolean(doc.isDraft),
        mergeStateStatus: asString(doc.mergeStateStatus),
        url: asString(doc.url),
      };
    },

    ...createGhArtifactReader(runner),
    ...createGhCampaignReader(runner),
    ...createGhChangeWaiter(runner, {
      runCheckIntervalSeconds:
        options.runCheckIntervalSeconds ?? DEFAULT_RUN_CHECK_INTERVAL_SECONDS,
      clock: options.clock,
    }),

    async cancelRun(request) {
      await runner.runGh([
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/actions/runs/${request.runId}/cancel`,
      ]);
    },

    async deleteRun(request) {
      await runner.runGh([
        "api",
        "-X",
        "DELETE",
        `/repos/${request.repository}/actions/runs/${request.runId}`,
      ]);
    },
  };
}
