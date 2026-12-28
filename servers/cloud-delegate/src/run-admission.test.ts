import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import { CloudDelegateError, createCloudDelegator } from "./core.ts";
import type { ConsolePort } from "./port-types.ts";
import {
  STARTED_RUN,
  TEST_CONFIG,
  TEST_CONTEXT_REPOSITORY,
  TEST_REF,
  TEST_REPOSITORY,
  TEST_WORKFLOW,
} from "./test-support/config.ts";
import { createFactsExec, PUBLIC_FACTS } from "./test-support/facts-command.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";

const CONFIG: ResolvedCloudDelegateConfig = {
  ...TEST_CONFIG,
  consoleWriteRouting: "console-first",
  repositories: [TEST_REPOSITORY, TEST_CONTEXT_REPOSITORY],
  factsCommand: ["facts"],
  readonlyRun: { workflow: "fixed.yml", capability: "custom", maxActivePerRepository: 1 },
  draftPrRun: { workflow: "fixed.yml", maxActivePerRepository: 1 },
};
const OPT_INS = { allowDispatch: true, allowDelete: true };
const START = { repository: TEST_REPOSITORY, task: "Look around" };
const DISPATCH = { repository: TEST_REPOSITORY, workflow: TEST_WORKFLOW };
const ISSUE = { repository: TEST_REPOSITORY, title: "Task", body: "" };
const RUN = { repository: TEST_REPOSITORY, runId: 7 };

function createRecordingConsole() {
  const calls: string[] = [];
  const record =
    <T>(name: string, result: T) =>
    async () => {
      calls.push(name);
      return result;
    };
  const port: ConsolePort = {
    dispatchWorkflow: record("dispatch", { workflowRunId: 9, via: "console" as const }),
    cancelRun: record("cancel", undefined),
    deleteRun: record("delete", undefined),
    listRunArtifacts: record("list", []),
    fetchRunArtifactText: record("fetch", ""),
  };
  return { port, calls };
}

function openService(options: {
  readonly config?: ResolvedCloudDelegateConfig;
  readonly optIns?: { readonly allowDispatch?: boolean; readonly allowDelete?: boolean };
  readonly facts?: object;
  readonly github?: ReturnType<typeof createFakeGitHub>;
}) {
  const github = options.github ?? createFakeGitHub();
  const localConsole = createRecordingConsole();
  const service = createCloudDelegator({
    config: options.config ?? CONFIG,
    ...options.optIns,
    github: github.port,
    console: localConsole.port,
    exec: createFactsExec({ stdout: JSON.stringify({ ...PUBLIC_FACTS, ...options.facts }) }).exec,
  });
  return { service, githubCalls: github.calls, consoleCalls: localConsole.calls };
}

function rejectsWith(code: string, reasons?: readonly string[]) {
  return (error: unknown) => {
    assert.ok(error instanceof CloudDelegateError);
    assert.equal(error.code, code);
    assert.deepEqual(
      error.reasons?.map((reason) => reason.code),
      reasons,
    );
    return true;
  };
}

