import { constants } from "node:http2";

import { CloudDelegateError } from "./errors.ts";
import {
  asNumber,
  asString,
  formatGhFailure,
  type GhRunner,
  parseJsonObject,
} from "./gh-cli-transport.ts";
import {
  type HttpResponse,
  headerNumber,
  parseIncludedResponse,
  RATE_LIMIT_HEADER,
} from "./gh-http-response.ts";
import type { RunSummary } from "./port-types.ts";
import { MS_PER_SECOND } from "./time-units.ts";

const {
  HTTP_STATUS_OK,
  HTTP_STATUS_NOT_MODIFIED,
  HTTP_STATUS_FORBIDDEN,
  HTTP_STATUS_TOO_MANY_REQUESTS,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
} = constants;
const COMPLETED_RUN_STATUS = "completed";

export type RunStatusReading =
  | {
      readonly kind: "changed";
      readonly run: RunSummary;
      readonly etag?: string | undefined;
      readonly prNumber?: number | undefined;
    }
  | { readonly kind: "unchanged" }
  | { readonly kind: "limited"; readonly resumeAtMs?: number | undefined }
  | { readonly kind: "failed"; readonly detail: string };

function readLimit(response: HttpResponse, nowMs: number): RunStatusReading | undefined {
  const isTooManyRequests = response.status === HTTP_STATUS_TOO_MANY_REQUESTS;
  if (!isTooManyRequests && response.status !== HTTP_STATUS_FORBIDDEN) return undefined;
  const retryAfterSec = headerNumber(response, "retry-after");
  if (retryAfterSec !== undefined) {
    return { kind: "limited", resumeAtMs: nowMs + retryAfterSec * MS_PER_SECOND };
  }
  if (headerNumber(response, RATE_LIMIT_HEADER.remaining) === 0) {
    const resetSec = headerNumber(response, RATE_LIMIT_HEADER.reset);
    return {
      kind: "limited",
      resumeAtMs: resetSec === undefined ? undefined : resetSec * MS_PER_SECOND,
    };
  }
  return isTooManyRequests || /rate limit/i.test(response.body) ? { kind: "limited" } : undefined;
}

export function toRunSummary(run: Record<string, unknown>, runId: number): RunSummary {
  return {
    id: asNumber(run.id) ?? runId,
    name: asString(run.name),
    status: asString(run.status),
    conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
    htmlUrl: asString(run.html_url),
  };
}

export function isRunCompleted(run: Pick<RunSummary, "status">): boolean {
  return run.status.toLowerCase() === COMPLETED_RUN_STATUS;
}

function firstPrNumber(run: Record<string, unknown>): number | undefined {
  const linked = Array.isArray(run.pull_requests)
    ? (run.pull_requests as readonly Record<string, unknown>[])
    : [];
  return linked
    .map((pr) => asNumber(pr.number))
    .find((num) => num !== undefined && Number.isSafeInteger(num) && num > 0);
}

/**
 * Reads one workflow run. Passing the previous `etag` makes the request conditional, and
 * GitHub does not charge an unchanged response to the hourly limit.
 */
export async function readRunStatus(
  runner: GhRunner,
  request: {
    readonly repository: string;
    readonly runId: number;
    readonly etag?: string | undefined;
    readonly nowMs: number;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<RunStatusReading> {
  const args = [
    "api",
    "--include",
    `/repos/${request.repository}/actions/runs/${request.runId}`,
    ...(request.etag === undefined ? [] : ["-H", `If-None-Match: ${request.etag}`]),
  ];
  const res = await runner.exec.execFile(runner.gh, args, {
    timeoutMs: request.timeoutMs,
    signal: request.signal,
  });
  if (res.aborted) {
    throw new CloudDelegateError("ABORTED", "Run wait cancelled by caller signal.");
  }
  const detail = res.stderr.trim() || `exit code ${res.exitCode}`;
  const response = parseIncludedResponse(res.stdout);
  if (response === undefined || response.status >= HTTP_STATUS_INTERNAL_SERVER_ERROR) {
    return { kind: "failed", detail };
  }
  if (response.status === HTTP_STATUS_NOT_MODIFIED) return { kind: "unchanged" };
  const limited = readLimit(response, request.nowMs);
  if (limited !== undefined) return limited;
  if (response.status !== HTTP_STATUS_OK) throw formatGhFailure(args, detail);
  if (res.exitCode !== 0) return { kind: "failed", detail };

  const run = parseJsonObject(response.body, "run metadata");
  return {
    kind: "changed",
    run: toRunSummary(run, request.runId),
    etag: response.headers.get("etag"),
    prNumber: firstPrNumber(run),
  };
}
