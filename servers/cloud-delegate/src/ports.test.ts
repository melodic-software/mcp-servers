import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createGhGitHubPort,
  createHttpConsolePort,
  type ExecPort,
  type FetchPort,
} from "./ports.ts";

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
      inputs: { prompt: "Audit build" },
    });
    assert.equal(res.workflowRunId, 551234);
    assert.equal(res.via, "github");
    assert.ok(calls[0]?.args.includes("return_run_details=true"));
    assert.ok(calls[0]?.args.includes("inputs[prompt]=Audit build"));
  });

  it("links native GitHub Sub-Issues via GraphQL addSubIssue mutation", async () => {
    const calls: (readonly string[])[] = [];
    const exec: ExecPort = {
      async execFile(_cmd, args) {
        calls.push(args);
        if (args.includes("num=10")) {
          return {
            stdout: JSON.stringify({ data: { repository: { issue: { id: "I_parent" } } } }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("num=11")) {
          return {
            stdout: JSON.stringify({ data: { repository: { issue: { id: "I_child" } } } }),
            stderr: "",
            exitCode: 0,
          };
        }
        return {
          stdout: JSON.stringify({ data: { addSubIssue: { subIssue: { number: 11 } } } }),
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const port = createGhGitHubPort({ exec });
    await port.linkSubIssue({
      repository: "acme/demo-app",
      parentIssueNumber: 10,
      childIssueNumber: 11,
    });
    assert.equal(calls.length, 3);
    assert.ok(calls[2]?.includes("GraphQL-Features: sub_issues"));
    assert.ok(calls[2]?.includes("parentId=I_parent"));
    assert.ok(calls[2]?.includes("childId=I_child"));
  });

  it("handles event-driven gh event listen for both event delivery and exit-code-8 timeout", async () => {
    let mode: "event" | "timeout" = "event";
    const exec: ExecPort = {
      async execFile(_cmd, args) {
        assert.equal(args[0], "event");
        assert.equal(args[1], "listen");
        if (mode === "timeout") {
          return { stdout: "", stderr: "timed out", exitCode: 8 };
        }
        return {
          stdout: 'Listening...\n{"event":"workflow_run","action":"completed"}\n',
          stderr: "",
          exitCode: 0,
        };
      },
    };
    const port = createGhGitHubPort({ exec });

    const delivered = await port.awaitEvent({
      resourceUrl: "https://github.com/acme/demo-app/pull/12",
      events: ["com.github.pull_request.check_suite.status.changed.v1"],
      timeoutSeconds: 60,
    });
    assert.equal(delivered.timedOut, false);
    assert.deepEqual(delivered.event, { event: "workflow_run", action: "completed" });

    mode = "timeout";
    const timedOut = await port.awaitEvent({
      resourceUrl: "https://github.com/acme/demo-app/pull/12",
      events: ["com.github.pull_request.check_suite.status.changed.v1"],
      timeoutSeconds: 10,
    });
    assert.equal(timedOut.timedOut, true);
    assert.equal(timedOut.event, null);
  });

  it("watches workflow runs via gh run watch and returns timedOut on exec timeout", async () => {
    let timedOut = false;
    const exec: ExecPort = {
      async execFile(_cmd, args) {
        assert.deepEqual(args, ["run", "watch", "551234", "-R", "acme/demo-app", "--compact"]);
        if (timedOut) {
          return { stdout: "", stderr: "", exitCode: 1, timedOut: true };
        }
        return { stdout: "completed", stderr: "", exitCode: 0, timedOut: false };
      },
    };
    const port = createGhGitHubPort({ exec });
    const watched = await port.watchRun({
      repository: "acme/demo-app",
      runId: 551234,
      timeoutSeconds: 60,
    });
    assert.equal(watched.timedOut, false);
    assert.deepEqual(watched.event, { source: "gh-run-watch", runId: 551234 });

    timedOut = true;
    const expired = await port.watchRun({
      repository: "acme/demo-app",
      runId: 551234,
      timeoutSeconds: 1,
    });
    assert.equal(expired.timedOut, true);
    assert.equal(expired.event, null);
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
        const stdout = responses[key] ?? responses[prKey] ?? "{}";
        return { stdout, stderr: "", exitCode: 0 };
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
    assert.equal(
      await port.viewPrArtifact({ repository: "acme/demo-app", prNumber: 7, artifactNumber: 2 }),
      '{"ok":true}',
    );
  });
});

describe("createHttpConsolePort", () => {
  it("negotiates CSRF token from /api/session and routes dispatch and artifact media calls", async () => {
    const requests: { url: string; method: string; token: string | null }[] = [];
    const fetchImpl: FetchPort = async (url, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        url,
        method: init?.method ?? "GET",
        token: headers.get("x-console-token"),
      });
      if (url.endsWith("/api/session")) {
        return new Response(JSON.stringify({ csrfToken: "csrf-test-token" }), { status: 200 });
      }
      if (url.endsWith("/api/hil/dispatch")) {
        return new Response(
          JSON.stringify({
            workflowRunId: 888,
            htmlUrl: "https://github.com/acme/demo-app/actions/runs/888",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/artifacts/99/media")) {
        return new Response("artifact body text", { status: 200 });
      }
      return new Response("{}", { status: 200 });
    };

    const consolePort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      fetchImpl,
    });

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
    assert.ok(requests[3]?.url.includes("?entry=summary.md"));
  });

  it("subscribes to console SSE /api/events and matches strictly on repository, kind, and ID", async () => {
    const encoder = new TextEncoder();
    const fetchImpl: FetchPort = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"repository":"acme/other","runId":888}\n\n'));
            controller.enqueue(
              encoder.encode('data: {"data":{"repository":"acme/other","issueNumber":77}}\n\n'),
            );
            controller.enqueue(
              encoder.encode('data: {"repository":"acme/demo-app","prNumber":77}\n\n'),
            );
            controller.enqueue(
              encoder.encode(
                'data: {"repository":"acme/demo-app","runId":999,"timestamp":"2026-12-25T10:00:01Z"}\n\n',
              ),
            );
            controller.enqueue(
              encoder.encode('data: {"repository":"acme/demo-app","runId":888}\n\n'),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    const consolePort = createHttpConsolePort({
      baseUrl: "http://127.0.0.1:43110",
      fetchImpl,
    });
    const res = await consolePort.awaitConsoleEvent({
      repository: "acme/demo-app",
      kind: "run",
      id: 888,
      timeoutSeconds: 5,
    });
    assert.equal(res.timedOut, false);
    assert.deepEqual(res.event, { repository: "acme/demo-app", runId: 888 });

    const wrongKindAndNestedRepo = await consolePort.awaitConsoleEvent({
      repository: "acme/demo-app",
      kind: "issue",
      id: 77,
      timeoutSeconds: 5,
    });
    assert.equal(wrongKindAndNestedRepo.timedOut, true);
  });
});