describe("actions without their opt-in", () => {
  it("refuses every changing action and calls nothing when nothing is enabled", async () => {
    const { service, githubCalls, consoleCalls } = openService({ config: TEST_CONFIG });
    const attempts = [
      () => service.startBoundedRun("readonlyRun", START),
      () => service.startBoundedRun("draftPrRun", START),
      () => service.dispatchWorkflow(DISPATCH),
      () => service.delegateIssue(ISSUE),
      () => service.delegateIssue({ ...ISSUE, triggerLabels: ["run-agent"] }),
      () => service.delegateIssue({ ...ISSUE, workflow: TEST_WORKFLOW }),
      () => service.cancelRun(RUN),
      () => service.deleteRun(RUN),
    ];
    for (const attempt of attempts) {
      await assert.rejects(attempt, rejectsWith("POLICY_DENIED", ["NOT_ENABLED"]));
    }
    assert.deepEqual(githubCalls, []);
    assert.deepEqual(consoleCalls, []);
  });

  it("keeps the dispatch and delete opt-ins apart", async () => {
    const dispatchOnly = openService({ optIns: { allowDispatch: true } });
    await assert.rejects(
      () => dispatchOnly.service.deleteRun(RUN),
      rejectsWith("POLICY_DENIED", ["NOT_ENABLED"]),
    );
    const deleteOnly = openService({ optIns: { allowDelete: true } });
    await assert.rejects(
      () => deleteOnly.service.cancelRun(RUN),
      rejectsWith("POLICY_DENIED", ["NOT_ENABLED"]),
    );
    assert.equal((await deleteOnly.service.deleteRun(RUN)).deleted, true);
    assert.deepEqual(deleteOnly.consoleCalls, ["delete"]);
  });

  it("does not let the dispatch opt-in enable a start tool that is not configured", async () => {
    const { service, consoleCalls } = openService({ config: TEST_CONFIG, optIns: OPT_INS });
    await assert.rejects(
      () => service.startBoundedRun("draftPrRun", START),
      rejectsWith("POLICY_DENIED", ["NOT_ENABLED"]),
    );
    assert.deepEqual(consoleCalls, []);
  });
});

describe("refused starts and delegations", () => {
  it("creates nothing when the policy refuses", async () => {
    const { service, githubCalls, consoleCalls } = openService({
      optIns: OPT_INS,
      facts: { visibility: "private", usageAllowance: "exhausted" },
      github: createFakeGitHub({ activeRuns: 1 }),
    });
    const attempts = [
      {
        run: () => service.startBoundedRun("readonlyRun", START),
        codes: ["USAGE_ALLOWANCE_EXHAUSTED", "RUN_LIMIT_REACHED"],
      },
      {
        run: () => service.startBoundedRun("draftPrRun", START),
        codes: ["USAGE_ALLOWANCE_EXHAUSTED", "RUN_LIMIT_REACHED"],
      },
      { run: () => service.dispatchWorkflow(DISPATCH), codes: ["USAGE_ALLOWANCE_EXHAUSTED"] },
      {
        run: () => service.delegateIssue({ ...ISSUE, workflow: TEST_WORKFLOW }),
        codes: ["USAGE_ALLOWANCE_EXHAUSTED"],
      },
      {
        run: () => service.delegateIssue({ ...ISSUE, triggerLabels: ["run-agent"] }),
        codes: ["USAGE_ALLOWANCE_EXHAUSTED"],
      },
    ];
    for (const { run, codes } of attempts) {
      await assert.rejects(run, rejectsWith("POLICY_DENIED", codes));
    }
    assert.deepEqual(new Set(githubCalls), new Set(["gh.recentRuns:fixed.yml"]));
    assert.deepEqual(consoleCalls, []);
  });

  it("asks the policy before it looks up a context repository", async () => {
    const { service, githubCalls, consoleCalls } = openService({
      optIns: OPT_INS,
      facts: { crossRepositoryRead: false },
    });
    const contextRepos = [TEST_CONTEXT_REPOSITORY];
    for (const attempt of [
      () => service.startBoundedRun("readonlyRun", { ...START, contextRepos }),
      () => service.startBoundedRun("draftPrRun", { ...START, contextRepos }),
      () => service.dispatchWorkflow({ ...DISPATCH, contextRepos }),
      () => service.delegateIssue({ ...ISSUE, workflow: TEST_WORKFLOW, contextRepos }),
    ]) {
      await assert.rejects(attempt, rejectsWith("POLICY_DENIED", ["CONTEXT_REPOSITORIES_OFF"]));
    }
    assert.deepEqual(new Set(githubCalls), new Set(["gh.recentRuns:fixed.yml"]));
    assert.deepEqual(consoleCalls, []);
  });

  it("leaves dispatch and delegate alone where public starts are off", async () => {
    const { service, consoleCalls } = openService({
      config: { ...CONFIG, publicStartsEnabled: false },
      optIns: OPT_INS,
    });
    const { readonlyRun, draftPrRun } = await service.describeTarget(DISPATCH);
    for (const { reasons } of [readonlyRun, draftPrRun]) {
      assert.deepEqual(
        reasons.map((reason) => reason.code),
        ["PUBLIC_STARTS_OFF"],
      );
    }
    await service.dispatchWorkflow(DISPATCH);
    await service.delegateIssue({ ...ISSUE, workflow: TEST_WORKFLOW });
    assert.deepEqual(consoleCalls, ["dispatch", "dispatch"]);
  });

  it("cancels while the API reserve is reached", async () => {
    const { service, consoleCalls } = openService({
      config: { ...CONFIG, apiReserve: 500 },
      optIns: OPT_INS,
      github: createFakeGitHub({ remainingApiCalls: 1 }),
    });
    assert.equal((await service.cancelRun(RUN)).cancelled, true);
    assert.deepEqual(consoleCalls, ["cancel"]);
  });
});

