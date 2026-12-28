import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import { createPlacementGate } from "./placement-gate.ts";
import type { ExecPort } from "./port-types.ts";
import { TEST_CONFIG, TEST_REPOSITORY, TEST_WORKFLOW } from "./test-support/config.ts";
import { createFactsExec, PUBLIC_FACTS } from "./test-support/facts-command.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";

const TARGET = { repository: TEST_REPOSITORY, usesContextRepositories: false };
const CONFIG: ResolvedCloudDelegateConfig = {
  ...TEST_CONFIG,
  apiReserve: 500,
  factsCommand: ["facts", "--repo"],
  readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
  draftPrRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
};

function openGate(options: {
  readonly config?: ResolvedCloudDelegateConfig;
  readonly github?: ReturnType<typeof createFakeGitHub>;
  readonly exec?: ExecPort;
}) {
  const github = options.github ?? createFakeGitHub();
  const logs: string[] = [];
  const gate = createPlacementGate({
    config: options.config ?? CONFIG,
    allowDispatch: true,
    allowDelete: true,
    github: github.port,
    exec: options.exec ?? createFactsExec().exec,
    log: (line) => logs.push(line),
  });
  return { gate, calls: github.calls, logs };
}

async function refusalsOf(attempt: Promise<unknown>) {
  const error = await attempt.then(
    () => assert.fail("expected a refusal"),
    (reason: unknown) => reason,
  );
  assert.ok(error instanceof CloudDelegateError);
  assert.equal(error.code, "POLICY_DENIED");
  return error.reasons ?? [];
}

describe("reading repository facts", () => {
  it("runs the configured command with the repository as its last argument", async () => {
    const facts = createFactsExec();
    const { gate, calls } = openGate({ exec: facts.exec });
    const settings = await gate.authorizeBoundedRun("draftPrRun", TARGET);
    assert.equal(settings, CONFIG.draftPrRun);
    assert.deepEqual(facts.calls, [{ file: "facts", args: ["--repo", TEST_REPOSITORY] }]);
    assert.deepEqual(calls, ["gh.apiBudget", `gh.recentRuns:${TEST_WORKFLOW}`]);
  });

  it("accepts extra fields and another letter case", async () => {
    const stdout = JSON.stringify({
      ...PUBLIC_FACTS,
      repository: TEST_REPOSITORY.toUpperCase(),
      addedLater: 1,
    });
    const { gate } = openGate({ exec: createFactsExec({ stdout }).exec });
    assert.equal(await gate.authorizeBoundedRun("draftPrRun", TARGET), CONFIG.draftPrRun);
  });

  const failures = [
    { name: "a non-zero exit", result: { exitCode: 1, stderr: "no access" }, cause: /exit code 1/ },
    { name: "a timeout", result: { exitCode: 1, timedOut: true }, cause: /Timed out/ },
    { name: "output that is not JSON", result: { stdout: "oops" }, cause: /Malformed JSON/ },
    {
      name: "another version",
      result: { stdout: JSON.stringify({ ...PUBLIC_FACTS, schemaVersion: "v2" }) },
      cause: /schemaVersion/,
    },
    {
      name: "another repository",
      result: { stdout: JSON.stringify({ ...PUBLIC_FACTS, repository: "acme/other" }) },
      cause: /described another repository/,
    },
    {
      name: "a missing allowance",
      result: { stdout: JSON.stringify({ ...PUBLIC_FACTS, usageAllowance: undefined }) },
      cause: /usageAllowance/,
    },
    {
      name: "a missing change permission",
      result: { stdout: JSON.stringify({ ...PUBLIC_FACTS, changesAllowed: undefined }) },
      cause: /changesAllowed/,
    },
  ];
  for (const { name, result, cause } of failures) {
    it(`refuses a change after ${name}`, async () => {
      const { gate } = openGate({ exec: createFactsExec(result).exec });
      for (const attempt of [
        gate.authorizeBoundedRun("draftPrRun", TARGET),
        gate.authorizeOtherRun(TARGET),
      ]) {
        const [refusal, ...others] = await refusalsOf(attempt);
        assert.equal(refusal?.code, "STATE_UNKNOWN");
        assert.match(refusal?.message ?? "", cause);
        assert.deepEqual(others, []);
      }
    });
  }

  it("refuses a draft pull request run without a facts command, but not an other run", async () => {
    const { gate, logs } = openGate({ config: { ...CONFIG, factsCommand: undefined } });
    const [refusal] = await refusalsOf(gate.authorizeBoundedRun("draftPrRun", TARGET));
    assert.match(refusal?.message ?? "", /No facts command is configured/);
    assert.equal(await gate.authorizeOtherRun(TARGET), undefined);
    assert.deepEqual(logs, []);
  });
});

