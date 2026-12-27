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

function createStubGitHubPort(
  runStatus = "in_progress",
  repoMeta: Readonly<
    Record<
      string,
      { readonly id: number; readonly visibility: string; readonly isPrivate: boolean }
    >
  > = {},
): {
  readonly port: GitHubPort;
  readonly calls: string[];
} {
  const calls: string[] = [];
  const port: GitHubPort = {
    async getRepositoryMetadata(req) {
      calls.push(`gh.repoMeta:${req.repository}`);
      const custom = repoMeta[req.repository];
      if (custom !== undefined) return custom;
      return { id: 1001, visibility: "private", isPrivate: true };
    },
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

  it("short-circuits awaitEvent when terminal pre-check finds an already-completed run", async () => {
    const { port } = createStubGitHubPort("completed");
    let sseOpened = false;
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
      async awaitConsoleEvent() {
        sseOpened = true;
        return { timedOut: true, event: null };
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
    assert.equal(sseOpened, false);
    assert.equal(waited.timedOut, false);
    assert.deepEqual(waited.event, { source: "pre-check", terminal: true });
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

  it("auto-resolves verified context_repo_ids on private callers and omits them on public callers while validating prefetchUrls", async () => {
    const { port: privPort, calls: privCalls } = createStubGitHubPort("in_progress", {
      "acme/demo-app": { id: 10, visibility: "private", isPrivate: true },
      "acme/lib-a": { id: 201, visibility: "private", isPrivate: true },
      "acme/.github": { id: 202, visibility: "public", isPrivate: false },
    });
    const privService = createCloudDelegateService({ config: BASE_CONFIG, github: privPort });
    await privService.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "on-ad-hoc-agent.yml",
      contextRepos: ["acme/lib-a", "acme/demo-app", "ACME/LIB-A", "acme/.github"],
      prefetchUrls: ["https://docs.github.com/en/actions", "https://nodejs.org/api/"],
    });
    assert.ok(
      privCalls.some((c) =>
        c.includes(
          '"context_repos":"acme/lib-a,acme/.github","context_repo_ids":"201,202","prefetch_urls":"https://docs.github.com/en/actions\\nhttps://nodejs.org/api/"',
        ),
      ),
    );

    const { port: pubPort, calls: pubCalls } = createStubGitHubPort("in_progress", {
      "acme/demo-app": { id: 10, visibility: "public", isPrivate: false },
      "acme/public-lib": { id: 301, visibility: "public", isPrivate: false },
      "acme/secret-lib": { id: 302, visibility: "private", isPrivate: true },
    });
    const pubService = createCloudDelegateService({ config: BASE_CONFIG, github: pubPort });
    await pubService.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "on-ad-hoc-agent.yml",
      contextRepos: ["acme/public-lib"],
    });
    const pubDispatch = pubCalls.find((c) => c.startsWith("gh.dispatch:")) ?? "";
    assert.ok(pubDispatch.includes('"context_repos":"acme/public-lib"'));
    assert.equal(pubDispatch.includes("context_repo_ids"), false);

    await assert.rejects(
      () =>
        pubService.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "on-ad-hoc-agent.yml",
          contextRepos: ["acme/secret-lib"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "ALLOWLIST_DENIED",
    );

    await assert.rejects(
      () =>
        privService.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "on-ad-hoc-agent.yml",
          contextRepos: ["other-org/repo"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
    );

    await assert.rejects(
      () =>
        privService.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "on-ad-hoc-agent.yml",
          prefetchUrls: ["http://docs.github.com/en"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
    );

    await assert.rejects(
      () =>
        privService.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "on-ad-hoc-agent.yml",
          prefetchUrls: ["https://user:pass@docs.github.com/en"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
    );

    await assert.rejects(
      () =>
        privService.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "on-ad-hoc-agent.yml",
          inputs: { context_repos: "acme/lib-a" },
          contextRepos: ["acme/lib-a"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
    );
  });

  it("validates contextRepos and prefetchUrls in delegateIssue before creating any issue", async () => {
    const { port, calls } = createStubGitHubPort("in_progress", {
      "acme/demo-app": { id: 10, visibility: "public", isPrivate: false },
      "acme/secret-lib": { id: 302, visibility: "private", isPrivate: true },
      "acme/public-lib": { id: 301, visibility: "public", isPrivate: false },
    });
    const service = createCloudDelegateService({ config: BASE_CONFIG, github: port });

    await assert.rejects(
      () =>
        service.delegateIssue({
          repository: "acme/demo-app",
          title: "Should not be created on bad prefetch URL",
          body: "",
          workflow: "on-ad-hoc-agent.yml",
          prefetchUrls: ["http://insecure.example.com/doc"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
    );

    await assert.rejects(
      () =>
        service.delegateIssue({
          repository: "acme/demo-app",
          title: "Should not be created on disallowed context repo",
          body: "",
          workflow: "on-ad-hoc-agent.yml",
          contextRepos: ["acme/secret-lib"],
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "ALLOWLIST_DENIED",
    );
    assert.deepEqual(
      calls.filter((c) => c.startsWith("gh.createIssue:")),
      [],
    );

    const ok = await service.delegateIssue({
      repository: "acme/demo-app",
      title: "Valid delegated issue with context",
      body: "",
      workflow: "on-ad-hoc-agent.yml",
      contextRepos: ["acme/public-lib"],
      prefetchUrls: ["https://docs.github.com/en/actions"],
    });
    assert.equal(ok.issue.number, 77);
    assert.ok(
      calls.some((c) =>
        c.includes(
          '"context_repos":"acme/public-lib","prefetch_urls":"https://docs.github.com/en/actions","issue-number":"77"',
        ),
      ),
    );
  });

  it("caps fetchArtifact output at maxChars with truncation metadata and steering guidance", async () => {
    const bigPayload = `${"x".repeat(120)}é`;
    const { port } = createStubGitHubPort();
    const customPort: GitHubPort = {
      ...port,
      async viewIssueArtifact() {
        return bigPayload;
      },
    };
    const service = createCloudDelegateService({ config: BASE_CONFIG, github: customPort });

    const truncated = await service.fetchArtifact({
      repository: "acme/demo-app",
      kind: "issue",
      id: 77,
      artifactId: 1,
      maxChars: 50,
    });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.content.length, 50);
    assert.equal(truncated.totalChars, 121);
    assert.equal(truncated.totalBytes, 122);
    assert.equal(truncated.maxChars, 50);
    assert.match(truncated.guidance ?? "", /truncated to 50 of 121/i);

    const full = await service.fetchArtifact({
      repository: "acme/demo-app",
      kind: "issue",
      id: 77,
      artifactId: 1,
      maxChars: 500,
    });
    assert.equal(full.truncated, false);
    assert.equal(full.content, bigPayload);
    assert.equal(full.guidance, undefined);
  });
});
