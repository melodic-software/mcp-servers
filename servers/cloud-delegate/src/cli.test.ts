import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLI_VERSION, runCli } from "./cli.ts";
import type { ResolvedCloudDelegateConfig } from "./config.ts";
import type { GitHubPort } from "./port-types.ts";

const TEST_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: ["acme/demo-app"],
  allowedWorkflows: ["on-ad-hoc-agent.yml"],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
};

function createFakeGitHubPort(
  options: {
    readonly timedOut?: boolean;
    readonly capturedBodies?: string[];
    readonly capturedInputs?: Record<string, string>[];
  } = {},
): GitHubPort {
  return {
    async getRepositoryMetadata(req) {
      return {
        id: req.repository === "acme/lib-a" ? 501 : 500,
        visibility: "private",
        isPrivate: true,
      };
    },
    async dispatchWorkflow(req) {
      options.capturedInputs?.push({ ...req.inputs });
      return { workflowRunId: 1234, via: "github" };
    },
    async createIssue(req) {
      options.capturedBodies?.push(req.body);
      return { number: 88, url: "https://github.com/acme/demo-app/issues/88" };
    },
    async linkSubIssue() {},
    async addIssueLabels() {},
    async getIssueStatus() {
      return {
        number: 88,
        title: "Test issue",
        state: "OPEN",
        url: "https://github.com/acme/demo-app/issues/88",
        labels: [],
        labelsTruncated: false,
        subIssues: [],
        subIssuesTruncated: false,
      };
    },
    async getRunStatus() {
      return {
        id: 1234,
        name: "Agent",
        status: "completed",
        conclusion: "success",
        htmlUrl: "https://github.com/acme/demo-app/actions/runs/1234",
        jobs: [],
      };
    },
    async getPrStatus() {
      return {
        number: 9,
        title: "Test PR",
        state: "OPEN",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        url: "https://github.com/acme/demo-app/pull/9",
      };
    },
    async listIssueArtifacts() {
      return [{ kind: "issue", id: "1", name: "explore.md" }];
    },
    async viewIssueArtifact() {
      return "# Artifact Content";
    },
    async listPrArtifacts() {
      return [];
    },
    async viewPrArtifact() {
      return "";
    },
    async listRunArtifacts() {
      return [];
    },
    async awaitEvent() {
      return { timedOut: Boolean(options.timedOut), event: null };
    },
    async watchRun(req) {
      return {
        timedOut: Boolean(options.timedOut),
        event: options.timedOut ? null : { source: "run-status-check", runId: req.runId },
      };
    },
    async listRunJobs() {
      return [];
    },
    async cancelRun() {},
    async deleteRun() {},
  };
}

