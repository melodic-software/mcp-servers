import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";

import {
  extractSafeZipEntries,
  normalizeSafeZipEntryPath,
  readRunArtifactPayloadText,
} from "./artifact-zip.ts";
import { createHttpConsolePort } from "./console-port.ts";
import { CloudDelegateError, isConsoleUnreachableError } from "./errors.ts";
import { nodeExecPort } from "./gh-cli-transport.ts";
import { createGhGitHubPort } from "./github-port.ts";
import type { ExecPort, FetchPort } from "./port-types.ts";

function buildTestZip(
  entries: readonly {
    readonly name: string;
    readonly content: string | Uint8Array;
    readonly deflate?: boolean;
  }[],
): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf =
      typeof entry.content === "string"
        ? Buffer.from(entry.content, "utf8")
        : Buffer.from(entry.content);
    const dataBuf = entry.deflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localChunks.push(local, dataBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralChunks.push(central);

    offset += local.length + dataBuf.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

describe("createGhGitHubPort", () => {
  it("dispatches workflows with return_run_details=true and parses run metadata", async () => {
    const calls: { command: string; args: readonly string[] }[] = [];
    const exec: ExecPort = {
      async execFile(command, args) {
        calls.push({ command, args });
        return {
          stdout: JSON.stringify({
            workflow_run_id: 551234,
            run_url: "https://api.github.com/repos/acme/demo-app/actions/runs/551234",
            html_url: "https://github.com/acme/demo-app/actions/runs/551234",
          }),
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const port = createGhGitHubPort({ exec });
    const res = await port.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "on-ad-hoc-agent.yml",
      ref: "main",
      inputs: { prompt: "@/srv/notes.txt" },
    });
    assert.equal(res.workflowRunId, 551234);
    assert.equal(res.via, "github");
    assert.ok(calls[0]?.args.includes("return_run_details=true"));
    const args = calls[0]?.args ?? [];
    const rawFieldFlag = "-f";
    assert.equal(args[args.indexOf("inputs[prompt]=@/srv/notes.txt") - 1], rawFieldFlag);
  });

  describe("dispatch failures", () => {
    const forgedAnswer = "Command failed: gh api -f inputs[task]=x\ngh: Not Found (HTTP 404)";
    const cases = [
      { name: "a 4xx answer", result: { stderr: "gh: Bad input (HTTP 422)\n" }, noEffect: true },
      { name: "a 4xx answer without a text", result: { stderr: "gh: HTTP 403" }, noEffect: true },
      { name: "a missing login", result: { exitCode: 4 }, noEffect: true },
      { name: "a gh that never started", result: { notStarted: true }, noEffect: true },
      { name: "a 5xx answer", result: { stderr: "gh: Bad Gateway (HTTP 502)" }, noEffect: false },
      {
        name: "a timeout whose text repeats a task that quotes a 4xx answer",
        result: { stderr: forgedAnswer, timedOut: true },
        noEffect: false,
      },
      { name: "a lost connection", result: { stderr: "unexpected EOF" }, noEffect: false },
      { name: "a malformed answer", result: { exitCode: 0, stdout: "<html>" }, noEffect: false },
    ];
    for (const { name, result, noEffect } of cases) {
      it(`reports ${name} as ${noEffect ? "certainly without effect" : "unclear"}`, async () => {
        const port = createGhGitHubPort({
          exec: { execFile: async () => ({ stdout: "", stderr: "", exitCode: 1, ...result }) },
        });
        await assert.rejects(
          () =>
            port.dispatchWorkflow({
              repository: "acme/demo-app",
              workflow: "agent.yml",
              ref: "main",
              inputs: {},
            }),
          (err: unknown) => err instanceof CloudDelegateError && Boolean(err.noEffect) === noEffect,
        );
      });
    }

    it("tells a program that never started from one that was stopped", async () => {
      const missing = await nodeExecPort.execFile("/nonexistent/gh", [], { timeoutMs: 1_000 });
      assert.equal(missing.notStarted, true);
      const wait = ["-e", "setTimeout(() => {}, 60_000)"];
      const stopped = await nodeExecPort.execFile(process.execPath, wait, { timeoutMs: 50 });
      assert.equal(stopped.timedOut, true);
      assert.equal(Boolean(stopped.notStarted), false);
    });
  });

  it("resolves repository metadata via gh api and fails closed on missing id or mismatched full_name", async () => {
    const port = createGhGitHubPort({
      exec: {
        async execFile(_cmd, args) {
          const endpoint = args.at(-1) ?? "";
          if (endpoint === "/repos/acme/lib-a") {
            return {
              stdout: JSON.stringify({
                id: 99123,
                full_name: "acme/lib-a",
                private: true,
                visibility: "private",
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          if (endpoint === "/repos/acme/renamed") {
            return {
              stdout: JSON.stringify({
                id: 99124,
                full_name: "acme/other-repo",
                private: true,
                visibility: "private",
              }),
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "{}", stderr: "", exitCode: 0 };
        },
      },
    });
    const meta = await port.getRepositoryMetadata({ repository: "acme/lib-a" });
    assert.deepEqual(meta, { id: 99123, visibility: "private", isPrivate: true });

    await assert.rejects(
      () => port.getRepositoryMetadata({ repository: "acme/renamed" }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "UPSTREAM_FAILED",
    );
    await assert.rejects(
      () => port.getRepositoryMetadata({ repository: "acme/missing-id" }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "UPSTREAM_FAILED",
    );
  });

  describe("reads for the placement policy", () => {
    const portReturning = (result: { stdout?: string; stderr?: string; exitCode?: number }) => {
      const calls: (readonly string[])[] = [];
      const port = createGhGitHubPort({
        exec: {
          async execFile(_command, args) {
            calls.push(args);
            return { stdout: "", stderr: "", exitCode: 0, ...result };
          },
        },
      });
      return { port, calls };
    };
    const workflow = { repository: "acme/demo-app", workflow: "agent.yml" };

    it("reads the remaining API calls and the reset time", async () => {
      const { port, calls } = portReturning({
        stdout: JSON.stringify({ resources: { core: { remaining: 12, reset: 1_893_456_000 } } }),
      });
      assert.deepEqual(await port.getApiBudget(), {
        remaining: 12,
        resetsAt: "2030-01-01T00:00:00.000Z",
      });
      assert.deepEqual(calls, [["api", "rate_limit"]]);
      await assert.rejects(() => portReturning({ stdout: "{}" }).port.getApiBudget());
    });

    it("lists the ID and status of recent runs", async () => {
      const { port, calls } = portReturning({
        stdout: JSON.stringify({ workflow_runs: [{ id: 7, status: "queued", name: "Agent" }, {}] }),
      });
      assert.deepEqual(await port.listRecentRuns(workflow), [
        { id: 7, status: "queued", title: "Agent" },
        { id: undefined, status: "" },
      ]);
      assert.deepEqual(calls, [
        [
          "api",
          "/repos/acme/demo-app/actions/workflows/agent.yml/runs?per_page=30&exclude_pull_requests=true",
        ],
      ]);
    });

    it("tells a missing workflow from a failed read", async () => {
      const failing = (stderr: string) => portReturning({ stderr, exitCode: 1 }).port;
      assert.equal(await failing("gh: Not Found (HTTP 404)").listRecentRuns(workflow), undefined);
      await assert.rejects(() => failing("gh: HTTP 502").listRecentRuns(workflow), /HTTP 502/);
      await assert.rejects(() => portReturning({ stdout: "{}" }).port.listRecentRuns(workflow));
    });

    it("counts open pull requests", async () => {
      const { port, calls } = portReturning({
        stdout: JSON.stringify({ data: { repository: { pullRequests: { totalCount: 3 } } } }),
      });
      assert.equal(await port.countOpenPullRequests(workflow), 3);
      assert.ok(calls[0]?.includes("owner=acme"));
      assert.ok(calls[0]?.includes("name=demo-app"));
      assert.ok(calls[0]?.some((arg) => arg.includes("pullRequests(states:OPEN)")));
      const empty = portReturning({ stdout: JSON.stringify({ data: { repository: null } }) });
      await assert.rejects(() => empty.port.countOpenPullRequests(workflow));
    });
  });

  it("links native GitHub Sub-Issues and surfaces GraphQL pageInfo truncation flags", async () => {
    const exec: ExecPort = {
      async execFile(_cmd, args) {
        const joined = args.join(" ");
        if (joined.includes("pageInfo")) {
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  issue: {
                    number: 10,
                    title: "Parent",
                    state: "OPEN",
                    url: "https://github.com/acme/demo-app/issues/10",
                    labels: { pageInfo: { hasNextPage: true }, nodes: [{ name: "a" }] },
                    subIssues: {
                      pageInfo: { hasNextPage: true },
                      nodes: [{ number: 11, title: "Child", state: "OPEN" }],
                    },
                  },
                },
              },
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({ data: { repository: { issue: { id: "I_1" } } } }),
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const port = createGhGitHubPort({ exec });
    const status = await port.getIssueStatus({ repository: "acme/demo-app", issueNumber: 10 });
    assert.equal(status.labelsTruncated, true);
    assert.equal(status.subIssuesTruncated, true);
    assert.equal(status.subIssues[0]?.number, 11);
  });

  it("paginates workflow run jobs and artifacts via gh api --paginate --slurp", async () => {
    const exec: ExecPort = {
      async execFile(_cmd, args) {
        const url = args.at(-1) ?? "";
        if (url.includes("/jobs")) {
          assert.ok(args.includes("--paginate"));
          assert.ok(args.includes("--slurp"));
          return {
            stdout: JSON.stringify([
              { jobs: [{ name: "j1", status: "completed", conclusion: "success" }] },
              { jobs: [{ name: "j2", status: "completed", conclusion: "success" }] },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        if (url.includes("/artifacts")) {
          assert.ok(args.includes("--paginate"));
          assert.ok(args.includes("--slurp"));
          return {
            stdout: JSON.stringify([
              { artifacts: [{ id: 101, name: "page1", size_in_bytes: 12 }] },
              { artifacts: [{ id: 102, name: "page2", size_in_bytes: 34 }] },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({
            id: 55,
            name: "Agent",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/acme/demo-app/actions/runs/55",
          }),
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const port = createGhGitHubPort({ exec });
    const runStatus = await port.getRunStatus({ repository: "acme/demo-app", runId: 55 });
    assert.deepEqual(
      runStatus.jobs.map((j) => j.name),
      ["j1", "j2"],
    );

    const arts = await port.listRunArtifacts({ repository: "acme/demo-app", runId: 55 });
    assert.deepEqual(
      arts.map((a) => a.name),
      ["page1", "page2"],
    );
  });

  it("reads Issue Artifacts and PR Artifacts via gh extensions", async () => {
    const responses: Record<string, string> = {
      "issue artifact list": JSON.stringify([{ number: 1, name: "explore.md", type: "markdown" }]),
      "issue artifact view": "# Explore Summary\n",
      "pr-artifact list": JSON.stringify([{ number: 2, name: "verify.json", type: "json" }]),
      "pr-artifact view": '{"ok":true}',
    };
    const exec: ExecPort = {
      async execFile(_cmd, args) {
        const key = args.slice(0, 3).join(" ");
        const prKey = args.slice(0, 2).join(" ");
        return { stdout: responses[key] ?? responses[prKey] ?? "{}", stderr: "", exitCode: 0 };
      },
    };
    const port = createGhGitHubPort({ exec });
    const issueArts = await port.listIssueArtifacts({
      repository: "acme/demo-app",
      issueNumber: 5,
    });
    assert.equal(issueArts[0]?.name, "explore.md");
    assert.equal(
      await port.viewIssueArtifact({
        repository: "acme/demo-app",
        issueNumber: 5,
        artifactNumber: 1,
      }),
      "# Explore Summary\n",
    );
    const prArts = await port.listPrArtifacts({ repository: "acme/demo-app", prNumber: 7 });
    assert.equal(prArts[0]?.name, "verify.json");
  });

  it("wraps malformed external JSON into structured UPSTREAM_FAILED errors without echoing raw payload fragments", async () => {
    const secretFragment = "ghp_secret_payload_leak_check";
    const isUpstreamJsonFailure = (err: unknown): boolean =>
      err instanceof CloudDelegateError &&
      err.code === "UPSTREAM_FAILED" &&
      /Malformed JSON/i.test(err.message) &&
      !err.message.includes(secretFragment);

    const malformedPort = createGhGitHubPort({
      exec: {
        async execFile(_cmd, args) {
          if (args[0] === "event") {
            return { stdout: `{"token":"${secretFragment}" invalid}\n`, stderr: "", exitCode: 0 };
          }
          return { stdout: `{"token":"${secretFragment}"`, stderr: "", exitCode: 0 };
        },
      },
    });

    await assert.rejects(
      () => malformedPort.getPrStatus({ repository: "acme/demo-app", prNumber: 1 }),
      isUpstreamJsonFailure,
    );
    await assert.rejects(
      () => malformedPort.listRunArtifacts({ repository: "acme/demo-app", runId: 1 }),
      isUpstreamJsonFailure,
    );
    await assert.rejects(
      () => malformedPort.listIssueArtifacts({ repository: "acme/demo-app", issueNumber: 1 }),
      isUpstreamJsonFailure,
    );
    await assert.rejects(
      () => malformedPort.listPrArtifacts({ repository: "acme/demo-app", prNumber: 1 }),
      isUpstreamJsonFailure,
    );
    await assert.rejects(
      () =>
        malformedPort.awaitEvent({
          resourceUrl: "https://github.com/acme/demo-app/pull/1",
          events: ["com.github.pull_request.review.submitted.v1"],
          timeoutSeconds: 5,
        }),
      isUpstreamJsonFailure,
    );
  });

  it("downloads and extracts run artifact ZIPs via gh api while rejecting path traversal and oversized payloads", async () => {
    const validZip = buildTestZip([
      { name: "nested/report.md", content: "# Run Summary\nAll green", deflate: true },
      { name: "metrics.json", content: '{"ok":true}' },
    ]);
    const traversalZip = buildTestZip([{ name: "../escape.txt", content: "bad" }]);

    const port = createGhGitHubPort({
      exec: {
        async execFile(_cmd, args) {
          if ((args.at(-1) ?? "").includes("/artifacts")) {
            return {
              stdout: JSON.stringify([
                {
                  artifacts: [
                    { id: 701, name: "valid-bundle", size_in_bytes: validZip.length },
                    { id: 702, name: "traversal-bundle", size_in_bytes: traversalZip.length },
                    { id: 703, name: "huge-bundle", size_in_bytes: 50 * 1024 * 1024 },
                  ],
                },
              ]),
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "{}", stderr: "", exitCode: 0 };
        },
        async execFileBuffer(_cmd, args) {
          const endpoint = args.at(-1) ?? "";
          if (endpoint.endsWith("/artifacts/701/zip")) {
            return { stdout: validZip, stderr: "", exitCode: 0 };
          }
          if (endpoint.endsWith("/artifacts/702/zip")) {
            return { stdout: traversalZip, stderr: "", exitCode: 0 };
          }
          return { stdout: Buffer.alloc(0), stderr: "not found", exitCode: 1 };
        },
      },
    });

    assert.equal(
      await port.fetchRunArtifactText?.({
        repository: "acme/demo-app",
        runId: 55,
        artifactId: 701,
      }),
      "# Run Summary\nAll green",
    );
    assert.equal(
      await port.fetchRunArtifactText?.({
        repository: "acme/demo-app",
        runId: 55,
        artifactId: 701,
        entry: "metrics.json",
      }),
      '{"ok":true}',
    );

    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 701,
          entry: "../etc/passwd",
        }) ?? Promise.resolve(""),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 702,
        }) ?? Promise.resolve(""),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /path-traversal/i.test(err.message),
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 703,
        }) ?? Promise.resolve(""),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /exceeds download cap/i.test(err.message),
    );

    assert.equal(normalizeSafeZipEntryPath("a/b/c.txt"), "a/b/c.txt");
    assert.equal(normalizeSafeZipEntryPath("/abs/path.txt"), null);
    assert.equal(normalizeSafeZipEntryPath("C:\\win\\path.txt"), null);
    assert.equal(normalizeSafeZipEntryPath("a/../b.txt"), null);
    assert.throws(
      () => extractSafeZipEntries(validZip, { maxEntryBytes: 5 }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "UPSTREAM_FAILED",
    );
  });

  it("supports raw uncompressed archive:false single-file artifacts while rejecting oversized, binary/NUL, invalid UTF-8, and corrupt PK payloads", async () => {
    const rawJson = '{"status":"findings-reported","count":3}\n';
    const rawBuf = Buffer.from(rawJson, "utf8");
    const nulBuf = Buffer.from([0x7b, 0x00, 0x7d]);
    const badUtf8Buf = Buffer.from([0xff, 0xfe, 0x80]);
    const truncatedPkBuf = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const strayPkBuf = Buffer.from("PK corrupt header without eocd", "utf8");

    const buffersByEndpoint = new Map<string, Buffer>([
      ["/repos/acme/demo-app/actions/artifacts/801/zip", rawBuf],
      ["/repos/acme/demo-app/actions/artifacts/802/zip", nulBuf],
      ["/repos/acme/demo-app/actions/artifacts/803/zip", badUtf8Buf],
      ["/repos/acme/demo-app/actions/artifacts/804/zip", truncatedPkBuf],
      ["/repos/acme/demo-app/actions/artifacts/805/zip", strayPkBuf],
    ]);

    const port = createGhGitHubPort({
      exec: {
        async execFile(_cmd, args) {
          if ((args.at(-1) ?? "").includes("/artifacts")) {
            return {
              stdout: JSON.stringify([
                {
                  artifacts: [
                    { id: 801, name: "structured-output.json", size_in_bytes: rawBuf.length },
                    { id: 802, name: "binary.bin", size_in_bytes: nulBuf.length },
                    { id: 803, name: "bad-utf8.txt", size_in_bytes: badUtf8Buf.length },
                    { id: 804, name: "truncated.zip", size_in_bytes: truncatedPkBuf.length },
                    { id: 805, name: "stray-pk.zip", size_in_bytes: strayPkBuf.length },
                  ],
                },
              ]),
              stderr: "",
              exitCode: 0,
            };
          }
          return { stdout: "{}", stderr: "", exitCode: 0 };
        },
        async execFileBuffer(_cmd, args) {
          const buf = buffersByEndpoint.get(args.at(-1) ?? "");
          return buf === undefined
            ? { stdout: Buffer.alloc(0), stderr: "not found", exitCode: 1 }
            : { stdout: buf, stderr: "", exitCode: 0 };
        },
      },
    });

    assert.equal(
      await port.fetchRunArtifactText?.({
        repository: "acme/demo-app",
        runId: 55,
        artifactId: 801,
      }),
      rawJson,
    );
    assert.equal(
      await port.fetchRunArtifactText?.({
        repository: "acme/demo-app",
        runId: 55,
        artifactId: 801,
        entry: "structured-output.json",
      }),
      rawJson,
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 801,
          entry: "other.json",
        }) ?? Promise.resolve(""),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "UPSTREAM_FAILED",
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 802,
        }) ?? Promise.resolve(""),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /NUL/i.test(err.message),
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 803,
        }) ?? Promise.resolve(""),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /UTF-8/i.test(err.message),
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 804,
        }) ?? Promise.resolve(""),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /EOCD/i.test(err.message),
    );
    await assert.rejects(
      () =>
        port.fetchRunArtifactText?.({
          repository: "acme/demo-app",
          runId: 55,
          artifactId: 805,
        }) ?? Promise.resolve(""),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /PK/i.test(err.message),
    );
    assert.throws(
      () =>
        readRunArtifactPayloadText({
          bytes: new Uint8Array(rawBuf),
          artifactName: "structured-output.json",
          limits: { maxEntryBytes: 8 },
        }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        /exceeds limit/i.test(err.message),
    );
  });
});

describe("createHttpConsolePort", () => {
  it("negotiates CSRF token from /api/session and routes dispatch and artifact media calls", async () => {
    const requests: { url: string; token: string | null }[] = [];
    const fetchImpl: FetchPort = async (url, init) => {
      const headers = new Headers(init?.headers);
      requests.push({ url, token: headers.get("x-console-token") });
      if (url.endsWith("/api/session")) {
        return new Response(JSON.stringify({ csrfToken: "csrf-test-token" }), { status: 200 });
      }
      if (url.endsWith("/api/hil/dispatch")) {
        return new Response(JSON.stringify({ workflowRunId: 888 }), { status: 200 });
      }
      if (url.includes("/artifacts/99/media")) {
        return new Response("artifact body text", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const consolePort = createHttpConsolePort({ baseUrl: "http://127.0.0.1:43110", fetchImpl });
    const dispatched = await consolePort.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "on-ad-hoc-agent.yml",
      ref: "main",
      inputs: {},
    });
    assert.equal(dispatched.workflowRunId, 888);
    assert.equal(dispatched.via, "console");

    const text = await consolePort.fetchRunArtifactText({
      repository: "acme/demo-app",
      runId: 888,
      artifactId: 99,
      entry: "summary.md",
    });
    assert.equal(text, "artifact body text");
    assert.equal(requests[1]?.token, "csrf-test-token");
  });

  describe("dispatch failures", () => {
    const session = () => Response.json({ csrfToken: "tok" });
    const failWith = (error: Error) => () => Promise.reject(error);
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
    });
    const cases = [
      {
        name: "a failed session",
        session: () => new Response("", { status: 500 }),
        noEffect: true,
      },
      { name: "a lost session", session: failWith(new TypeError("reset")), noEffect: true },
      { name: "a refused connection", session: failWith(refused), noEffect: true, fallsBack: true },
      { name: "a 4xx answer", dispatch: () => new Response("", { status: 400 }), noEffect: true },
      { name: "a 5xx answer", dispatch: () => new Response("", { status: 500 }) },
      { name: "a malformed answer", dispatch: () => new Response("<html>") },
      { name: "a timeout", dispatch: failWith(new DOMException("late", "TimeoutError")) },
      { name: "a lost connection", dispatch: failWith(new TypeError("reset")) },
    ];
    for (const { name, noEffect = false, fallsBack = false, ...answers } of cases) {
      it(`reports ${name} as ${noEffect ? "certainly without effect" : "unclear"}`, async () => {
        const port = createHttpConsolePort({
          baseUrl: "http://127.0.0.1:43110",
          fetchImpl: async (url) =>
            url.endsWith("/api/session")
              ? (answers.session ?? session)()
              : (answers.dispatch ?? session)(),
        });
        await assert.rejects(
          () =>
            port.dispatchWorkflow({
              repository: "acme/demo-app",
              workflow: "agent.yml",
              ref: "main",
              inputs: {},
            }),
          (err: unknown) => {
            assert.equal(err instanceof CloudDelegateError && Boolean(err.noEffect), noEffect);
            assert.equal(isConsoleUnreachableError(err, { mutating: true }), fallsBack);
            return true;
          },
        );
      });
    }
  });

  it("attaches AbortSignal.timeout to every console request and aborts hung calls", async () => {
    const seenSignals: Array<{ readonly url: string; readonly hasSignal: boolean }> = [];
    const fetchImpl: FetchPort = async (url, init) => {
      seenSignals.push({ url, hasSignal: init?.signal instanceof AbortSignal });
      if (url.endsWith("/api/session")) {
        return new Response(JSON.stringify({ csrfToken: "tok" }), { status: 200 });
      }
      if (url.endsWith("/api/hil/dispatch")) {
        return new Response(JSON.stringify({ workflowRunId: 1 }), { status: 200 });
      }
      if (url.endsWith("/artifacts")) {
        return new Response(JSON.stringify({ artifacts: [] }), { status: 200 });
      }
      if (url.includes("/media")) {
        return new Response("hello", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const consolePort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      fetchImpl,
      defaultTimeoutMs: 5_000,
    });
    await consolePort.dispatchWorkflow({
      repository: "acme/demo-app",
      workflow: "ci.yml",
      ref: "main",
      inputs: {},
    });
    await consolePort.cancelRun({ repository: "acme/demo-app", runId: 1 });
    await consolePort.deleteRun({ repository: "acme/demo-app", runId: 1 });
    await consolePort.listRunArtifacts({ repository: "acme/demo-app", runId: 1 });
    await consolePort.fetchRunArtifactText({
      repository: "acme/demo-app",
      runId: 1,
      artifactId: 2,
    });

    assert.equal(seenSignals.length, 10);
    for (const entry of seenSignals) {
      assert.equal(entry.hasSignal, true, `Missing timeout signal on ${entry.url}`);
    }

    const hungPort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      defaultTimeoutMs: 40,
      fetchImpl: async (url, init) => {
        if (url.endsWith("/api/session")) {
          return new Response(JSON.stringify({ csrfToken: "tok" }), { status: 200 });
        }
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError")),
            { once: true },
          );
        });
      },
    });
    await assert.rejects(
      () => hungPort.cancelRun({ repository: "acme/demo-app", runId: 1 }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        err.message.includes("/api/hil/cancel-run") &&
        err.message.includes("40ms") &&
        /already have taken effect/i.test(err.hint ?? ""),
    );

    const bodyTimeoutPort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      defaultTimeoutMs: 40,
      fetchImpl: async (url) => {
        if (url.endsWith("/api/session")) {
          return new Response(JSON.stringify({ csrfToken: "tok" }), { status: 200 });
        }
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new DOMException("Body read timed out", "TimeoutError");
          },
          text: async () => "",
        } as unknown as Response;
      },
    });
    await assert.rejects(
      () =>
        bodyTimeoutPort.dispatchWorkflow({
          repository: "acme/demo-app",
          workflow: "ci.yml",
          ref: "main",
          inputs: {},
        }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        err.message.includes("/api/hil/dispatch") &&
        err.message.includes("40ms") &&
        !err.message.includes("does not parse as JSON") &&
        /already have taken effect/i.test(err.hint ?? ""),
    );

    const malformedConsolePort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      fetchImpl: async () => new Response('{"csrfToken":"secret-csrf-xyz"', { status: 200 }),
    });
    await assert.rejects(
      () => malformedConsolePort.listRunArtifacts({ repository: "acme/demo-app", runId: 1 }),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "UPSTREAM_FAILED" &&
        err.message.includes("does not parse as JSON") &&
        !err.message.includes("secret-csrf-xyz"),
    );
  });
});