describe("failed reads", () => {
  const localDetail = "gh api failed: /srv/tools/gh local-only";
  const reject = () => Promise.reject(new Error(localDetail));
  const failures = [
    { name: "the facts command cannot start", exec: { execFile: reject } },
    {
      name: "the facts describe another repository",
      exec: createFactsExec({
        stdout: JSON.stringify({ ...PUBLIC_FACTS, repository: localDetail }),
      }).exec,
    },
    { name: "the API budget cannot be read", port: { getApiBudget: reject } },
    { name: "the active runs cannot be counted", port: { listRecentRuns: reject } },
    { name: "the pull requests cannot be counted", port: { countOpenPullRequests: reject } },
  ];
  for (const { name, exec, port } of failures) {
    it(`logs the raw cause and returns a generic one when ${name}`, async () => {
      const github = createFakeGitHub();
      const { gate, logs } = openGate({
        github: { port: { ...github.port, ...port }, calls: github.calls },
        exec:
          exec ??
          createFactsExec({ stdout: JSON.stringify({ ...PUBLIC_FACTS, changeLimit: 1 }) }).exec,
      });
      const refusals = await refusalsOf(gate.authorizeBoundedRun("draftPrRun", TARGET));
      assert.deepEqual(
        refusals.map((refusal) => refusal.code),
        ["STATE_UNKNOWN"],
      );
      assert.equal(JSON.stringify(refusals).includes(localDetail), false);
      assert.equal(logs.length, 1);
      assert.ok(logs[0]?.includes(localDetail));
    });
  }
});

describe("reading only what a decision needs", () => {
  it("skips the API budget when the reserve is 0", async () => {
    const { gate, calls } = openGate({ config: { ...CONFIG, apiReserve: 0 } });
    await gate.authorizeOtherRun(TARGET);
    assert.deepEqual(calls, []);
  });

  it("reads the visibility itself only when the facts are unknown", async () => {
    const github = createFakeGitHub({
      metadata: { [TEST_REPOSITORY]: { id: 1, visibility: "public", isPrivate: false } },
    });
    const { gate, calls } = openGate({ github, exec: createFactsExec({ exitCode: 1 }).exec });
    assert.equal(await gate.authorizeBoundedRun("readonlyRun", TARGET), CONFIG.readonlyRun);
    assert.ok(calls.includes(`gh.repoMeta:${TEST_REPOSITORY}`));

    const withFacts = openGate({});
    await withFacts.gate.authorizeBoundedRun("readonlyRun", TARGET);
    assert.deepEqual(withFacts.calls, ["gh.apiBudget", `gh.recentRuns:${TEST_WORKFLOW}`]);
  });

  it("refuses a read-only run when neither the facts nor the visibility can be read", async () => {
    const { port, calls } = createFakeGitHub();
    const getRepositoryMetadata = () => Promise.reject(new Error("no access"));
    const { gate } = openGate({
      github: { port: { ...port, getRepositoryMetadata }, calls },
      exec: createFactsExec({ exitCode: 1 }).exec,
    });
    const refusals = await refusalsOf(gate.authorizeBoundedRun("readonlyRun", TARGET));
    assert.deepEqual(
      refusals.map((refusal) => refusal.code),
      ["STATE_UNKNOWN"],
    );
  });

  it("allows runs up to the configured limit", async () => {
    const readonlyRun = { workflow: TEST_WORKFLOW, maxActivePerRepository: 2 };
    const config = { ...CONFIG, readonlyRun };
    const below = openGate({ config, github: createFakeGitHub({ activeRuns: 1 }) });
    assert.equal(await below.gate.authorizeBoundedRun("readonlyRun", TARGET), readonlyRun);
    const reached = openGate({ config, github: createFakeGitHub({ activeRuns: 2 }) });
    const [refusal] = await refusalsOf(reached.gate.authorizeBoundedRun("readonlyRun", TARGET));
    assert.equal(refusal?.code, "RUN_LIMIT_REACHED");
  });

  it("counts open pull requests only when the facts state a limit", async () => {
    const stdout = JSON.stringify({ ...PUBLIC_FACTS, changeLimit: 1 });
    const { gate, calls } = openGate({
      github: createFakeGitHub({ openPullRequests: 1 }),
      exec: createFactsExec({ stdout }).exec,
    });
    const refusals = await refusalsOf(gate.authorizeBoundedRun("draftPrRun", TARGET));
    assert.deepEqual(
      refusals.map((refusal) => refusal.code),
      ["CHANGE_LIMIT_REACHED"],
    );
    assert.ok(calls.includes("gh.openPullRequests"));
    const unlimited = openGate({});
    await unlimited.gate.authorizeBoundedRun("draftPrRun", TARGET);
    assert.ok(!unlimited.calls.includes("gh.openPullRequests"));
  });

  it("lets a plain issue through at the change limit, but not past the API reserve", async () => {
    const stdout = JSON.stringify({ ...PUBLIC_FACTS, changeLimit: 0 });
    const facts = createFactsExec({ stdout });
    const { gate } = openGate({ exec: facts.exec });
    assert.equal(await gate.authorizeIssue(TEST_REPOSITORY), undefined);
    assert.deepEqual(facts.calls, []);

    const short = openGate({ github: createFakeGitHub({ remainingApiCalls: 1 }) });
    const [refusal] = await refusalsOf(short.gate.authorizeIssue(TEST_REPOSITORY));
    assert.equal(refusal?.code, "API_RESERVE_REACHED");
  });
});

