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

async function parseResponseJson(res: Response, label: string): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Malformed JSON from console ${label}: ${detail}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CloudDelegateError("UPSTREAM_FAILED", `Expected JSON object from console ${label}.`);
  }
  return parsed as Record<string, unknown>;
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

  async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
    return fetchFn(url, {
      ...init,
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  }

  async function fetchCsrfToken(): Promise<string> {
    const res = await fetchWithTimeout(`${baseUrl}/api/session`);
    if (!res.ok) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Console /api/session failed with HTTP ${res.status}.`,
        `Verify the local console is running at ${baseUrl}.`,
      );
    }
    const doc = await parseResponseJson(res, "/api/session");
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
      const res = await fetchWithTimeout(`${baseUrl}/api/hil/dispatch`, {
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
      });
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console dispatch failed with HTTP ${res.status}: ${await res.text()}`,
        );
      }
      const doc = await parseResponseJson(res, "/api/hil/dispatch");
      return {
        workflowRunId: asNumber(doc.workflowRunId),
        runUrl: asString(doc.runUrl) || undefined,
        htmlUrl: asString(doc.htmlUrl) || undefined,
        via: "console",
      };
    },

    async cancelRun(request) {
      const token = await fetchCsrfToken();
      const res = await fetchWithTimeout(`${baseUrl}/api/hil/cancel-run`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          "x-console-token": token,
        },
        body: JSON.stringify({ repository: request.repository, runId: request.runId }),
      });
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console cancel-run failed with HTTP ${res.status}: ${await res.text()}`,
        );
      }
    },

    async deleteRun(request) {
      const token = await fetchCsrfToken();
      const res = await fetchWithTimeout(
        `${baseUrl}/api/hil/runs/${request.repository}/${request.runId}`,
        {
          method: "DELETE",
          headers: { origin: baseUrl, "x-console-token": token },
        },
      );
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console delete run failed with HTTP ${res.status}: ${await res.text()}`,
        );
      }
    },

    async listRunArtifacts(request) {
      const token = await fetchCsrfToken();
      const res = await fetchWithTimeout(
        `${baseUrl}/api/runs/${request.repository}/${request.runId}/artifacts`,
        {
          headers: { "x-console-token": token },
        },
      );
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console list artifacts failed with HTTP ${res.status}.`,
        );
      }
      const doc = await parseResponseJson(res, "/api/runs/.../artifacts");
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
      const res = await fetchWithTimeout(
        `${baseUrl}/api/runs/${request.repository}/${request.runId}/artifacts/${request.artifactId}/media${query}`,
        {
          headers: { "x-console-token": token },
        },
      );
      if (!res.ok) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Console artifact media failed with HTTP ${res.status}.`,
        );
      }
      return res.text();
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