describe("cloud-delegate CLI", () => {
  it("prints help and --version and exits 0", async () => {
    let stdout = "";
    assert.equal(
      await runCli(["--help"], {
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
        },
      }),
      0,
    );
    assert.match(stdout, /Usage:/);

    let verOut = "";
    assert.equal(
      await runCli(["--version"], {
        io: {
          stdout: (t) => {
            verOut += t;
          },
          stderr: () => {},
        },
      }),
      0,
    );
    assert.equal(verOut.trim(), `cloud-delegate ${CLI_VERSION}`);
  });

  it("supports --body-file -, markdown --body values, and --fail-on-timeout exit code 124", async () => {
    const bodies: string[] = [];
    const github = createFakeGitHubPort({ timedOut: true, capturedBodies: bodies });

    let stdout = "";
    const code1 = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "Brief", "--body-file", "-"],
      {
        config: TEST_CONFIG,
        github,
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
          readStdin: async () => "-- heading from stdin",
        },
      },
    );
    assert.equal(code1, 0);
    assert.equal(bodies[0], "-- heading from stdin");
    assert.equal(JSON.parse(stdout).issue.number, 88);

    const code2 = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "DashBody", "--body", "---\nfrontmatter"],
      {
        config: TEST_CONFIG,
        github,
        io: { stdout: () => {}, stderr: () => {} },
      },
    );
    assert.equal(code2, 0);
    assert.equal(bodies[1], "---\nfrontmatter");

    let timeoutOut = "";
    const timeoutCode = await runCli(
      ["await", "--repo", "acme/demo-app", "--kind", "run", "--id", "1234", "--fail-on-timeout"],
      {
        config: TEST_CONFIG,
        github,
        io: {
          stdout: (t) => {
            timeoutOut += t;
          },
          stderr: () => {},
        },
      },
    );
    assert.equal(timeoutCode, 124);
    assert.equal(JSON.parse(timeoutOut).timedOut, true);
  });

  it("returns exit code 2 for unknown flags/commands and requires --confirm for delete", async () => {
    let errFlag = "";
    assert.equal(
      await runCli(["targets", "--bogus-flag"], {
        config: TEST_CONFIG,
        github: createFakeGitHubPort(),
        io: {
          stdout: () => {},
          stderr: (t) => {
            errFlag += t;
          },
        },
      }),
      2,
    );
    assert.equal(JSON.parse(errFlag).code, "USAGE");

    let errConfirm = "";
    assert.equal(
      await runCli(["delete", "--repo", "acme/demo-app", "--run", "1234"], {
        config: TEST_CONFIG,
        github: createFakeGitHubPort(),
        io: {
          stdout: () => {},
          stderr: (t) => {
            errConfirm += t;
          },
        },
      }),
      1,
    );
    assert.equal(JSON.parse(errConfirm).code, "CONFIRMATION_REQUIRED");
    assert.match(JSON.parse(errConfirm).hint, /--confirm/);

    let okDelete = "";
    assert.equal(
      await runCli(["delete", "--repo", "acme/demo-app", "--run", "1234", "--confirm"], {
        config: TEST_CONFIG,
        github: createFakeGitHubPort(),
        io: {
          stdout: (t) => {
            okDelete += t;
          },
          stderr: () => {},
        },
      }),
      0,
    );
    assert.equal(JSON.parse(okDelete).deleted, true);
  });

  it("rejects awaiting an issue as a usage error", async () => {
    let stderr = "";
    const code = await runCli(
      ["await", "--repo", "acme/demo-app", "--kind", "issue", "--id", "9"],
      {
        config: TEST_CONFIG,
        github: createFakeGitHubPort(),
        io: {
          stdout: () => {},
          stderr: (t) => {
            stderr += t;
          },
        },
      },
    );
    assert.equal(code, 2);
    assert.match(stderr, /Issues cannot be awaited/);
  });

  it("reads --body-file through injected fs/io ports without touching the real filesystem", async () => {
    const bodies: string[] = [];
    const github = createFakeGitHubPort({ capturedBodies: bodies });

    const codeViaIo = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "IoBody", "--body-file", "brief.md"],
      {
        config: TEST_CONFIG,
        github,
        io: {
          stdout: () => {},
          stderr: () => {},
          readFile: async (filePath) => `loaded:${filePath}`,
        },
      },
    );
    assert.equal(codeViaIo, 0);
    assert.equal(bodies[0], "loaded:brief.md");

    const codeViaFs = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "FsBody", "--body-file", "spec.md"],
      {
        config: TEST_CONFIG,
        github,
        fs: { readFile: async (filePath) => (filePath === "spec.md" ? "from-fs-port" : undefined) },
        io: { stdout: () => {}, stderr: () => {} },
      },
    );
    assert.equal(codeViaFs, 0);
    assert.equal(bodies[1], "from-fs-port");

    let missingErr = "";
    const codeMissing = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "Missing", "--body-file", "absent.md"],
      {
        config: TEST_CONFIG,
        github,
        fs: { readFile: async () => undefined },
        io: {
          stdout: () => {},
          stderr: (t) => {
            missingErr += t;
          },
        },
      },
    );
    assert.equal(codeMissing, 2);
    assert.equal(JSON.parse(missingErr).code, "USAGE");
  });

  it("forwards repeatable --context-repo and --prefetch-url flags on dispatch", async () => {
    const capturedInputs: Record<string, string>[] = [];
    let stdout = "";
    const code = await runCli(
      [
        "dispatch",
        "--repo",
        "acme/demo-app",
        "--workflow",
        "on-ad-hoc-agent.yml",
        "--context-repo",
        "acme/lib-a",
        "--prefetch-url",
        "https://docs.github.com/en/actions",
      ],
      {
        config: TEST_CONFIG,
        github: createFakeGitHubPort({ capturedInputs }),
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).workflowRunId, 1234);
    assert.equal(capturedInputs[0]?.context_repos, "acme/lib-a");
    assert.equal(capturedInputs[0]?.context_repo_ids, "501");
    assert.equal(capturedInputs[0]?.prefetch_urls, "https://docs.github.com/en/actions");
  });
});
