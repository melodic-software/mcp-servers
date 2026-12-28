import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runCli } from "./cli.ts";
import { parseCloudDelegateConfig, type ResolvedCloudDelegateConfig } from "./config.ts";
import { createHttpConsolePort } from "./console-port.ts";
import { CloudDelegateError, createCloudDelegator } from "./core.ts";
import { isConsoleUnreachableError, toUnsentError } from "./errors.ts";
import { createGhGitHubPort } from "./github-port.ts";
import { createPlacementGate } from "./placement-gate.ts";
import { findDraftPrRunRefusals, findReadonlyRunRefusals } from "./placement-policy.ts";
import type { ConsolePort, FetchPort, ListedRun } from "./port-types.ts";
import {
  TEST_CONFIG,
  TEST_REF,
  TEST_REPOSITORY,
  TEST_RUN_ID,
  TEST_WORKFLOW,
} from "./test-support/config.ts";
import { createFactsExec, PUBLIC_FACTS } from "./test-support/facts-command.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";
import { connectCloudDelegate, parseToolJson } from "./test-support/mcp-client.ts";

const OTHER_REPOSITORY = "acme/other-app";

describe("Problem 3: direct-github write routing and pre-dispatch fallback", () => {
  it("parses consoleWriteRouting and consoleProbeTimeoutMs with safe defaults and bounds", () => {
    const defaults = parseCloudDelegateConfig(JSON.stringify({ repositories: [TEST_REPOSITORY] }));
    assert.equal(defaults.consoleWriteRouting, "direct-github");
    assert.equal(defaults.consoleProbeTimeoutMs, 1_500);

    const custom = parseCloudDelegateConfig(
      JSON.stringify({
        repositories: [TEST_REPOSITORY],
        consoleWriteRouting: "console-first",
        consoleProbeTimeoutMs: 250,
      }),
    );
    assert.equal(custom.consoleWriteRouting, "console-first");
    assert.equal(custom.consoleProbeTimeoutMs, 250);

    const upper = parseCloudDelegateConfig(
      JSON.stringify({
        repositories: [TEST_REPOSITORY],
        consoleProbeTimeoutMs: 10_000,
      }),
    );
    assert.equal(upper.consoleProbeTimeoutMs, 10_000);

    for (const invalid of [
      { consoleWriteRouting: "always-console" },
      { consoleProbeTimeoutMs: 249 },
      { consoleProbeTimeoutMs: 10_001 },
    ]) {
      assert.throws(
        () =>
          parseCloudDelegateConfig(JSON.stringify({ repositories: [TEST_REPOSITORY], ...invalid })),
        (err: unknown) => err instanceof CloudDelegateError && err.code === "CONFIG_INVALID",
      );
    }
  });

  it("routes dispatch, bounded starts, cancel, and delete directly to GitHub by default even when console is configured", async () => {
    const { port, calls } = createFakeGitHub();
    const consoleCalls: string[] = [];
    const failingConsole: ConsolePort = {
      async dispatchWorkflow() {
        consoleCalls.push("dispatch");
        throw new Error("should not call console dispatch");
      },
      async cancelRun() {
        consoleCalls.push("cancel");
        throw new Error("should not call console cancel");
      },
      async deleteRun() {
        consoleCalls.push("delete");
        throw new Error("should not call console delete");
      },
      async listRunArtifacts() {
        consoleCalls.push("listRunArtifacts");
        return [{ kind: "run", id: "55", name: "report" }];
      },
      async fetchRunArtifactText() {
        consoleCalls.push("fetchRunArtifactText");
        return "console artifact";
      },
    };
    const config: ResolvedCloudDelegateConfig = {
      ...TEST_CONFIG,
      factsCommand: ["facts"],
      readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
    };
    const service = createCloudDelegator({
      config,
      allowDispatch: true,
      allowDelete: true,
      github: port,
      console: failingConsole,
      exec: createFactsExec().exec,
    });

    const dispatched = await service.dispatchWorkflow({
      repository: TEST_REPOSITORY,
      workflow: TEST_WORKFLOW,
    });
    assert.equal(dispatched.via, "github");
    assert.equal(dispatched.transport, "github");

    const started = await service.startBoundedRun("readonlyRun", {
      repository: TEST_REPOSITORY,
      task: "Inspect code",
    });
    assert.equal(started.runId, TEST_RUN_ID);

    const cancelled = await service.cancelRun({ repository: TEST_REPOSITORY, runId: TEST_RUN_ID });
    assert.equal(cancelled.via, "github");
    assert.equal(cancelled.transport, "github");

    const deleted = await service.deleteRun({ repository: TEST_REPOSITORY, runId: TEST_RUN_ID });
    assert.equal(deleted.via, "github");
    assert.equal(deleted.transport, "github");

    assert.deepEqual(consoleCalls, []);
    assert.ok(calls.includes(`gh.cancel:${TEST_RUN_ID}`));
    assert.ok(calls.includes(`gh.delete:${TEST_RUN_ID}`));

    const artifacts = await service.listArtifacts({
      repository: TEST_REPOSITORY,
      kind: "run",
      id: TEST_RUN_ID,
    });
    assert.equal(artifacts[0]?.id, "55");
    assert.deepEqual(consoleCalls, ["listRunArtifacts"]);
  });

  it("treats pre-dispatch noEffect network resets and AggregateError ECONNREFUSED as reachable fallback triggers", () => {
    const socketClosed = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
    });
    const resetErr = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const timeoutErr = new DOMException("aborted", "TimeoutError");
    const aggRefused = Object.assign(new TypeError("fetch failed"), {
      cause: new AggregateError(
        [
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:43110"), {
            code: "ECONNREFUSED",
          }),
        ],
        "AggregateError",
      ),
    });

    assert.equal(isConsoleUnreachableError(toUnsentError(socketClosed), { mutating: true }), true);
    assert.equal(isConsoleUnreachableError(toUnsentError(resetErr), { mutating: true }), true);
    assert.equal(isConsoleUnreachableError(toUnsentError(timeoutErr), { mutating: true }), true);
    assert.equal(isConsoleUnreachableError(aggRefused, { mutating: true }), true);
    assert.equal(isConsoleUnreachableError(toUnsentError(aggRefused), { mutating: true }), true);

    const liveHttpError = new CloudDelegateError(
      "UPSTREAM_FAILED",
      "Console /api/session failed with HTTP 500.",
    );
    assert.equal(
      isConsoleUnreachableError(toUnsentError(liveHttpError), { mutating: true }),
      false,
    );
  });

  it("wraps cancelRun and deleteRun CSRF failures with toUnsentError and applies probeTimeoutMs to /api/session", async () => {
    const resetErr = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    });
    const resetPort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      fetchImpl: async () => {
        throw resetErr;
      },
    });

    for (const op of [
      () => resetPort.cancelRun({ repository: TEST_REPOSITORY, runId: 1 }),
      () => resetPort.deleteRun({ repository: TEST_REPOSITORY, runId: 1 }),
    ]) {
      await assert.rejects(
        op,
        (err: unknown) =>
          err instanceof CloudDelegateError &&
          Boolean(err.noEffect) &&
          isConsoleUnreachableError(err, { mutating: true }),
      );
    }

    const hungFetch: FetchPort = (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    const fastProbePort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      fetchImpl: hungFetch,
      defaultTimeoutMs: 30_000,
      probeTimeoutMs: 250,
    });
    const startedAt = Date.now();
    await assert.rejects(
      () =>
        fastProbePort.dispatchWorkflow({
          repository: TEST_REPOSITORY,
          workflow: TEST_WORKFLOW,
          ref: TEST_REF,
          inputs: {},
        }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        Boolean(err.noEffect) &&
        (err.hint ?? "").includes("consoleProbeTimeoutMs") &&
        isConsoleUnreachableError(err, { mutating: true }),
    );
    assert.ok(Date.now() - startedAt < 2_000, "probeTimeoutMs must abort /api/session quickly");
  });
});

