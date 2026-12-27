import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import { CloudDelegateError, createCloudDelegateService } from "./core.ts";
import type { BoundedRunKind } from "./dispatch-context.ts";
import type { GitHubPort, ListedRun } from "./port-types.ts";
import { TEST_CONFIG, TEST_REPOSITORY, TEST_RUN_ID, TEST_WORKFLOW } from "./test-support/config.ts";
import { createFactsExec, PUBLIC_FACTS } from "./test-support/facts-command.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";
import { connectCloudDelegate } from "./test-support/mcp-client.ts";

const OTHER_REPOSITORY = "acme/other-app";
const TWO_MINUTES_MS = 120_000;
const STARTED = "STARTED";

type Dispatch = GitHubPort["dispatchWorkflow"];

function openService(options: {
  readonly maxActive: number;
  readonly changeLimit?: number;
  readonly dispatch?: Dispatch;
  readonly log?: (line: string) => void;
}) {
  const settings = { workflow: TEST_WORKFLOW, maxActivePerRepository: options.maxActive };
  const config: ResolvedCloudDelegateConfig = {
    ...TEST_CONFIG,
    repositories: [TEST_REPOSITORY, OTHER_REPOSITORY],
    factsCommand: ["facts"],
    readonlyRun: settings,
    draftPrRun: settings,
  };
  const github = { runs: [] as readonly ListedRun[], nowMs: 0, dispatched: 0 };
  const dispatchNext: Dispatch = async () => {
    github.dispatched += 1;
    return { workflowRunId: TEST_RUN_ID + github.dispatched - 1, via: "github" };
  };
  const facts = { ...PUBLIC_FACTS, changeLimit: options.changeLimit ?? null };
  const service = createCloudDelegateService({
    config,
    github: {
      ...createFakeGitHub().port,
      listRecentRuns: async () => github.runs,
      dispatchWorkflow: options.dispatch ?? dispatchNext,
    },
    exec: {
      execFile: (file, args, execOptions) =>
        createFactsExec({
          stdout: JSON.stringify({ ...facts, repository: args.at(-1) }),
        }).exec.execFile(file, args, execOptions),
    },
    clock: { now: () => github.nowMs },
    log: options.log,
  });
  const start = async (kind: BoundedRunKind = "readonlyRun", repository = TEST_REPOSITORY) => {
    try {
      await service.startBoundedRun(kind, { repository, task: "Look around" });
      return STARTED;
    } catch (error) {
      assert.ok(error instanceof CloudDelegateError);
      return error.reasons?.map((reason) => reason.code).join() ?? error.message;
    }
  };
  return { service, start, github };
}

describe("starts at the same moment", () => {
  for (const kind of ["readonlyRun", "draftPrRun"] as const) {
    it(`starts exactly one of six ${kind} calls at a limit of 1`, async () => {
      const { start, github } = openService({ maxActive: 1 });
      const names = [TEST_REPOSITORY, TEST_REPOSITORY.toUpperCase()];
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, index) => start(kind, names[index % names.length])),
      );
      assert.deepEqual(results, [STARTED, ...Array(5).fill("RUN_LIMIT_REACHED")]);
      assert.equal(github.dispatched, 1);
    });
  }

  it("applies the limit across calls to one MCP server", async () => {
    const { client, close } = await connectCloudDelegate({
      config: {
        ...TEST_CONFIG,
        readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
        factsCommand: ["facts"],
      },
      github: createFakeGitHub().port,
      exec: createFactsExec().exec,
    });
    const call = () =>
      client.callTool({
        name: "start_readonly_cloud_run",
        arguments: { repository: TEST_REPOSITORY, task: "Look around" },
      });
    try {
      const results = await Promise.all([call(), call()]);
      assert.deepEqual(
        results.map((result) => Boolean(result.isError)),
        [false, true],
      );
    } finally {
      await close();
    }
  });

  it("does not make one repository wait for another", async () => {
    const blocked = Promise.withResolvers<void>();
    const { start } = openService({
      maxActive: 1,
      dispatch: async ({ repository }) => {
        if (repository === TEST_REPOSITORY) await blocked.promise;
        return { workflowRunId: TEST_RUN_ID, via: "github" };
      },
    });
    const waiting = start("readonlyRun", TEST_REPOSITORY);
    assert.equal(await start("readonlyRun", OTHER_REPOSITORY), STARTED);
    blocked.resolve();
    assert.equal(await waiting, STARTED);
  });

  it("gives the place of a refused dispatch to the next start", async () => {
    let attempts = 0;
    const { start } = openService({
      maxActive: 1,
      dispatch: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new CloudDelegateError("UPSTREAM_FAILED", "HTTP 422", undefined, {
            noEffect: true,
          });
        }
        return { workflowRunId: TEST_RUN_ID, via: "github" };
      },
    });
    assert.deepEqual(await Promise.all([start(), start(), start()]), [
      "HTTP 422",
      STARTED,
      "RUN_LIMIT_REACHED",
    ]);
  });
});

