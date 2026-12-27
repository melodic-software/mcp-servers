import { setTimeout as delay } from "node:timers/promises";

import { CloudDelegateError } from "./errors.ts";
import { formatGhFailure, type GhRunner, parseExternalJson } from "./gh-cli-transport.ts";
import { isRunCompleted, type RunStatusReading, readRunStatus } from "./gh-run-status.ts";
import type {
  ClockPort,
  GitHubPort,
  RunSummary,
  RunWaitResult,
  WaitObservation,
} from "./port-types.ts";
import { MS_PER_SECOND } from "./time-units.ts";

const EVENT_LISTEN_TIMEOUT_EXIT_CODE = 8;
const LISTEN_EXIT_GRACE_SECONDS = 15;
export const PR_CHECK_SUITE_EVENT = "com.github.pull_request.check_suite.status.changed.v1";
const MISSED_EVENT_RECHECK_SECONDS = 90;
const FINAL_READ_GRACE_MS = 5_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const UNTIMED_LIMIT_BASE_DELAY_MS = 60_000;

const systemClock: ClockPort = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    try {
      await delay(ms, undefined, signal === undefined ? {} : { signal });
    } catch (error) {
      throw new CloudDelegateError("ABORTED", "Run wait cancelled by caller signal.", undefined, {
        cause: error,
      });
    }
  },
};

type ListenResult =
  | { readonly outcome: "event"; readonly event: unknown }
  | { readonly outcome: "timeout" }
  | { readonly outcome: "unavailable"; readonly detail: string };

async function listenOnce(
  runner: GhRunner,
  request: {
    readonly resourceUrl: string;
    readonly events: readonly string[];
    readonly timeoutSeconds: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ListenResult> {
  const res = await runner.exec.execFile(
    runner.gh,
    [
      "event",
      "listen",
      "--resource",
      request.resourceUrl,
      "--event",
      request.events.join(","),
      "--timeout",
      `${request.timeoutSeconds}s`,
    ],
    {
      timeoutMs: Math.max(
        (request.timeoutSeconds + LISTEN_EXIT_GRACE_SECONDS) * MS_PER_SECOND,
        runner.timeoutMs,
      ),
      signal: request.signal,
    },
  );
  if (res.aborted) {
    throw new CloudDelegateError("ABORTED", "Event listen cancelled by caller signal.");
  }
  if (res.exitCode === EVENT_LISTEN_TIMEOUT_EXIT_CODE || res.timedOut) {
    return { outcome: "timeout" };
  }
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
    return { outcome: "unavailable", detail };
  }
  const jsonLine = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("{") && line.endsWith("}"));
  return {
    outcome: "event",
    event: jsonLine === undefined ? null : parseExternalJson(jsonLine, "gh event listen"),
  };
}