describe("Problem 5: wait refusal wording, activeRunIds, per-mode counting, and maxActiveTotal", () => {
  it("instructs waiting without suggesting local fallback and attaches activeRunIds", () => {
    const [refusal] = findReadonlyRunRefusals({
      usesContextRepositories: false,
      apiReserve: 0,
      apiBudget: undefined,
      facts: { known: true, value: PUBLIC_FACTS },
      visibility: "public",
      activeRuns: { known: true, value: 2 },
      activeRunIds: [101, 102],
      maxActiveRuns: 2,
      publicStartsEnabled: true,
    });
    assert.equal(refusal?.code, "RUN_LIMIT_REACHED");
    assert.equal(/work locally/i.test(refusal?.message ?? ""), false);
    assert.match(refusal?.message ?? "", /wait/i);
    assert.deepEqual(refusal?.activeRunIds, [101, 102]);
  });

  it("reads display_title (or name) in listRecentRuns for per-mode counting", async () => {
    const port = createGhGitHubPort({
      exec: {
        async execFile() {
          return {
            stdout: JSON.stringify({
              workflow_runs: [
                {
                  id: 10,
                  status: "in_progress",
                  display_title: "Ad-hoc [mode=readonly]",
                  name: "On Ad Hoc Agent",
                },
                { id: 11, status: "queued", name: "Ad-hoc [mode=draft-pr]" },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      },
    });
    const runs = await port.listRecentRuns({
      repository: TEST_REPOSITORY,
      workflow: TEST_WORKFLOW,
    });
    assert.deepEqual(runs, [
      { id: 10, status: "in_progress", title: "Ad-hoc [mode=readonly]" },
      { id: 11, status: "queued", title: "Ad-hoc [mode=draft-pr]" },
    ]);
  });

  it("counts active runs per mode while conservatively counting untagged runs, and exposes activeRunIds", async () => {
    const listed: readonly ListedRun[] = [
      { id: 201, status: "in_progress", title: "Ad-hoc [mode=readonly]" },
      { id: 202, status: "queued", title: "Ad-hoc [mode=verify]" },
    ];
    const github = createFakeGitHub();
    const config: ResolvedCloudDelegateConfig = {
      ...TEST_CONFIG,
      factsCommand: ["facts"],
      readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 2 },
      draftPrRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
    };
    const gate = createPlacementGate({
      config,
      allowDispatch: true,
      allowDelete: true,
      github: { ...github.port, listRecentRuns: async () => listed },
      exec: createFactsExec().exec,
    });

    const desc = await gate.describe(TEST_REPOSITORY);
    assert.equal(desc.readonlyRun.allowed, false);
    assert.equal(desc.readonlyRun.reasons[0]?.code, "RUN_LIMIT_REACHED");
    assert.deepEqual(desc.readonlyRun.reasons[0]?.activeRunIds, [201, 202]);
    assert.equal(desc.draftPrRun.allowed, true);

    const untaggedGate = createPlacementGate({
      config: {
        ...config,
        readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
      },
      allowDispatch: true,
      allowDelete: true,
      github: {
        ...github.port,
        listRecentRuns: async () => [{ id: 301, status: "in_progress", title: "On Ad Hoc Agent" }],
      },
      exec: createFactsExec().exec,
    });
    const untaggedDesc = await untaggedGate.describe(TEST_REPOSITORY);
    assert.equal(untaggedDesc.readonlyRun.allowed, false);
    assert.deepEqual(untaggedDesc.readonlyRun.reasons[0]?.activeRunIds, [301]);
    assert.equal(untaggedDesc.draftPrRun.allowed, false);
    assert.deepEqual(untaggedDesc.draftPrRun.reasons[0]?.activeRunIds, [301]);

    const unknownTagGate = createPlacementGate({
      config: {
        ...config,
        readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
      },
      allowDispatch: true,
      allowDelete: true,
      github: {
        ...github.port,
        listRecentRuns: async () => [
          { id: 302, status: "in_progress", title: "Run [mode=custom]" },
        ],
      },
      exec: createFactsExec().exec,
    });
    const unknownTagDesc = await unknownTagGate.describe(TEST_REPOSITORY);
    assert.equal(unknownTagDesc.readonlyRun.allowed, false);
    assert.equal(unknownTagDesc.draftPrRun.allowed, false);

    unknownTagGate.recordBoundedRun(
      "readonlyRun",
      { repository: TEST_REPOSITORY, workflow: TEST_WORKFLOW },
      303,
    );
    const spoofedTitleGate = createPlacementGate({
      config: {
        ...config,
        readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
      },
      allowDispatch: true,
      allowDelete: true,
      github: {
        ...github.port,
        listRecentRuns: async () => [
          { id: 303, status: "in_progress", title: "Task echoed [mode=draft-pr]" },
        ],
      },
      exec: createFactsExec().exec,
    });
    spoofedTitleGate.recordBoundedRun(
      "readonlyRun",
      { repository: TEST_REPOSITORY, workflow: TEST_WORKFLOW },
      303,
    );
    const spoofedDesc = await spoofedTitleGate.describe(TEST_REPOSITORY);
    assert.equal(spoofedDesc.readonlyRun.allowed, false);
    assert.equal(spoofedDesc.draftPrRun.allowed, true);
  });

  it("parses and enforces optional maxActiveTotal across allowlisted repositories", async () => {
    const parsed = parseCloudDelegateConfig(
      JSON.stringify({ repositories: [TEST_REPOSITORY], maxActiveTotal: 6 }),
    );
    assert.equal(parsed.maxActiveTotal, 6);
    for (const invalid of [0, 101]) {
      assert.throws(
        () =>
          parseCloudDelegateConfig(
            JSON.stringify({ repositories: [TEST_REPOSITORY], maxActiveTotal: invalid }),
          ),
        (err: unknown) => err instanceof CloudDelegateError && err.code === "CONFIG_INVALID",
      );
    }

    const runsByRepo: Record<string, readonly ListedRun[] | undefined> = {
      [TEST_REPOSITORY]: [{ id: 401, status: "in_progress", title: "Run [mode=readonly]" }],
      [OTHER_REPOSITORY]: [{ id: 402, status: "queued", title: "Run [mode=draft-pr]" }],
      "acme/no-workflow": undefined,
    };
    const config: ResolvedCloudDelegateConfig = {
      ...TEST_CONFIG,
      repositories: [TEST_REPOSITORY, OTHER_REPOSITORY, "acme/no-workflow"],
      factsCommand: ["facts"],
      maxActiveTotal: 2,
      readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 5 },
      draftPrRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 3 },
    };
    const gate = createPlacementGate({
      config,
      allowDispatch: true,
      allowDelete: true,
      github: {
        ...createFakeGitHub().port,
        listRecentRuns: async ({ repository }) => runsByRepo[repository],
      },
      exec: createFactsExec().exec,
    });

    const desc = await gate.describe(TEST_REPOSITORY);
    assert.equal(desc.readonlyRun.allowed, false);
    assert.equal(desc.readonlyRun.reasons[0]?.code, "RUN_LIMIT_REACHED");
    assert.equal(/work locally/i.test(desc.readonlyRun.reasons[0]?.message ?? ""), false);
    assert.deepEqual(desc.readonlyRun.reasons[0]?.activeRunIds, [401, 402]);
    assert.deepEqual(desc.readonlyRun.reasons[0]?.activeRuns, [
      { repository: TEST_REPOSITORY, runId: 401 },
      { repository: OTHER_REPOSITORY, runId: 402 },
    ]);

    const saturatedRuns: readonly ListedRun[] = Array.from({ length: 30 }, (_, index) => ({
      id: 500 + index,
      status: "in_progress",
      title: "Run [mode=readonly]",
    }));
    const truncatedGate = createPlacementGate({
      config: {
        ...config,
        maxActiveTotal: 40,
        readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 30 },
        draftPrRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 30 },
      },
      allowDispatch: true,
      allowDelete: true,
      github: {
        ...createFakeGitHub().port,
        listRecentRuns: async ({ repository }) =>
          repository === TEST_REPOSITORY ? saturatedRuns : [],
      },
      exec: createFactsExec().exec,
    });
    const truncatedDesc = await truncatedGate.describe(TEST_REPOSITORY);
    assert.equal(truncatedDesc.draftPrRun.allowed, false);
    assert.deepEqual(
      truncatedDesc.draftPrRun.reasons.map((reason) => reason.code),
      ["STATE_UNKNOWN", "STATE_UNKNOWN"],
    );

    const [draftRefusal] = findDraftPrRunRefusals({
      usesContextRepositories: false,
      apiReserve: 0,
      apiBudget: undefined,
      facts: { known: true, value: PUBLIC_FACTS },
      activeRuns: { known: true, value: 0 },
      maxActiveRuns: 3,
      orgActiveRuns: { known: true, value: 2 },
      orgActiveRunIds: [401, 402],
      orgActiveRunRefs: [
        { repository: TEST_REPOSITORY, runId: 401 },
        { repository: OTHER_REPOSITORY, runId: 402 },
      ],
      maxActiveTotal: 2,
      publicStartsEnabled: true,
      openChanges: { known: true, value: 0 },
      startedDrafts: 0,
    });
    assert.equal(draftRefusal?.code, "RUN_LIMIT_REACHED");
    assert.deepEqual(draftRefusal?.activeRunIds, [401, 402]);
    assert.deepEqual(draftRefusal?.activeRuns, [
      { repository: TEST_REPOSITORY, runId: 401 },
      { repository: OTHER_REPOSITORY, runId: 402 },
    ]);
  });
});