describe("a started run that GitHub does not list yet", () => {
  it("counts until the list shows it, and then only once", async () => {
    const { service, start, github } = openService({ maxActive: 2 });
    assert.equal(await start(), STARTED);
    github.runs = [{ id: 1, status: "queued" }];
    assert.equal(await start(), "RUN_LIMIT_REACHED");
    const { readonlyRun } = await service.describeTarget({ repository: TEST_REPOSITORY });
    assert.equal(readonlyRun.allowed, false);

    github.runs = [{ id: TEST_RUN_ID, status: "queued" }];
    assert.equal(await start(), STARTED);
    github.runs = [TEST_RUN_ID, TEST_RUN_ID + 1].map((id) => ({ id, status: "completed" }));
    assert.equal(await start(), STARTED);
  });

  for (const workflowRunId of [TEST_RUN_ID, undefined]) {
    it(`stops counting after two minutes when its ID is ${workflowRunId}`, async () => {
      const { start, github } = openService({
        maxActive: 1,
        dispatch: async () => ({ workflowRunId, via: "github" }),
      });
      github.runs = [{ id: undefined, status: "completed" }];
      assert.equal(await start(), STARTED);
      github.nowMs = TWO_MINUTES_MS - 1;
      assert.equal(await start(), "RUN_LIMIT_REACHED");
      assert.equal(await start("readonlyRun", OTHER_REPOSITORY), STARTED);
      github.nowMs = TWO_MINUTES_MS;
      assert.equal(await start(), STARTED);
    });
  }
});

describe("a dispatch without a clear answer", () => {
  for (const { name, error } of [
    { name: "an ambiguous failure", error: new CloudDelegateError("UPSTREAM_FAILED", "lost") },
    { name: "an error of another type", error: new TypeError("lost") },
  ]) {
    it(`counts ${name} for two minutes and says that the run may have started`, async () => {
      const logs: string[] = [];
      const { start, github } = openService({
        maxActive: 1,
        dispatch: () => Promise.reject(error),
        log: (line) => logs.push(line),
      });
      const [first, second] = await Promise.all([start(), start()]);
      assert.match(first ?? "", /may have started/);
      assert.equal(second, "RUN_LIMIT_REACHED");
      assert.equal(first?.includes(error.message), false);
      assert.equal(logs.length, 1);
      assert.ok(logs[0]?.includes(error.message));
      github.nowMs = TWO_MINUTES_MS;
      assert.match(await start(), /may have started/);
    });
  }

  it("takes a place under the pull request limit for a draft start", async () => {
    const { start } = openService({
      maxActive: 9,
      changeLimit: 1,
      dispatch: () => Promise.reject(new Error("lost")),
    });
    assert.match(await start("draftPrRun"), /may have started/);
    assert.equal(await start("draftPrRun"), "CHANGE_LIMIT_REACHED");
  });
});

describe("draft pull request runs under the pull request limit", () => {
  it("counts each unfinished draft start, but no read-only start", async () => {
    const { start, github } = openService({ maxActive: 9, changeLimit: 1 });
    assert.equal(await start("readonlyRun"), STARTED);
    assert.equal(await start("draftPrRun"), STARTED);
    assert.equal(await start("draftPrRun"), "CHANGE_LIMIT_REACHED");

    const draftRunId = TEST_RUN_ID + 1;
    github.nowMs = TWO_MINUTES_MS;
    github.runs = [{ id: draftRunId, status: "in_progress" }];
    assert.equal(await start("draftPrRun"), "CHANGE_LIMIT_REACHED");
    github.runs = [{ id: draftRunId, status: "completed" }];
    assert.equal(await start("draftPrRun"), STARTED);
  });
});
