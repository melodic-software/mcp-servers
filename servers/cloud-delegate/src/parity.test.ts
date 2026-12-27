import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { HELP_TEXT, runCli } from "./cli.ts";
import type { ResolvedCloudDelegateConfig } from "./config.ts";
import { TEST_CONFIG, TEST_REPOSITORY, TEST_WORKFLOW } from "./test-support/config.ts";
import { createFactsExec, PUBLIC_FACTS } from "./test-support/facts-command.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";
import { connectCloudDelegate, parseToolJson } from "./test-support/mcp-client.ts";

const README_PATH = fileURLToPath(new URL("../README.md", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("./server.ts", import.meta.url));

const FIXED_MODE = { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 };
const CONFIG: ResolvedCloudDelegateConfig = {
  ...TEST_CONFIG,
  apiReserve: 500,
  factsCommand: ["facts"],
  readonlyRun: FIXED_MODE,
  draftPrRun: FIXED_MODE,
};

interface Scenario {
  readonly name: string;
  readonly config?: ResolvedCloudDelegateConfig;
  readonly state?: Parameters<typeof createFakeGitHub>[0];
  readonly facts?: object;
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly argv: readonly string[];
  readonly expected: readonly string[];
}

const START_INPUT = { repository: TEST_REPOSITORY, task: "Look around" };
const START_ARGV = ["--repo", TEST_REPOSITORY, "--task", "Look around"];
const CONTEXT_REPO = "acme/lib-a";

const SCENARIOS: readonly Scenario[] = [
  {
    name: "a read-only start at the run limit",
    state: { activeRuns: 1 },
    tool: "start_readonly_cloud_run",
    input: START_INPUT,
    argv: ["start-readonly", ...START_ARGV],
    expected: ["RUN_LIMIT_REACHED"],
  },
  {
    name: "a read-only start that names a context repository where they are off",
    facts: { crossRepositoryRead: false },
    tool: "start_readonly_cloud_run",
    input: { ...START_INPUT, contextRepos: [CONTEXT_REPO] },
    argv: ["start-readonly", ...START_ARGV, "--context-repo", CONTEXT_REPO],
    expected: ["CONTEXT_REPOSITORIES_OFF"],
  },
  {
    name: "a draft pull request start for several reasons at once",
    state: { openPullRequests: 1, remainingApiCalls: 1 },
    facts: { visibility: "private", usageAllowance: "exhausted", changeLimit: 1 },
    tool: "start_draft_pr_cloud_run",
    input: START_INPUT,
    argv: ["start-draft-pr", ...START_ARGV],
    expected: ["API_RESERVE_REACHED", "USAGE_ALLOWANCE_EXHAUSTED", "CHANGE_LIMIT_REACHED"],
  },
  {
    name: "a draft pull request start where changes are not allowed",
    facts: { changesAllowed: false },
    tool: "start_draft_pr_cloud_run",
    input: START_INPUT,
    argv: ["start-draft-pr", ...START_ARGV],
    expected: ["CHANGES_NOT_ALLOWED"],
  },
  {
    name: "a dispatch at the change limit",
    state: { openPullRequests: 1 },
    facts: { changeLimit: 1 },
    tool: "dispatch_cloud_workflow",
    input: { repository: TEST_REPOSITORY, workflow: TEST_WORKFLOW },
    argv: ["dispatch", "--allow-dispatch", "--repo", TEST_REPOSITORY, "--workflow", TEST_WORKFLOW],
    expected: ["CHANGE_LIMIT_REACHED"],
  },
  {
    name: "a delegation that adds a trigger label at the change limit",
    state: { openPullRequests: 1 },
    facts: { changeLimit: 1 },
    tool: "delegate_cloud_issue",
    input: { repository: TEST_REPOSITORY, title: "Task", body: "", triggerLabels: ["run-agent"] },
    argv: [
      "delegate",
      "--allow-dispatch",
      "--repo",
      TEST_REPOSITORY,
      "--title",
      "Task",
      "--trigger-label",
      "run-agent",
    ],
    expected: ["CHANGE_LIMIT_REACHED"],
  },
];

function openScenario({ config = CONFIG, state, facts }: Scenario) {
  const github = createFakeGitHub(state);
  const { exec } = createFactsExec({ stdout: JSON.stringify({ ...PUBLIC_FACTS, ...facts }) });
  return { options: { config, github: github.port, exec }, calls: github.calls };
}

async function refuseOverMcp(scenario: Scenario) {
  const { options, calls } = openScenario(scenario);
  const { client, close } = await connectCloudDelegate({ ...options, allowDispatch: true });
  try {
    const result = await client.callTool({ name: scenario.tool, arguments: scenario.input });
    return { failed: result.isError, refusal: parseToolJson(result), calls };
  } finally {
    await close();
  }
}

async function refuseOverCli(scenario: Scenario) {
  const { options, calls } = openScenario(scenario);
  const written: string[] = [];
  const io = { stdout: () => {}, stderr: (text: string) => void written.push(text) };
  const exitCode = await runCli(scenario.argv, { ...options, io });
  return { failed: exitCode === 1, refusal: JSON.parse(written.join("")), calls };
}

describe("refusals over MCP and the CLI", () => {
  for (const scenario of SCENARIOS) {
    it(`gives the same answer to ${scenario.name}`, async () => {
      const overMcp = await refuseOverMcp(scenario);
      const overCli = await refuseOverCli(scenario);
      assert.deepEqual(overCli, overMcp);
      assert.equal(overCli.failed, true);
      assert.equal(overCli.refusal.code, "POLICY_DENIED");
      assert.deepEqual(
        overCli.refusal.reasons.map((reason: { readonly code: string }) => reason.code),
        scenario.expected,
      );
      const changing = /dispatch|createIssue|linkSubIssue|addLabels|cancel|delete/;
      assert.deepEqual(
        overCli.calls.filter((call) => changing.test(call)),
        [],
      );
    });
  }

  it("describes a target with the same answer", async () => {
    const scenario: Scenario = {
      name: "describe",
      state: { activeRuns: 1 },
      facts: { changesAllowed: false, crossRepositoryRead: false },
      tool: "describe_cloud_target",
      input: { repository: TEST_REPOSITORY },
      argv: ["describe", "--repo", TEST_REPOSITORY],
      expected: [],
    };
    const overMcp = await refuseOverMcp(scenario);
    const { options } = openScenario(scenario);
    let stdout = "";
    const io = {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: () => {},
    };
    assert.equal(await runCli(scenario.argv, { ...options, io }), 0);
    assert.deepEqual(JSON.parse(stdout), overMcp.refusal);
    assert.equal(JSON.parse(stdout).contextRepositoriesAllowed, false);
  });
});

describe("cloud-delegate CLI, MCP schema, and README parity", () => {
  it("keeps HELP_TEXT, README.md, and server.ts schemas aligned with zero issue_number drift", async () => {
    const [readme, serverSource] = await Promise.all([
      readFile(README_PATH, "utf8"),
      readFile(SERVER_PATH, "utf8"),
    ]);

    assert.equal(
      serverSource.includes("issue_number"),
      false,
      "server.ts must document kebab-case issue-number, never snake_case issue_number",
    );
    assert.ok(serverSource.includes("issueNumberInputKey"));

    for (const flag of [
      "--version",
      "--body-file",
      "--trigger-label",
      "--no-issue-number-input",
      "--issue-number-key",
      "--no-status",
      "--fail-on-timeout",
      "--max-chars",
      "--confirm",
      "--task",
      "--allow-dispatch",
      "--allow-delete",
    ]) {
      assert.ok(HELP_TEXT.includes(flag), `HELP_TEXT missing ${flag}`);
      assert.ok(readme.includes(flag), `README.md missing ${flag}`);
    }
  });
});
