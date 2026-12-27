import { CloudDelegateError } from "./errors.ts";
import {
  asNumber,
  asString,
  formatGhFailure,
  type GhRunner,
  parseExternalJson,
  parseJsonObject,
} from "./gh-cli-transport.ts";
import type { AwaitEventResult, GitHubPort } from "./port-types.ts";

const EVENT_LISTEN_TIMEOUT_EXIT_CODE = 8;
const PR_CHECK_SUITE_EVENT = "com.github.pull_request.check_suite.status.changed.v1";

function extractFirstPrNumber(doc: Record<string, unknown>): number | undefined {
  const prs = Array.isArray(doc.pull_requests)
    ? (doc.pull_requests as readonly Record<string, unknown>[])
    : [];
  for (const pr of prs) {
    const num = asNumber(pr.number);
    if (num !== undefined && Number.isSafeInteger(num) && num > 0) return num;
  }
  return undefined;
}

function findFirstJsonLine(stdout: string): string | undefined {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("{") && line.endsWith("}"));
}

export function createGhEventWatcher(
  runner: GhRunner,
): Pick<GitHubPort, "awaitEvent" | "watchRun"> {
  async function fetchRunSnapshot(
    repository: string,
    runId: number,
    signal?: AbortSignal | undefined,
  ): Promise<{ readonly status: string; readonly prNumber?: number | undefined } | undefined> {
    if (signal?.aborted) {
      throw new CloudDelegateError("ABORTED", "Run wait cancelled by caller signal.");
    }
    try {
      const out = await runner.runGh(["api", `/repos/${repository}/actions/runs/${runId}`], {
        signal,
      });
      const doc = parseJsonObject(out, "run metadata");
      const status = asString(doc.status).toLowerCase();
      const prNumber = extractFirstPrNumber(doc);
      return { status, ...(prNumber === undefined ? {} : { prNumber }) };
    } catch (error) {
      if (error instanceof CloudDelegateError && error.code === "ABORTED") {
        throw error;
      }
      return undefined;
    }
  }

  async function listenOnePrCheckSuiteEvent(options: {
    readonly resourceUrl: string;
    readonly remainingSec: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<
    | { readonly outcome: "event"; readonly event: unknown }
    | { readonly outcome: "timeout" }
    | { readonly outcome: "unavailable" }
  > {
    const eventArgs = [
      "event",
      "listen",
      "--resource",
      options.resourceUrl,
      "--event",
      PR_CHECK_SUITE_EVENT,
      "--timeout",
      `${options.remainingSec}s`,
    ];
    const execTimeoutMs = Math.max((options.remainingSec + 15) * 1000, runner.timeoutMs);
    const eventRes = await runner.exec.execFile(runner.gh, eventArgs, {
      timeoutMs: execTimeoutMs,
      signal: options.signal,
    });
    if (eventRes.aborted) {
      throw new CloudDelegateError("ABORTED", "Run event listen cancelled by caller signal.");
    }
    if (eventRes.exitCode === EVENT_LISTEN_TIMEOUT_EXIT_CODE || eventRes.timedOut) {
      return { outcome: "timeout" };
    }
    if (eventRes.exitCode !== 0) return { outcome: "unavailable" };
    const jsonLine = findFirstJsonLine(eventRes.stdout);
    return {
      outcome: "event",
      event: jsonLine === undefined ? null : parseExternalJson(jsonLine, "gh event listen"),
    };
  }

  async function isRunCompleted(
    repository: string,
    runId: number,
    signal?: AbortSignal | undefined,
  ): Promise<boolean> {
    const snap = await fetchRunSnapshot(repository, runId, signal);
    return snap?.status === "completed";
  }

  async function waitUntilPrRunCompletes(options: {
    readonly repository: string;
    readonly runId: number;
    readonly resourceUrl: string;
    readonly prNumber: number;
    readonly timeoutSeconds: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<AwaitEventResult | undefined> {
    const deadlineMs = Date.now() + options.timeoutSeconds * 1000;
    let lastEvent: unknown = {
      source: "gh-event-listen",
      runId: options.runId,
      prNumber: options.prNumber,
    };

    while (Date.now() < deadlineMs) {
      const remainingSec = Math.max(1, Math.ceil((deadlineMs - Date.now()) / 1000));
      const next = await listenOnePrCheckSuiteEvent({
        resourceUrl: options.resourceUrl,
        remainingSec,
        signal: options.signal,
      });
      if (next.outcome === "unavailable") return undefined;
      if (next.outcome === "event" && next.event !== null) lastEvent = next.event;
      if (await isRunCompleted(options.repository, options.runId, options.signal)) {
        return { timedOut: false, event: lastEvent };
      }
      if (next.outcome === "timeout") break;
    }
    return { timedOut: true, event: null };
  }

  async function tryWaitRunViaPrEvent(request: {
    readonly repository: string;
    readonly runId: number;
    readonly timeoutSeconds: number;
    readonly signal?: AbortSignal | undefined;
  }): Promise<AwaitEventResult | undefined> {
    const initial = await fetchRunSnapshot(request.repository, request.runId, request.signal);
    if (initial?.status === "completed") {
      return { timedOut: false, event: { source: "pre-check", runId: request.runId } };
    }
    if (initial?.prNumber === undefined) return undefined;

    return waitUntilPrRunCompletes({
      repository: request.repository,
      runId: request.runId,
      resourceUrl: `https://github.com/${request.repository}/pull/${initial.prNumber}`,
      prNumber: initial.prNumber,
      timeoutSeconds: request.timeoutSeconds,
      signal: request.signal,
    });
  }

  return {
    async awaitEvent(request) {
      const args = [
        "event",
        "listen",
        "--resource",
        request.resourceUrl,
        "--event",
        request.events.join(","),
        "--timeout",
        `${request.timeoutSeconds}s`,
      ];
      const execTimeoutMs = Math.max((request.timeoutSeconds + 15) * 1000, runner.timeoutMs);
      const res = await runner.exec.execFile(runner.gh, args, {
        timeoutMs: execTimeoutMs,
        signal: request.signal,
      });
      if (res.aborted) {
        throw new CloudDelegateError("ABORTED", "Event listen cancelled by caller signal.");
      }
      if (res.exitCode === EVENT_LISTEN_TIMEOUT_EXIT_CODE || res.timedOut) {
        return { timedOut: true, event: null };
      }
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw formatGhFailure(args, detail);
      }
      const jsonLine = findFirstJsonLine(res.stdout);
      return {
        timedOut: false,
        event: jsonLine === undefined ? null : parseExternalJson(jsonLine, "gh event listen"),
      };
    },

    async watchRun(request) {
      const prEvent = await tryWaitRunViaPrEvent(request);
      if (prEvent !== undefined) return prEvent;

      const res = await runner.exec.execFile(
        runner.gh,
        ["run", "watch", String(request.runId), "-R", request.repository, "--compact"],
        { timeoutMs: request.timeoutSeconds * 1000, signal: request.signal },
      );
      if (res.aborted) {
        throw new CloudDelegateError("ABORTED", "Run watch cancelled by caller signal.");
      }
      if (res.timedOut || (res.exitCode !== 0 && res.stderr.toLowerCase().includes("timed out"))) {
        return { timedOut: true, event: null };
      }
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw new CloudDelegateError("UPSTREAM_FAILED", `gh run watch failed: ${detail}`);
      }
      return {
        timedOut: false,
        event: { source: "gh-run-watch", runId: request.runId },
      };
    },
  };
}
