import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import { buildGitHubResourceUrl, createCloudDelegateService } from "./core.ts";
import type { ConsolePort, GitHubPort } from "./ports.ts";

const BASE_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: ["acme/demo-app"],
  allowedWorkflows: ["on-ad-hoc-agent.yml"],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
};

function createStubGitHubPort(): {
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
        subIssues: [],
      };
    },
    async getRunStatus(req) {
      calls.push(`gh.runStatus:${req.runId}`);
      return {
        id: req.runId,
        name: "Ad-hoc Agent",
        status: "completed",
        conclusion: "success",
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
      /allowlist/i,
    );
    await assert.rejects(
      () =>
        service.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "unapproved.yml",
        }),
      /allowlist/i,
    );
    assert.deepEqual(calls, []);
  });

  it("delegates an issue with native Sub-Issue linking, trigger labels, and workflow dispatch", async () => {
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

  it("waits event-driven via gh event listen for PRs and gh run watch for runs", async () => {
    const { port, calls } = createStubGitHubPort();
    const service = createCloudDelegateService({ config: BASE_CONFIG, github: port });

    const waitedPr = await service.awaitEvent({
      repository: "acme/demo-app",
      kind: "pr",
      id: 19,
      timeoutSeconds: 120,
    });
    assert.equal(waitedPr.timedOut, false);
    assert.equal(waitedPr.resourceUrl, buildGitHubResourceUrl("acme/demo-app", "pr", 19));

    const waitedRun = await service.awaitEvent({
      repository: "acme/demo-app",
      kind: "run",
      id: 4001,
      timeoutSeconds: 120,
    });
    assert.equal(waitedRun.timedOut, false);
    assert.equal((waitedRun.status as { conclusion: string | null }).conclusion, "success");

    assert.deepEqual(calls, [
      "gh.await:https://github.com/acme/demo-app/pull/19:com.github.pull_request.review.submitted.v1,com.github.pull_request.comment.created.v1,com.github.pull_request.state.changed.v1,com.github.pull_request.check_suite.status.changed.v1",
      "gh.prStatus:19",
      "gh.watchRun:4001",
      "gh.runStatus:4001",
    ]);

    await assert.rejects(
      () => service.awaitEvent({ repository: "acme/demo-app", kind: "issue", id: 77 }),
      /only supports pull requests/i,
    );
  });

  it("routes dispatch, cancel, delete, and run artifact reads through ConsolePort when configured", async () => {
    const { port } = createStubGitHubPort();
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
        return { timedOut: false, event: { repository: req.repository, id: req.id } };
      },
    };

    const service = createCloudDelegateService({
      config: BASE_CONFIG,
      github: port,
      console: consolePort,
    });

    const dispatched = await service.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "on-ad-hoc-agent.yml",
    });
    assert.equal(dispatched.via, "console");

    const artifacts = await service.listArtifacts({
      repository: "acme/demo-app",
      kind: "run",
      id: 9001,
    });
    assert.equal(artifacts[0]?.id, "55");

    const fetched = await service.fetchArtifact({
      repository: "acme/demo-app",
      kind: "run",
      id: 9001,
      artifactId: 55,
      entry: "report.md",
    });
    assert.equal(fetched.content, "console artifact content");

    const cancelled = await service.cancelRun({ repository: "acme/demo-app", runId: 9001 });
    assert.equal(cancelled.via, "console");

    const deleted = await service.deleteRun({ repository: "acme/demo-app", runId: 9001 });
    assert.equal(deleted.via, "console");

    const awaitedPr = await service.awaitEvent({
      repository: "acme/demo-app",
      kind: "pr",
      id: 19,
      fetchStatusAfter: false,
    });
    assert.equal(awaitedPr.timedOut, false);

    assert.deepEqual(consoleCalls, [
      "console.dispatch:on-ad-hoc-agent.yml",
      "console.listArtifacts:9001",
      "console.fetchArtifact:55:report.md",
      "console.cancel:9001",
      "console.delete:9001",
      "console.await:pr:19",
    ]);
  });

  it("explains consoleUrl requirement when fetching run artifact without ConsolePort", async () => {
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
      /consoleUrl/i,
    );
  });
});