describe("Problem 2: readonlyRun verifyMode and runTests option", () => {
  it("validates readonlyRun.verifyMode against a closed allowlist and rejects verifyMode on draftPrRun", () => {
    for (const verifyMode of ["verify", "readonly-verify"]) {
      const valid = parseCloudDelegateConfig(
        JSON.stringify({
          repositories: [TEST_REPOSITORY],
          readonlyRun: { workflow: TEST_WORKFLOW, verifyMode },
        }),
      );
      assert.equal(valid.readonlyRun?.verifyMode, verifyMode);
    }

    for (const verifyMode of ["pr", "draft-pr", "write", "autofix", "PR", "bad\nmode"]) {
      assert.throws(
        () =>
          parseCloudDelegateConfig(
            JSON.stringify({
              repositories: [TEST_REPOSITORY],
              readonlyRun: { workflow: TEST_WORKFLOW, verifyMode },
            }),
          ),
        (err: unknown) => err instanceof CloudDelegateError && err.code === "CONFIG_INVALID",
      );
    }

    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({
            repositories: [TEST_REPOSITORY],
            draftPrRun: { workflow: TEST_WORKFLOW, verifyMode: "verify" },
          }),
        ),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "CONFIG_INVALID",
    );
  });

  it("refuses runTests with NOT_ENABLED when verifyMode is unset, and dispatches verifyMode when configured", async () => {
    const optOutConfig: ResolvedCloudDelegateConfig = {
      ...TEST_CONFIG,
      factsCommand: ["facts"],
      readonlyRun: { workflow: TEST_WORKFLOW, capability: "custom", maxActivePerRepository: 5 },
    };
    const optOutGitHub = createFakeGitHub();
    const optOutService = createCloudDelegator({
      config: optOutConfig,
      github: optOutGitHub.port,
      exec: createFactsExec().exec,
    });
    await assert.rejects(
      () =>
        optOutService.startBoundedRun("readonlyRun", {
          repository: TEST_REPOSITORY,
          task: "Run tests",
          runTests: true,
        }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "POLICY_DENIED" &&
        err.reasons?.[0]?.code === "NOT_ENABLED",
    );
    assert.deepEqual(optOutGitHub.calls, []);

    const config: ResolvedCloudDelegateConfig = {
      ...optOutConfig,
      readonlyRun: {
        workflow: TEST_WORKFLOW,
        capability: "custom",
        maxActivePerRepository: 5,
        verifyMode: "verify",
      },
    };

    const mcpGitHub = createFakeGitHub();
    const { client, close } = await connectCloudDelegate({
      config,
      github: mcpGitHub.port,
      exec: createFactsExec().exec,
    });
    try {
      const verifyRes = await client.callTool({
        name: "start_readonly_cloud_run",
        arguments: { repository: TEST_REPOSITORY, task: "Run tests", runTests: true },
      });
      assert.equal(Boolean(verifyRes.isError), false);
      assert.equal(parseToolJson<{ runId: number }>(verifyRes).runId, TEST_RUN_ID);
      assert.equal(
        mcpGitHub.calls.at(-1),
        `gh.dispatch:${TEST_REPOSITORY}:${TEST_WORKFLOW}@${TEST_REF}:{"task_instructions":"Run tests","capability":"custom","mode":"verify"}`,
      );

      const readonlyRes = await client.callTool({
        name: "start_readonly_cloud_run",
        arguments: { repository: TEST_REPOSITORY, task: "Inspect only" },
      });
      assert.equal(Boolean(readonlyRes.isError), false);
      assert.equal(
        mcpGitHub.calls.at(-1),
        `gh.dispatch:${TEST_REPOSITORY}:${TEST_WORKFLOW}@${TEST_REF}:{"task_instructions":"Inspect only","capability":"custom","mode":"readonly"}`,
      );
    } finally {
      await close();
    }

    const cliGitHub = createFakeGitHub();
    const customConfig: ResolvedCloudDelegateConfig = {
      ...config,
      readonlyRun: {
        workflow: TEST_WORKFLOW,
        capability: "custom",
        maxActivePerRepository: 5,
        verifyMode: "readonly-verify",
      },
    };
    const exitCode = await runCli(
      ["start-readonly", "--repo", TEST_REPOSITORY, "--task", "Run tests", "--run-tests"],
      {
        config: customConfig,
        github: cliGitHub.port,
        exec: createFactsExec().exec,
        io: { stdout: () => {}, stderr: () => {} },
      },
    );
    assert.equal(exitCode, 0);
    assert.equal(
      cliGitHub.calls.at(-1),
      `gh.dispatch:${TEST_REPOSITORY}:${TEST_WORKFLOW}@${TEST_REF}:{"task_instructions":"Run tests","capability":"custom","mode":"readonly-verify"}`,
    );
  });
});