describe("describing a target", () => {
  it("reads each fact once and gives the same reasons as a real start", async () => {
    const stdout = JSON.stringify({ ...PUBLIC_FACTS, changesAllowed: false });
    const facts = createFactsExec({ stdout });
    const { gate, calls } = openGate({
      github: createFakeGitHub({ activeRuns: 1 }),
      exec: facts.exec,
    });
    const description = await gate.describe(TEST_REPOSITORY);
    assert.equal(facts.calls.length, 1);
    assert.deepEqual(calls, ["gh.apiBudget", `gh.recentRuns:${TEST_WORKFLOW}`]);
    assert.deepEqual(
      description.draftPrRun.reasons.map((reason) => reason.code),
      ["CHANGES_NOT_ALLOWED", "RUN_LIMIT_REACHED"],
    );
    assert.deepEqual(description, {
      repository: TEST_REPOSITORY,
      contextRepositoriesAllowed: true,
      readonlyRun: {
        allowed: false,
        reasons: await refusalsOf(gate.authorizeBoundedRun("readonlyRun", TARGET)),
      },
      draftPrRun: {
        allowed: false,
        reasons: await refusalsOf(gate.authorizeBoundedRun("draftPrRun", TARGET)),
      },
    });
  });

  it("reports what is allowed, what is not enabled and what is unknown", async () => {
    const allowed = await openGate({}).gate.describe(TEST_REPOSITORY);
    assert.deepEqual(allowed.readonlyRun, { allowed: true, reasons: [] });
    assert.deepEqual(allowed.draftPrRun, { allowed: true, reasons: [] });

    const { gate, calls } = openGate({ config: { ...TEST_CONFIG, apiReserve: 500 } });
    const bare = await gate.describe(TEST_REPOSITORY);
    assert.deepEqual(calls, []);
    assert.equal(bare.contextRepositoriesAllowed, null);
    assert.deepEqual(
      [bare.readonlyRun, bare.draftPrRun].map(({ allowed, reasons }) => [
        allowed,
        reasons[0]?.code,
      ]),
      [
        [false, "NOT_ENABLED"],
        [false, "NOT_ENABLED"],
      ],
    );
  });
});