describe("starting a run in a fixed mode", () => {
  it("starts a draft run with open pull requests despite a legacy changeLimit", async () => {
    let countedPullRequests = false;
    const service = createCloudDelegator({
      config: CONFIG,
      exec: {
        async execFile(file, args) {
          let result: object = { workflow_runs: [] };
          if (file === "facts") result = { ...PUBLIC_FACTS, changeLimit: 1 };
          if (args.some((arg) => arg.includes("pullRequests("))) {
            countedPullRequests = true;
            result = { data: { repository: { pullRequests: { totalCount: 2 } } } };
          }
          if (args.includes("POST")) result = { workflow_run_id: STARTED_RUN.runId };
          return { stdout: JSON.stringify(result), stderr: "", exitCode: 0 };
        },
      },
    });
    assert.deepEqual(await service.startBoundedRun("draftPrRun", START), STARTED_RUN);
    assert.equal(countedPullRequests, false);
  });

  const modes = [
    { kind: "readonlyRun", mode: "readonly" },
    { kind: "draftPrRun", mode: "draft-pr" },
  ] as const;
  for (const { kind, mode } of modes) {
    it(`starts ${kind} as ${mode}, whatever the caller or the settings add`, async () => {
      const github = createFakeGitHub();
      const tampered = {
        workflow: "fixed.yml",
        capability: "pr",
        maxActivePerRepository: 1,
        mode: "pr",
        inputs: { mode: "pr" },
      };
      const service = createCloudDelegator({
        config: { ...CONFIG, [kind]: tampered },
        github: github.port,
        exec: createFactsExec().exec,
      });
      const extras = { mode: "pr", inputs: { mode: "pr" }, workflow: "other.yml", ref: "x" };
      const result = await service.startBoundedRun(kind, { ...START, ...extras });
      assert.deepEqual(result, STARTED_RUN);
      assert.equal(
        github.calls.at(-1),
        `gh.dispatch:${TEST_REPOSITORY}:fixed.yml@${TEST_REF}:{"task_instructions":"Look around","capability":"pr","mode":"${mode}"}`,
      );
    });
  }

  it("passes verified context repositories on", async () => {
    const github = createFakeGitHub();
    const service = createCloudDelegator({
      config: CONFIG,
      github: github.port,
      exec: createFactsExec().exec,
    });
    await service.startBoundedRun("draftPrRun", {
      ...START,
      contextRepos: [TEST_CONTEXT_REPOSITORY],
    });
    assert.equal(
      github.calls.at(-1),
      `gh.dispatch:${TEST_REPOSITORY}:fixed.yml@${TEST_REF}:{"task_instructions":"Look around","context_repos":"${TEST_CONTEXT_REPOSITORY}","context_repo_ids":"1001","mode":"draft-pr"}`,
    );
  });

  it("refuses a context repository that the operator did not list, and reads nothing", async () => {
    const { service, githubCalls, consoleCalls } = openService({ optIns: OPT_INS });
    const contextRepos = [TEST_CONTEXT_REPOSITORY, "acme/unlisted"];
    for (const { kind } of modes) {
      await assert.rejects(
        () => service.startBoundedRun(kind, { ...START, contextRepos }),
        rejectsWith("ALLOWLIST_DENIED"),
      );
    }
    assert.deepEqual(githubCalls, []);
    assert.deepEqual(consoleCalls, []);
    await service.dispatchWorkflow({ ...DISPATCH, contextRepos });
    await service.delegateIssue({ ...ISSUE, workflow: TEST_WORKFLOW, contextRepos });
    assert.deepEqual(consoleCalls, ["dispatch", "dispatch"]);
  });

  it("accepts a task of 1 to 4000 characters", async () => {
    const { service, consoleCalls } = openService({});
    for (const task of ["", "  \n", "a".repeat(4_001)]) {
      await assert.rejects(
        () => service.startBoundedRun("readonlyRun", { ...START, task }),
        rejectsWith("USAGE"),
      );
    }
    assert.deepEqual(consoleCalls, []);
    await service.startBoundedRun("readonlyRun", { ...START, task: "a".repeat(4_000) });
    assert.deepEqual(consoleCalls, ["dispatch"]);
  });

  it("says not to start again when GitHub returns no run ID", async () => {
    const service = createCloudDelegator({
      config: CONFIG,
      github: createFakeGitHub({ workflowRunId: undefined }).port,
      exec: createFactsExec().exec,
    });
    assert.deepEqual(await service.startBoundedRun("readonlyRun", START), {
      repository: TEST_REPOSITORY,
      note: "The run started but its ID is unknown. Do not start it again.",
    });
  });
});

