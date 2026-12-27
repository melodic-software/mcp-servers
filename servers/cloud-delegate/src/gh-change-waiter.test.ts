import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CloudDelegateError } from "./errors.ts";
import { createGhGitHubPort } from "./github-port.ts";
import type { ClockPort, ExecPort } from "./port-types.ts";

type ExecResult = Awaited<ReturnType<ExecPort["execFile"]>>;

const RUN_PATH = "/repos/acme/demo-app/actions/runs/7";
const EVENT = { type: "com.github.pull_request.check_suite.status.changed.v1" };

function http(status: number, headers: Record<string, string> = {}, body = ""): ExecResult {
  const lines = [`HTTP/2.0 ${status} X`, ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
  return {
    stdout: `${lines.join("\r\n")}\r\n\r\n${body}`,
    stderr: status === 200 ? "" : `gh: HTTP ${status}`,
    exitCode: status === 200 ? 0 : 1,
  };
}

function run(status: string, options: { etag?: string; pr?: number } = {}): ExecResult {
  return http(
    200,
    { Etag: options.etag ?? 'W/"a"' },
    JSON.stringify({
      id: 7,
      name: "CI",
      status,
      conclusion: status === "completed" ? "success" : null,
      html_url: "https://github.com/acme/demo-app/actions/runs/7",
      pull_requests: options.pr ? [{ number: options.pr }] : [],
    }),
  );
}

function summary(status: string) {
  return {
    id: 7,
    name: "CI",
    status,
    conclusion: status === "completed" ? "success" : null,
    htmlUrl: "https://github.com/acme/demo-app/actions/runs/7",
  };
}

const UNCHANGED = http(304);
const NO_RESPONSE: ExecResult = { stdout: "", stderr: "dial tcp: timeout", exitCode: 1 };
const HEARD: ExecResult = { stdout: `${JSON.stringify(EVENT)}\n`, stderr: "", exitCode: 0 };
const LISTEN_EXPIRED: ExecResult = { stdout: "", stderr: "", exitCode: 8 };
const LISTEN_UNSUPPORTED: ExecResult = { stdout: "", stderr: "unknown command", exitCode: 1 };

function harness(script: {
  readonly reads: readonly ExecResult[];
  readonly listens?: readonly ExecResult[];
  readonly intervalSeconds?: number;
  readonly listenSeconds?: number;
}) {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  const readTimeouts: number[] = [];
  const reads = [...script.reads];
  const listens = [...(script.listens ?? [])];
  let nowMs = 0;
  const exec: ExecPort = {
    async execFile(_cmd, args, options) {
      if (options.signal?.aborted) return { stdout: "", stderr: "", exitCode: 130, aborted: true };
      calls.push([...args]);
      if (args[0] === "event") {
        const next = listens.shift();
        assert.ok(next, "unexpected event listen");
        const seconds = Number.parseInt(args[args.indexOf("--timeout") + 1] ?? "", 10);
        nowMs += (next === LISTEN_EXPIRED ? seconds : (script.listenSeconds ?? 1)) * 1000;
        return next;
      }
      assert.deepEqual(args.slice(0, 3), ["api", "--include", RUN_PATH]);
      readTimeouts.push(options.timeoutMs);
      const next = reads.length > 1 ? reads.shift() : reads[0];
      assert.ok(next, "unexpected run read");
      return next;
    },
  };
  const clock: ClockPort = {
    now: () => nowMs,
    async sleep(ms) {
      sleeps.push(ms);
      nowMs += ms;
    },
  };
  const port = createGhGitHubPort({
    exec,
    clock,
    ...(script.intervalSeconds === undefined
      ? {}
      : { runCheckIntervalSeconds: script.intervalSeconds }),
  });
  return {
    sleeps,
    readTimeouts,
    reads: () => calls.filter((c) => c[0] === "api"),
    listens: () => calls.filter((c) => c[0] === "event"),
    wait: (timeoutSeconds = 600, signal?: AbortSignal) =>
      port.watchRun({ repository: "acme/demo-app", runId: 7, timeoutSeconds, signal }),
  };
}

function upstreamFailure(pattern: RegExp) {
  return (err: unknown) =>
    err instanceof CloudDelegateError &&
    err.code === "UPSTREAM_FAILED" &&
    pattern.test(err.message);
}

describe("waiting for a workflow run", () => {
  it("returns at once when the run is already complete", async () => {
    const h = harness({ reads: [run("completed", { pr: 42 })] });
    assert.deepEqual(await h.wait(), {
      timedOut: false,
      event: null,
      observedBy: "first-read",
      run: summary("completed"),
    });
    assert.equal(h.reads().length, 1);
    assert.deepEqual(h.sleeps, []);
  });

  it("checks a run without a PR conditionally at the configured interval", async () => {
    const h = harness({
      reads: [
        run("in_progress", { etag: 'W/"a"' }),
        UNCHANGED,
        run("in_progress", { etag: 'W/"b"' }),
        UNCHANGED,
        run("completed"),
      ],
      intervalSeconds: 15,
    });
    const waited = await h.wait();
    assert.equal(waited.observedBy, "status-check");
    assert.equal(waited.fallbackReason, undefined);
    assert.deepEqual(waited.run, summary("completed"));
    assert.deepEqual(h.sleeps, [15_000, 15_000, 15_000, 15_000]);
    assert.deepEqual(
      h.reads().map((args) => args[4]),
      [
        undefined,
        'If-None-Match: W/"a"',
        'If-None-Match: W/"a"',
        'If-None-Match: W/"b"',
        'If-None-Match: W/"b"',
      ],
    );
  });

  it("times out at the deadline without overshooting it", async () => {
    const h = harness({ reads: [run("in_progress"), UNCHANGED], intervalSeconds: 30 });
    const waited = await h.wait(40);
    assert.equal(waited.timedOut, true);
    assert.deepEqual(waited.run, summary("in_progress"));
    assert.deepEqual(h.sleeps, [30_000, 10_000]);
    assert.deepEqual(h.readTimeouts, [30_000, 10_000, 5_000]);
  });

  it("listens for PR events and re-reads the run after each one", async () => {
    const h = harness({
      reads: [run("in_progress", { pr: 42 }), UNCHANGED, run("completed", { pr: 42 })],
      listens: [HEARD, HEARD],
    });
    const waited = await h.wait();
    assert.equal(waited.observedBy, "live-event");
    assert.deepEqual(waited.event, EVENT);
    assert.equal(h.listens().length, 2);
    assert.ok(h.listens().every((c) => c.includes("https://github.com/acme/demo-app/pull/42")));
    assert.deepEqual(h.sleeps, []);
  });

  it("finds a completion whose event was missed", async () => {
    const h = harness({
      reads: [run("in_progress", { pr: 42 }), run("completed", { pr: 42 })],
      listens: [LISTEN_EXPIRED],
    });
    assert.equal((await h.wait(3600)).timedOut, false);
    assert.ok(h.listens()[0]?.includes("90s"));
  });

  it("falls back to status checks when events are unavailable", async () => {
    const h = harness({
      reads: [run("in_progress", { pr: 42 }), UNCHANGED, run("completed", { pr: 42 })],
      listens: [LISTEN_UNSUPPORTED],
      intervalSeconds: 15,
    });
    const waited = await h.wait();
    assert.equal(waited.observedBy, "status-check");
    assert.match(waited.fallbackReason ?? "", /unknown command/);
    assert.equal(h.listens().length, 1);
    assert.deepEqual(h.sleeps, [15_000, 15_000]);
  });

  it("retries a failed read at the check interval instead of listening again", async () => {
    const h = harness({
      reads: [run("in_progress", { pr: 42 }), http(502), run("completed", { pr: 42 })],
      listens: [HEARD],
      intervalSeconds: 15,
    });
    assert.equal((await h.wait()).timedOut, false);
    assert.equal(h.listens().length, 1);
    assert.deepEqual(h.sleeps, [15_000]);
  });

  it("keeps the deadline when the listener fails late", async () => {
    const h = harness({
      reads: [run("in_progress", { pr: 42 }), UNCHANGED],
      listens: [LISTEN_UNSUPPORTED],
      listenSeconds: 35,
      intervalSeconds: 30,
    });
    assert.equal((await h.wait(40)).timedOut, true);
    assert.deepEqual(h.sleeps, [5_000]);
  });

  it("retries a response cut off partway through its body", async () => {
    const truncated: ExecResult = {
      stdout: 'HTTP/2.0 200 OK\r\n\r\n{"status":"in_pro',
      stderr: "unexpected EOF",
      exitCode: 1,
    };
    const h = harness({ reads: [run("in_progress"), truncated, run("completed")] });
    assert.equal((await h.wait()).timedOut, false);
    assert.equal(h.reads().length, 3);
  });

  it("stays quiet until the time a rate limit names", async () => {
    for (const limit of [
      http(429, { "Retry-After": "120" }),
      http(403, { "X-Ratelimit-Remaining": "0", "X-Ratelimit-Reset": "120" }),
    ]) {
      const h = harness({ reads: [limit, run("completed", { pr: 42 })], intervalSeconds: 15 });
      assert.equal((await h.wait()).timedOut, false);
      assert.deepEqual(h.sleeps, [120_000]);
    }
  });

  it("backs off with growing waits when a limit names no time", async () => {
    const limited = http(403, {}, "You have exceeded a secondary rate limit");
    const h = harness({ reads: [limited, limited, run("completed")] });
    assert.equal((await h.wait()).timedOut, false);
    assert.deepEqual(h.sleeps, [60_000, 120_000]);
  });

  it("fails at once when a rate limit outlasts the wait", async () => {
    const h = harness({ reads: [http(429, { "Retry-After": "900" })] });
    await assert.rejects(() => h.wait(600), upstreamFailure(/rate limit.*1970-01-01T00:15:00/));
    assert.equal(h.reads().length, 1);
  });

  it("rides out brief failures but not lasting ones", async () => {
    const brief = harness({
      reads: [run("in_progress"), NO_RESPONSE, http(502), UNCHANGED, NO_RESPONSE, run("completed")],
    });
    assert.equal((await brief.wait()).timedOut, false);

    const lasting = harness({ reads: [NO_RESPONSE] });
    await assert.rejects(() => lasting.wait(), upstreamFailure(/3 times in a row: dial tcp/));
    assert.equal(lasting.reads().length, 3);
  });

  it("does not retry a missing or forbidden run", async () => {
    for (const status of [404, 403, 401]) {
      const h = harness({ reads: [http(status, { "X-Ratelimit-Remaining": "4000" })] });
      await assert.rejects(() => h.wait(), upstreamFailure(new RegExp(`HTTP ${status}`)));
      assert.equal(h.reads().length, 1);
    }
  });

  it("stops when the caller cancels, during a read or a real sleep", async () => {
    const isAborted = (err: unknown) => err instanceof CloudDelegateError && err.code === "ABORTED";
    await assert.rejects(
      () => harness({ reads: [run("in_progress")] }).wait(600, AbortSignal.abort()),
      isAborted,
    );

    const controller = new AbortController();
    const port = createGhGitHubPort({
      exec: {
        async execFile() {
          setImmediate(() => controller.abort());
          return run("in_progress");
        },
      },
    });
    await assert.rejects(
      () =>
        port.watchRun({
          repository: "acme/demo-app",
          runId: 7,
          timeoutSeconds: 600,
          signal: controller.signal,
        }),
      isAborted,
    );
  });
});
