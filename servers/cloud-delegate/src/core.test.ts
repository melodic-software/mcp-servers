import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import { buildGitHubResourceUrl, CloudDelegateError, createCloudDelegateService } from "./core.ts";
import type { ConsolePort, GitHubPort } from "./port-types.ts";

const BASE_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: ["acme/demo-app"],
  allowedWorkflows: ["on-ad-hoc-agent.yml"],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
};

function createStubGitHubPort(runStatus = "in_progress"): {
  readonly port: GitHubPort;
  readonly calls: string[];
} {
  const calls: string[] = [];
  const port: GitHubPort = {
    async dispatchWorkflow(req) {
      calls.push(`gh.dispatch:${req.repository}:${req.workflow}:${JSON.stringify(req.inputs)}`);
      return { workflowRunId: 4001, via: "github" };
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
      return { timedOut: false, event: { source: "gh-run-watch", runId: req.runId } };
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

describe("createCloudDelegateService", () => {
  it("enforces repository and workflow allowlists before calling any port", async () => {
    const { port, calls } = createStubGitHubPort();
    const service = createCloudDelegateService({ config: BASE_CONFIG, github: port });

    await assert.rejects(
      () =>
        service.dispatchWorkflow({
          repository: "acme/not-allowed",
          workflow: "on-ad-hoc-agent.yml",
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "ALLOWLIST_DENIED",
    );
    await assert.rejects(
      () => service.dispatchWorkflow({ repository: "acme/demo-app", workflow: "unapproved.yml" }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "ALLOWLIST_DENIED",
    );
    assert.deepEqual(calls, []);
  });

  it("delegates an issue with native Sub-Issue linking, trigger labels, and kebab-case issue-number", async () => {
    const { port, calls } = createStubGitHubPort();
    const service = createCloudDelegateService({ config: BASE_CONFIG, github: port });

    const result = await service.delegateIssue({
      repository: "acme/demo-app",
      title: "Explore workspace graph",
      body: "Produce explore.md artifact",
      parentIssueNumber: 12,
      triggerLabels: ["run-agent"],
      workflow: "on-ad-hoc-agent.yml",
    });

    assert.equal(result.issue.number, 77);
    assert.equal(result.linkedSubIssue, true);
    assert.equal(result.dispatch?.workflowRunId, 4001);
    assert.deepEqual(calls, [
      "gh.createIssue:acme/demo-app:Explore workspace graph",
      "gh.linkSubIssue:12->77",
      "gh.addLabels:77:run-agent",
      'gh.dispatch:acme/demo-app:on-ad-hoc-agent.yml:{"issue-number":"77"}',
    ]);
  });

  it("subscribes before terminal pre-check, aborts SSE cleanly on terminal status, and skips pre-check on explicit events", async () => {
    const { port, calls } = createStubGitHubPort("completed");
    let sseAborted = false;
    const consolePort: ConsolePort = {
      async dispatchWorkflow() {
        return { via: "console" };
      },
      async cancelRun() {},
      async deleteRun() {},
      async listRunArtifacts() {
        return [];
      },
      async fetchRunArtifactText() {
        return "";
      },
      async awaitConsoleEvent(req) {
        return new Promise((_resolve, reject) => {
          req.signal?.addEventListener("abort", () => {
            sseAborted = true;
            reject(new Error("aborted"));
          });
        });
      },
    };
    const service = createCloudDelegateService({
      config: BASE_CONFIG,
      github: port,
      console: consolePort,
    });
    const waited = await service.awaitEvent({
      repository: "acme/demo-app",
      kind: "run",
      id: 4001,
    });
    assert.equal(sseAborted, true);
    assert.equal(waited.timedOut, false);
    assert.deepEqual(waited.event, { source: "pre-check", terminal: true });

    const explicit = await service.awaitEvent({
      repository: "acme/demo-app",
      kind: "pr",
      id: 19,
      events: ["com.github.pull_request.state.changed.v1"],
      fetchStatusAfter: false,
    });
    assert.equal(explicit.timedOut, false);
    assert.ok(calls.some((c) => c.startsWith("gh.await:")));
  });

  it("routes dispatch, PR/run await, cancel, delete, and run artifact reads through ConsolePort", async () => {
    const { port } = createStubGitHubPort("in_progress");
    const consoleCalls: string[] = [];
    const consolePort: ConsolePort = {
      async dispatchWorkflow(req) {
        consoleCalls.push(`console.dispatch:${req.workflow}`);
        return { workflowRunId: 9001, via: "console" };
      },
      async cancelRun(req) {
        consoleCalls.push(`console.cancel:${req.runId}`);
      },
      async deleteRun(req) {
        consoleCalls.push(`console.delete:${req.runId}`);
      },
      async listRunArtifacts(req) {
        consoleCalls.push(`console.listArtifacts:${req.runId}`);
        return [{ kind: "run", id: "55", name: "agent-output" }];
      },
      async fetchRunArtifactText(req) {
        consoleCalls.push(`console.fetchArtifact:${req.artifactId}:${req.entry ?? ""}`);
        return "console artifact content";
      },
      async awaitConsoleEvent(req) {
        consoleCalls.push(`console.await:${req.kind}:${req.id}`);
        return { timedOut: false, event: { repository: req.repository, prNumber: req.id } };
      },
    };

    const service = createCloudDelegateService({
      config: BASE_CONFIG,
      github: port,
      console: consolePort,
    });
    await service.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "on-ad-hoc-agent.yml",
    });
    await service.listArtifacts({ repository: "acme/demo-app", kind: "run", id: 9001 });
    await service.fetchArtifact({
      repository: "acme/demo-app",
      kind: "run",
      id: 9001,
      artifactId: 55,
      entry: "report.md",
    });
    await service.cancelRun({ repository: "acme/demo-app", runId: 9001 });
    await service.deleteRun({ repository: "acme/demo-app", runId: 9001 });
    const waitedPr = await service.awaitEvent({
      repository: "acme/demo-app",
      kind: "pr",
      id: 19,
      fetchStatusAfter: false,
    });
    assert.equal(waitedPr.resourceUrl, buildGitHubResourceUrl("acme/demo-app", "pr", 19));

    assert.deepEqual(consoleCalls, [
      "console.dispatch:on-ad-hoc-agent.yml",
      "console.listArtifacts:9001",
      "console.fetchArtifact:55:report.md",
      "console.cancel:9001",
      "console.delete:9001",
      "console.await:pr:19",
    ]);
  });

  it("includes gh run download fallback hint when fetching run artifact without ConsolePort", async () => {
    const { port } = createStubGitHubPort();
    const service = createCloudDelegateService({ config: BASE_CONFIG, github: port });
    await assert.rejects(
      () =>
        service.fetchArtifact({
          repository: "acme/demo-app",
          kind: "run",
          id: 4001,
          artifactId: 99,
        }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "PRECONDITION_FAILED" &&
        (err.hint ?? "").includes("gh run download 4001 -R acme/demo-app"),
    );
  });
});
