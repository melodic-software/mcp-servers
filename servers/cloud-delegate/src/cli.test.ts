import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runCli } from "./cli.ts";
import type { ResolvedCloudDelegateConfig } from "./config.ts";
import type { GitHubPort } from "./ports.ts";

const TEST_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: ["acme/demo-app"],
  allowedWorkflows: ["on-ad-hoc-agent.yml"],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
};

function createFakeGitHubPort(): GitHubPort {
  return {
    async dispatchWorkflow() {
      return { workflowRunId: 1234, via: "github" };
    },
    async createIssue() {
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
        subIssues: [],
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
      return { timedOut: false, event: { type: "com.github.pull_request.review.submitted.v1" } };
    },
    async watchRun(req) {
      return { timedOut: false, event: { source: "gh-run-watch", runId: req.runId } };
    },
    async cancelRun() {},
    async deleteRun() {},
  };
}

describe("cloud-delegate CLI", () => {
  it("prints help text and exits 0 on --help", async () => {
    let stdout = "";
    const code = await runCli(["--help"], {
      io: {
        stdout: (t) => {
          stdout += t;
        },
        stderr: () => {},
      },
    });
    assert.equal(code, 0);
    assert.match(stdout, /Usage:/);
  });

  it("emits JSON for targets, dispatch, await, and fetch-artifact", async () => {
    const github = createFakeGitHubPort();
    const invoke = async (argv: string[]) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        config: TEST_CONFIG,
        github,
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: (t) => {
            stderr += t;
          },
        },
      });
      return { code, stdout, stderr };
    };

    const targets = await invoke(["targets"]);
    assert.equal(targets.code, 0);
    assert.deepEqual(JSON.parse(targets.stdout).repositories, ["acme/demo-app"]);

    const dispatched = await invoke([
      "dispatch",
      "--repo",
      "acme/demo-app",
      "--workflow",
      "on-ad-hoc-agent.yml",
      "--input",
      "task=audit",
    ]);
    assert.equal(dispatched.code, 0);
    assert.equal(JSON.parse(dispatched.stdout).workflowRunId, 1234);

    const awaited = await invoke([
      "await",
      "--repo",
      "acme/demo-app",
      "--kind",
      "run",
      "--id",
      "1234",
      "--timeout",
      "60",
    ]);
    assert.equal(awaited.code, 0);
    assert.equal(JSON.parse(awaited.stdout).timedOut, false);

    const artifact = await invoke([
      "fetch-artifact",
      "--repo",
      "acme/demo-app",
      "--kind",
      "issue",
      "--id",
      "88",
      "--artifact",
      "1",
    ]);
    assert.equal(artifact.code, 0);
    assert.equal(JSON.parse(artifact.stdout).content, "# Artifact Content");
  });

  it("returns exit code 1 with JSON error on stderr for unknown command or disallowed repo", async () => {
    let stderr = "";
    const code = await runCli(
      ["status", "--repo", "acme/forbidden", "--kind", "issue", "--id", "1"],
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
    assert.equal(code, 1);
    assert.match(JSON.parse(stderr).error, /allowlist/i);
  });
});