function createReadingPacer(intervalMs: number) {
  let failures = 0;
  let untimedLimits = 0;
  return (reading: RunStatusReading, nowMs: number, deadlineMs: number): number => {
    if (reading.kind === "failed") {
      failures += 1;
      if (failures < MAX_CONSECUTIVE_FAILURES) return intervalMs;
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Reading the workflow run failed ${failures} times in a row: ${reading.detail}`,
      );
    }
    failures = 0;
    if (reading.kind !== "limited") {
      untimedLimits = 0;
      return intervalMs;
    }
    const resumeAtMs =
      reading.resumeAtMs ?? nowMs + UNTIMED_LIMIT_BASE_DELAY_MS * 2 ** untimedLimits;
    untimedLimits += 1;
    if (resumeAtMs < deadlineMs) return Math.max(intervalMs, resumeAtMs - nowMs);
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `GitHub rate limit reached; requests may resume at ${new Date(resumeAtMs).toISOString()}, after this wait would end.`,
      "Do other work until then, and do not retry in a loop.",
    );
  };
}

interface ObservedChange {
  readonly observedBy: WaitObservation;
  readonly event: unknown;
  readonly fallbackReason?: string | undefined;
}

function createRunChangeWaiter(
  runner: GhRunner,
  clock: ClockPort,
  run: {
    readonly repository: string;
    readonly signal?: AbortSignal | undefined;
  },
) {
  let fallbackReason: string | undefined;
  return async (wait: {
    readonly prNumber: number | undefined;
    readonly pauseMs: number;
    readonly deadlineMs: number;
  }): Promise<ObservedChange> => {
    const remainingMs = () => Math.max(0, wait.deadlineMs - clock.now());
    if (fallbackReason === undefined && wait.prNumber !== undefined) {
      const heard = await listenOnce(runner, {
        resourceUrl: `https://github.com/${run.repository}/pull/${wait.prNumber}`,
        events: [PR_CHECK_SUITE_EVENT],
        timeoutSeconds: Math.min(
          MISSED_EVENT_RECHECK_SECONDS,
          Math.ceil(remainingMs() / MS_PER_SECOND),
        ),
        signal: run.signal,
      });
      if (heard.outcome === "timeout") return { observedBy: "status-check", event: null };
      if (heard.outcome === "event" && heard.event !== null) {
        return { observedBy: "live-event", event: heard.event };
      }
      fallbackReason =
        heard.outcome === "unavailable" ? heard.detail : "The event listener returned no event.";
    }
    await clock.sleep(Math.min(wait.pauseMs, remainingMs()), run.signal);
    return { observedBy: "status-check", event: null, fallbackReason };
  };
}

function createRunReader(
  runner: GhRunner,
  clock: ClockPort,
  request: {
    readonly repository: string;
    readonly runId: number;
    readonly signal?: AbortSignal | undefined;
  },
  deadlineMs: number,
) {
  let last: Extract<RunStatusReading, { kind: "changed" }> | undefined;
  return async (): Promise<{
    readonly reading: RunStatusReading;
    readonly run: RunSummary | undefined;
    readonly prNumber: number | undefined;
  }> => {
    const nowMs = clock.now();
    const reading = await readRunStatus(runner, {
      ...request,
      etag: last?.etag,
      nowMs,
      timeoutMs: Math.min(runner.timeoutMs, Math.max(FINAL_READ_GRACE_MS, deadlineMs - nowMs)),
    });
    if (reading.kind === "changed") last = reading;
    const succeeded = reading.kind === "changed" || reading.kind === "unchanged";
    return { reading, run: last?.run, prNumber: succeeded ? last?.prNumber : undefined };
  };
}

export function createGhChangeWaiter(
  runner: GhRunner,
  options: {
    readonly runCheckIntervalSeconds: number;
    readonly clock?: ClockPort | undefined;
  },
): Pick<GitHubPort, "awaitEvent" | "watchRun"> {
  const clock = options.clock ?? systemClock;

  return {
    async awaitEvent(request) {
      const result = await listenOnce(runner, request);
      if (result.outcome === "timeout") return { timedOut: true, event: null };
      if (result.outcome === "unavailable") throw formatGhFailure(["event"], result.detail);
      return { timedOut: false, event: result.event };
    },

    async watchRun(request): Promise<RunWaitResult> {
      const deadlineMs = clock.now() + request.timeoutSeconds * MS_PER_SECOND;
      const paceAfter = createReadingPacer(options.runCheckIntervalSeconds * MS_PER_SECOND);
      const readRun = createRunReader(runner, clock, request, deadlineMs);
      const waitForChange = createRunChangeWaiter(runner, clock, request);
      let change: ObservedChange = { observedBy: "first-read", event: null };

      for (;;) {
        const { reading, run, prNumber } = await readRun();
        if (run !== undefined && isRunCompleted(run)) return { timedOut: false, run, ...change };
        const nowMs = clock.now();
        if (nowMs >= deadlineMs) {
          return { timedOut: true, event: null, run, fallbackReason: change.fallbackReason };
        }
        const pauseMs = paceAfter(reading, nowMs, deadlineMs);
        change = await waitForChange({ prNumber, pauseMs, deadlineMs });
      }
    },
  };
}
