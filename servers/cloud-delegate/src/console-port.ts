import { DEFAULT_TIMEOUT_MS } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import type { ConsolePort, FetchPort } from "./port-types.ts";
import { readFirstMatchingSseEvent } from "./sse-client.ts";

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) return false;
  const name = String((error as { name?: unknown }).name);
  return name === "TimeoutError" || name === "AbortError";
}

function createConsoleTimeoutError(
  endpoint: string,
  timeoutMs: number,
  mutating: boolean,
  unreachable = false,
): CloudDelegateError {
  const hint = mutating
    ? "This mutating request may already have taken effect; check run status before retrying."
    : "Verify the local console is responsive or raise defaultTimeoutMs in config.";
  return new CloudDelegateError(
    "UPSTREAM_FAILED",
    `Console request to ${endpoint} timed out after ${timeoutMs}ms.`,
    hint,
    { unreachable },
  );
}

async function parseResponseJson(
  res: Response,
  endpoint: string,
  timeoutMs: number,
  mutating: boolean,
): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw createConsoleTimeoutError(endpoint, timeoutMs, mutating);
    }
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Console ${endpoint} response does not parse as JSON.`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Expected JSON object from console ${endpoint}.`,
    );
  }
  return parsed as Record<string, unknown>;
}

async function readResponseText(
  res: Response,
  endpoint: string,
  timeoutMs: number,
  mutating: boolean,
): Promise<string> {
  try {
    return await res.text();
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw createConsoleTimeoutError(endpoint, timeoutMs, mutating);
    }
    throw error;
  }
}

function combineAbortSignals(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
): {
  readonly controller: AbortController;
  readonly cleanup: () => void;
  readonly wasTimedOut: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onCallerAbort = () => {
    controller.abort();
  };
  if (callerSignal?.aborted) {
    controller.abort();
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  return {
    controller,
    wasTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

/**
 * Optional loopback HTTP/SSE adapter implementing {@link ConsolePort}.
 * Uses `/api/session` CSRF negotiation for `/api/hil/*` and `/api/runs/*` requests,
 * and `/api/events` (`text/event-stream`) for event-driven waits.
 */
export function createHttpConsolePort(options: {
  readonly baseUrl: string;
  readonly fetchImpl?: FetchPort | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}): ConsolePort {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: FetchPort = options.fetchImpl ?? fetch;
  const requestTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function fetchWithTimeout(
    endpoint: string,
    init: RequestInit = {},
    mutating = false,
  ): Promise<Response> {
    try {
      return await fetchFn(`${baseUrl}${endpoint}`, {
        ...init,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      if (isTimeoutOrAbortError(error)) {
        throw createConsoleTimeoutError(endpoint, requestTimeoutMs, mutating, !mutating);
      }
      throw error;
    }
  }

  async function fetchCsrfToken(): Promise<string> {
    const endpoint = "/api/session";
    const res = await fetchWithTimeout(endpoint);
    if (!res.ok) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Console /api/session failed with HTTP ${res.status}.`,
        `Verify the local console is running at ${baseUrl}.`,
      );
    }
    const doc = await parseResponseJson(res, endpoint, requestTimeoutMs, false);
    const token = asString(doc.csrfToken);
    if (token === "") {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        "Console /api/session did not return csrfToken.",
        `Check console version and loopback config at ${baseUrl}.`,
      );
    }
    return token;
  }

  return {
    async dispatchWorkflow(request) {
      const token = await fetchCsrfToken();
      const endpoint = "/api/hil/dispatch";
      const res = await fetchWithTimeout(
        endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseUrl,
            "x-console-token": token,
          },
          body: JSON.stringify({
            repository: request.repository,
            workflow: request.workflow,
            ref: request.ref,
            inputs: request.inputs,
          }),
        },
        true,
      );
      if (!res.ok) {
        const body = await readResponseText(res, endpoint, requestTimeoutMs, true);
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console dispatch failed with HTTP ${res.status}: ${body}`,
        );
      }
      const doc = await parseResponseJson(res, endpoint, requestTimeoutMs, true);
      return {
        workflowRunId: asNumber(doc.workflowRunId),
        runUrl: asString(doc.runUrl) || undefined,
        htmlUrl: asString(doc.htmlUrl) || undefined,
        via: "console",
      };
    },

    async cancelRun(request) {
      const token = await fetchCsrfToken();
      const endpoint = "/api/hil/cancel-run";
      const res = await fetchWithTimeout(
        endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseUrl,
            "x-console-token": token,
          },
          body: JSON.stringify({ repository: request.repository, runId: request.runId }),
        },
        true,
      );
      if (!res.ok) {
        const body = await readResponseText(res, endpoint, requestTimeoutMs, true);
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console cancel-run failed with HTTP ${res.status}: ${body}`,
        );
      }
    },

    async deleteRun(request) {
      const token = await fetchCsrfToken();
      const endpoint = `/api/hil/runs/${request.repository}/${request.runId}`;
      const res = await fetchWithTimeout(
        endpoint,
        {
          method: "DELETE",
          headers: { origin: baseUrl, "x-console-token": token },
        },
        true,
      );
      if (!res.ok) {
        const body = await readResponseText(res, endpoint, requestTimeoutMs, true);
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console delete run failed with HTTP ${res.status}: ${body}`,
        );
      }
    },

    async listRunArtifacts(request) {
      const token = await fetchCsrfToken();
      const endpoint = `/api/runs/${request.repository}/${request.runId}/artifacts`;
      const res = await fetchWithTimeout(endpoint, {
        headers: { "x-console-token": token },
      });
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console list artifacts failed with HTTP ${res.status}.`,
        );
      }
      const doc = await parseResponseJson(res, endpoint, requestTimeoutMs, false);
      const raw = Array.isArray(doc.artifacts)
        ? (doc.artifacts as readonly Record<string, unknown>[])
        : [];
      return raw.map((a) => ({
        kind: "run" as const,
        id: String(a.id ?? ""),
        name: asString(a.name),
        sizeInBytes: asNumber(a.sizeInBytes),
        updatedAt: asString(a.updatedAt) || undefined,
      }));
    },

    async fetchRunArtifactText(request) {
      const token = await fetchCsrfToken();
      const query =
        request.entry !== undefined && request.entry !== ""
          ? `?entry=${encodeURIComponent(request.entry)}`
          : "";
      const endpoint = `/api/runs/${request.repository}/${request.runId}/artifacts/${request.artifactId}/media${query}`;
      const res = await fetchWithTimeout(endpoint, {
        headers: { "x-console-token": token },
      });
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console artifact media failed with HTTP ${res.status}.`,
        );
      }
      return readResponseText(res, endpoint, requestTimeoutMs, false);
    },

    async awaitConsoleEvent(request) {
      const { controller, cleanup, wasTimedOut } = combineAbortSignals(
        request.timeoutSeconds * 1000,
        request.signal,
      );
      try {
        const res = await fetchFn(`${baseUrl}/api/events`, {
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok || res.body === null) {
          throw new CloudDelegateError(
            "UPSTREAM_FAILED",
            `Console /api/events failed with HTTP ${res.status}.`,
          );
        }
        const matched = await readFirstMatchingSseEvent(res.body, request);
        return matched === undefined
          ? { timedOut: true, event: null }
          : { timedOut: false, event: matched };
      } catch (error) {
        if (request.signal?.aborted) {
          throw new CloudDelegateError("ABORTED", "Event wait cancelled by caller signal.");
        }
        if (wasTimedOut()) {
          return { timedOut: true, event: null };
        }
        throw error;
      } finally {
        cleanup();
      }
    },
  };
}
