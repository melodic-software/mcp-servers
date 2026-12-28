import { constants } from "node:http2";

import { DEFAULT_CONSOLE_PROBE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS } from "./config.ts";
import { CloudDelegateError, toUnsentError } from "./errors.ts";
import type { ConsolePort, FetchPort } from "./port-types.ts";

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isClientError(status: number): boolean {
  return (
    status >= constants.HTTP_STATUS_BAD_REQUEST &&
    status < constants.HTTP_STATUS_INTERNAL_SERVER_ERROR
  );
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
  timeoutSetting = "defaultTimeoutMs",
): CloudDelegateError {
  const hint = mutating
    ? "This mutating request may already have taken effect; check run status before retrying."
    : `Verify the local console is responsive or raise ${timeoutSetting} in config.`;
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
  timeoutSetting = "defaultTimeoutMs",
): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (error) {
    if (isTimeoutOrAbortError(error)) {
      throw createConsoleTimeoutError(endpoint, timeoutMs, mutating, !mutating, timeoutSetting);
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

/**
 * Optional loopback HTTP adapter implementing {@link ConsolePort}.
 * Uses `/api/session` CSRF negotiation for `/api/hil/*` and `/api/runs/*` requests.
 */
export function createHttpConsolePort(options: {
  readonly baseUrl: string;
  readonly fetchImpl?: FetchPort | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly probeTimeoutMs?: number | undefined;
}): ConsolePort {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: FetchPort = options.fetchImpl ?? fetch;
  const requestTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_CONSOLE_PROBE_TIMEOUT_MS;

  async function fetchWithTimeout(
    endpoint: string,
    init: RequestInit = {},
    mutating = false,
    timeoutMs = requestTimeoutMs,
    timeoutSetting = "defaultTimeoutMs",
  ): Promise<Response> {
    try {
      return await fetchFn(`${baseUrl}${endpoint}`, {
        ...init,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isTimeoutOrAbortError(error)) {
        throw createConsoleTimeoutError(endpoint, timeoutMs, mutating, !mutating, timeoutSetting);
      }
      throw error;
    }
  }

  async function fetchCsrfToken(): Promise<string> {
    const endpoint = "/api/session";
    const res = await fetchWithTimeout(
      endpoint,
      {},
      false,
      probeTimeoutMs,
      "consoleProbeTimeoutMs",
    );
    if (!res.ok) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Console /api/session failed with HTTP ${res.status}.`,
        `Verify the local console is running at ${baseUrl}.`,
      );
    }
    const doc = await parseResponseJson(
      res,
      endpoint,
      probeTimeoutMs,
      false,
      "consoleProbeTimeoutMs",
    );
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

  function fetchCsrfTokenForMutation(): Promise<string> {
    return fetchCsrfToken().catch((error: unknown) => {
      throw toUnsentError(error);
    });
  }

  return {
    async dispatchWorkflow(request) {
      const token = await fetchCsrfTokenForMutation();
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
          undefined,
          { noEffect: isClientError(res.status) },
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
      const token = await fetchCsrfTokenForMutation();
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
      const token = await fetchCsrfTokenForMutation();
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
  };
}