describe("raw context inputs", () => {
  it("refuses each one alone, in any letter case and with either separator", async () => {
    const { service, githubCalls, consoleCalls } = openService({ optIns: OPT_INS });
    for (const key of [
      "context_repos",
      "context-repos",
      "Context_Repo_Ids",
      "context_repo-ids",
      "prefetch_urls",
      "PREFETCH-URLS",
    ]) {
      const inputs = { [key]: TEST_CONTEXT_REPOSITORY };
      const withInputs = { ...ISSUE, workflow: TEST_WORKFLOW, inputs };
      const withoutWorkflow = { ...ISSUE, inputs };
      const asIssueKey = { ...ISSUE, workflow: TEST_WORKFLOW, issueNumberInputKey: key };
      await assert.rejects(
        () => service.dispatchWorkflow({ ...DISPATCH, inputs }),
        rejectsWith("USAGE"),
      );
      await assert.rejects(() => service.delegateIssue(withInputs), rejectsWith("USAGE"));
      await assert.rejects(() => service.delegateIssue(withoutWorkflow), rejectsWith("USAGE"));
      await assert.rejects(() => service.delegateIssue(asIssueKey), rejectsWith("USAGE"));
    }
    assert.deepEqual(githubCalls, []);
    assert.deepEqual(consoleCalls, []);
  });
});

describe("workflow options without a workflow", () => {
  it("refuses each one, even with a trigger label", async () => {
    const { service, githubCalls } = openService({ optIns: OPT_INS });
    for (const option of [
      { contextRepos: [TEST_CONTEXT_REPOSITORY] },
      { prefetchUrls: ["https://example.com/"] },
      { inputs: { hold: "true" } },
      { ref: TEST_REF },
      { issueNumberInputKey: "issue" },
    ]) {
      for (const triggerLabels of [[], ["run-agent"]]) {
        await assert.rejects(
          () => service.delegateIssue({ ...ISSUE, ...option, triggerLabels }),
          rejectsWith("USAGE"),
        );
      }
    }
    assert.deepEqual(githubCalls, []);
    await service.delegateIssue({ ...ISSUE, contextRepos: [], prefetchUrls: [], inputs: {} });
    assert.deepEqual(githubCalls, [`gh.createIssue:${TEST_REPOSITORY}:Task`]);
  });
});
