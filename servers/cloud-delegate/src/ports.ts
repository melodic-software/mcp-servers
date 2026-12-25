import { execFile as nodeExecFile } from "node:child_process";

const MAX_EXEC_BUFFER_BYTES = 16 * 1024 * 1024;
const EVENT_LISTEN_TIMEOUT_EXIT_CODE = 8;

interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly timedOut?: boolean | undefined;
}

export interface ExecPort {
  execFile(
    command: string,
    args: readonly string[],
    options: { readonly timeoutMs: number },
  ): Promise<ExecResult>;
}

interface DispatchWorkflowRequest {
  readonly repository: string;
  readonly workflow: string;
  readonly ref: string;
  readonly inputs: Readonly<Record<string, string>>;
}

export interface DispatchWorkflowResult {
  readonly workflowRunId?: number | undefined;
  readonly runUrl?: string | undefined;
  readonly htmlUrl?: string | undefined;
  readonly via: "github" | "console";
}

interface CreateIssueRequest {
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
}

export interface CreatedIssue {
  readonly number: number;
  readonly url: string;
}

export interface IssueStatusSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly labels: readonly string[];
  readonly subIssues: readonly {
    readonly number: number;
    readonly title: string;
    readonly state: string;
  }[];
}

export interface RunStatusSummary {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly htmlUrl: string;
  readonly jobs: readonly {
    readonly name: string;
    readonly status: string;
    readonly conclusion: string | null;
  }[];
}

export interface PrStatusSummary {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergeStateStatus: string;
  readonly url: string;
}

export interface ArtifactSummary {
  readonly kind: "issue" | "pr" | "run";
  readonly id: string;
  readonly name: string;
  readonly type?: string | undefined;
  readonly sizeInBytes?: number | undefined;
  readonly updatedAt?: string | undefined;
}

interface AwaitEventRequest {
  readonly resourceUrl: string;
  readonly events: readonly string[];
  readonly timeoutSeconds: number;
}

export interface AwaitEventResult {
  readonly timedOut: boolean;
  readonly event: unknown;
}

export interface GitHubPort {
  dispatchWorkflow(request: DispatchWorkflowRequest): Promise<DispatchWorkflowResult>;
  createIssue(request: CreateIssueRequest): Promise<CreatedIssue>;
  linkSubIssue(request: {
    readonly repository: string;
    readonly parentIssueNumber: number;
    readonly childIssueNumber: number;
  }): Promise<void>;
  addIssueLabels(request: {
    readonly repository: string;
    readonly issueNumber: number;
    readonly labels: readonly string[];
  }): Promise<void>;
  getIssueStatus(request: {
    readonly repository: string;
    readonly issueNumber: number;
  }): Promise<IssueStatusSummary>;
  getRunStatus(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<RunStatusSummary>;
  getPrStatus(request: {
    readonly repository: string;
    readonly prNumber: number;
  }): Promise<PrStatusSummary>;
  listIssueArtifacts(request: {
    readonly repository: string;
    readonly issueNumber: number;
  }): Promise<readonly ArtifactSummary[]>;
  viewIssueArtifact(request: {
    readonly repository: string;
    readonly issueNumber: number;
    readonly artifactNumber: number;
  }): Promise<string>;
  listPrArtifacts(request: {
    readonly repository: string;
    readonly prNumber: number;
  }): Promise<readonly ArtifactSummary[]>;
  viewPrArtifact(request: {
    readonly repository: string;
    readonly prNumber: number;
    readonly artifactNumber: number;
  }): Promise<string>;
  listRunArtifacts(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly ArtifactSummary[]>;
  awaitEvent(request: AwaitEventRequest): Promise<AwaitEventResult>;
  watchRun(request: {
    readonly repository: string;
    readonly runId: number;
    readonly timeoutSeconds: number;
  }): Promise<AwaitEventResult>;
  cancelRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
  deleteRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
}

export interface ConsolePort {
  dispatchWorkflow(request: DispatchWorkflowRequest): Promise<DispatchWorkflowResult>;
  cancelRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
  deleteRun(request: { readonly repository: string; readonly runId: number }): Promise<void>;
  listRunArtifacts(request: {
    readonly repository: string;
    readonly runId: number;
  }): Promise<readonly ArtifactSummary[]>;
  fetchRunArtifactText(request: {
    readonly repository: string;
    readonly runId: number;
    readonly artifactId: number;
    readonly entry?: string | undefined;
  }): Promise<string>;
  awaitConsoleEvent(request: {
    readonly repository: string;
    readonly kind: "issue" | "pr" | "run";
    readonly id: number;
    readonly timeoutSeconds: number;
  }): Promise<AwaitEventResult>;
}

const nodeExecPort: ExecPort = {
  execFile(command, args, options) {
    return new Promise((resolve) => {
      nodeExecFile(
        command,
        [...args],
        {
          timeout: options.timeoutMs,
          maxBuffer: MAX_EXEC_BUFFER_BYTES,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ stdout, stderr, exitCode: 0, timedOut: false });
            return;
          }
          const code = typeof error.code === "number" ? error.code : 1;
          resolve({
            stdout: stdout ?? "",
            stderr: stderr || error.message,
            exitCode: code,
            timedOut: Boolean(error.killed),
          });
        },
      );
    });
  },
};

function splitRepo(repository: string): { readonly owner: string; readonly name: string } {
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash === repository.length - 1) {
    throw new Error(`Invalid repository "${repository}".`);
  }
  return { owner: repository.slice(0, slash), name: repository.slice(slash + 1) };
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object from ${label}.`);
  }
  return parsed as Record<string, unknown>;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function createGhGitHubPort(options: {
  readonly exec?: ExecPort | undefined;
  readonly ghCommand?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}): GitHubPort {
  const exec = options.exec ?? nodeExecPort;
  const gh = options.ghCommand ?? "gh";
  const timeoutMs = options.defaultTimeoutMs ?? 30_000;

  function formatGhFailure(args: readonly string[], detail: string): Error {
    const lower = detail.toLowerCase();
    if (args[0] === "pr-artifact" && lower.includes("unknown command")) {
      return new Error(
        `gh pr-artifact is unavailable (${detail}). Install the github/gh-pr-artifact extension (gh extension install github/gh-pr-artifact).`,
      );
    }
    if (args[0] === "event" && lower.includes("unknown command")) {
      return new Error(
        `gh event listen is unavailable (${detail}). Enable GitHub CLI event subscriptions preview or configure loopback consoleUrl for SSE /api/events.`,
      );
    }
    if (args[0] === "issue" && args[1] === "artifact" && lower.includes("unknown command")) {
      return new Error(
        `gh issue artifact is unavailable (${detail}). Upgrade to a GitHub CLI build with Issue Artifacts support.`,
      );
    }
    return new Error(`gh ${args[0] ?? ""} failed: ${detail}`);
  }

  async function runGh(args: readonly string[], overrideTimeoutMs?: number): Promise<string> {
    const res = await exec.execFile(gh, args, { timeoutMs: overrideTimeoutMs ?? timeoutMs });
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      throw formatGhFailure(args, detail);
    }
    return res.stdout;
  }

  async function resolveIssueNodeId(repository: string, issueNumber: number): Promise<string> {
    const { owner, name } = splitRepo(repository);
    const query =
      "query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){issue(number:$num){id}}}";
    const out = await runGh([
      "api",
      "graphql",
      "-f",
      `query=${query}`,
      "-f",
      `owner=${owner}`,
      "-f",
      `name=${name}`,
      "-F",
      `num=${issueNumber}`,
    ]);
    const doc = parseJsonObject(out, "graphql issue id");
    const data = doc.data as Record<string, unknown> | undefined;
    const repo = data?.repository as Record<string, unknown> | undefined;
    const issue = repo?.issue as Record<string, unknown> | undefined;
    const id = asString(issue?.id);
    if (id === "") {
      throw new Error(`Could not resolve GraphQL node ID for ${repository}#${issueNumber}.`);
    }
    return id;
  }

  return {
    async dispatchWorkflow(request) {
      const args: string[] = [
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/actions/workflows/${encodeURIComponent(request.workflow)}/dispatches`,
        "-f",
        `ref=${request.ref}`,
        "-F",
        "return_run_details=true",
      ];
      for (const [key, value] of Object.entries(request.inputs)) {
        args.push("-f", `inputs[${key}]=${value}`);
      }
      const out = await runGh(args);
      if (out.trim() === "") {
        return { via: "github" };
      }
      const doc = parseJsonObject(out, "workflow dispatch");
      return {
        workflowRunId: asNumber(doc.workflow_run_id),
        runUrl: asString(doc.run_url) || undefined,
        htmlUrl: asString(doc.html_url) || undefined,
        via: "github",
      };
    },

    async createIssue(request) {
      const args: string[] = [
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/issues`,
        "-f",
        `title=${request.title}`,
        "-f",
        `body=${request.body}`,
      ];
      for (const label of request.labels) {
        args.push("-f", `labels[]=${label}`);
      }
      const out = await runGh(args);
      const doc = parseJsonObject(out, "create issue");
      const number = asNumber(doc.number);
      const url = asString(doc.html_url);
      if (number === undefined || url === "") {
        throw new Error("GitHub create issue response missing number or html_url.");
      }
      return { number, url };
    },

    async linkSubIssue(request) {
      const [parentId, childId] = await Promise.all([
        resolveIssueNodeId(request.repository, request.parentIssueNumber),
        resolveIssueNodeId(request.repository, request.childIssueNumber),
      ]);
      const mutation =
        "mutation($parentId:ID!,$childId:ID!){addSubIssue(input:{issueId:$parentId,subIssueId:$childId}){subIssue{number}}}";
      await runGh([
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: sub_issues",
        "-f",
        `query=${mutation}`,
        "-f",
        `parentId=${parentId}`,
        "-f",
        `childId=${childId}`,
      ]);
    },

    async addIssueLabels(request) {
      if (request.labels.length === 0) return;
      const args: string[] = [
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/issues/${request.issueNumber}/labels`,
      ];
      for (const label of request.labels) {
        args.push("-f", `labels[]=${label}`);
      }
      await runGh(args);
    },

    async getIssueStatus(request) {
      const { owner, name } = splitRepo(request.repository);
      const query =
        "query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){issue(number:$num){number title state url labels(first:30){nodes{name}} subIssues(first:50){nodes{number title state}}}}}";
      const out = await runGh([
        "api",
        "graphql",
        "-H",
        "GraphQL-Features: sub_issues",
        "-f",
        `query=${query}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `num=${request.issueNumber}`,
      ]);
      const doc = parseJsonObject(out, "issue status");
      const issue = (
        (doc.data as Record<string, unknown> | undefined)?.repository as
          | Record<string, unknown>
          | undefined
      )?.issue as Record<string, unknown> | undefined;
      if (!issue) {
        throw new Error(`Issue ${request.repository}#${request.issueNumber} not found.`);
      }
      const labelNodes =
        ((issue.labels as Record<string, unknown> | undefined)?.nodes as
          | readonly Record<string, unknown>[]
          | undefined) ?? [];
      const subNodes =
        ((issue.subIssues as Record<string, unknown> | undefined)?.nodes as
          | readonly Record<string, unknown>[]
          | undefined) ?? [];
      return {
        number: asNumber(issue.number) ?? request.issueNumber,
        title: asString(issue.title),
        state: asString(issue.state),
        url: asString(issue.url),
        labels: labelNodes.map((n) => asString(n.name)).filter((n) => n !== ""),
        subIssues: subNodes.map((n) => ({
          number: asNumber(n.number) ?? 0,
          title: asString(n.title),
          state: asString(n.state),
        })),
      };
    },

    async getRunStatus(request) {
      const [runRaw, jobsRaw] = await Promise.all([
        runGh(["api", `/repos/${request.repository}/actions/runs/${request.runId}`]),
        runGh(["api", `/repos/${request.repository}/actions/runs/${request.runId}/jobs`]),
      ]);
      const runDoc = parseJsonObject(runRaw, "run status");
      const jobsDoc = parseJsonObject(jobsRaw, "run jobs");
      const rawJobs = Array.isArray(jobsDoc.jobs)
        ? (jobsDoc.jobs as readonly Record<string, unknown>[])
        : [];
      return {
        id: asNumber(runDoc.id) ?? request.runId,
        name: asString(runDoc.name),
        status: asString(runDoc.status),
        conclusion: typeof runDoc.conclusion === "string" ? runDoc.conclusion : null,
        htmlUrl: asString(runDoc.html_url),
        jobs: rawJobs.map((j) => ({
          name: asString(j.name),
          status: asString(j.status),
          conclusion: typeof j.conclusion === "string" ? j.conclusion : null,
        })),
      };
    },

    async getPrStatus(request) {
      const out = await runGh([
        "pr",
        "view",
        String(request.prNumber),
        "-R",
        request.repository,
        "--json",
        "number,title,state,isDraft,mergeStateStatus,url",
      ]);
      const doc = parseJsonObject(out, "pr status");
      return {
        number: asNumber(doc.number) ?? request.prNumber,
        title: asString(doc.title),
        state: asString(doc.state),
        isDraft: Boolean(doc.isDraft),
        mergeStateStatus: asString(doc.mergeStateStatus),
        url: asString(doc.url),
      };
    },

    async listIssueArtifacts(request) {
      const out = await runGh([
        "issue",
        "artifact",
        "list",
        String(request.issueNumber),
        "-R",
        request.repository,
        "--json",
        "number,name,type,updatedAt",
      ]);
      const arr: unknown = JSON.parse(out);
      if (!Array.isArray(arr)) return [];
      return arr.map((item) => {
        const rec = item as Record<string, unknown>;
        return {
          kind: "issue" as const,
          id: String(rec.number ?? ""),
          name: asString(rec.name),
          type: asString(rec.type) || undefined,
          updatedAt: asString(rec.updatedAt) || undefined,
        };
      });
    },

    async viewIssueArtifact(request) {
      return runGh([
        "issue",
        "artifact",
        "view",
        String(request.issueNumber),
        String(request.artifactNumber),
        "-R",
        request.repository,
      ]);
    },

    async listPrArtifacts(request) {
      const out = await runGh([
        "pr-artifact",
        "list",
        String(request.prNumber),
        "-R",
        request.repository,
        "--commit",
        "all",
        "--json",
        "number,name,type",
      ]);
      const arr: unknown = JSON.parse(out);
      if (!Array.isArray(arr)) return [];
      return arr.map((item) => {
        const rec = item as Record<string, unknown>;
        return {
          kind: "pr" as const,
          id: String(rec.number ?? ""),
          name: asString(rec.name),
          type: asString(rec.type) || undefined,
        };
      });
    },

    async viewPrArtifact(request) {
      return runGh([
        "pr-artifact",
        "view",
        String(request.prNumber),
        String(request.artifactNumber),
        "-R",
        request.repository,
      ]);
    },

    async listRunArtifacts(request) {
      const out = await runGh([
        "api",
        `/repos/${request.repository}/actions/runs/${request.runId}/artifacts`,
      ]);
      const doc = parseJsonObject(out, "run artifacts");
      const raw = Array.isArray(doc.artifacts)
        ? (doc.artifacts as readonly Record<string, unknown>[])
        : [];
      return raw.map((a) => ({
        kind: "run" as const,
        id: String(a.id ?? ""),
        name: asString(a.name),
        sizeInBytes: asNumber(a.size_in_bytes),
        updatedAt: asString(a.updated_at) || undefined,
      }));
    },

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
      const execTimeoutMs = Math.max((request.timeoutSeconds + 15) * 1000, timeoutMs);
      const res = await exec.execFile(gh, args, { timeoutMs: execTimeoutMs });
      if (res.exitCode === EVENT_LISTEN_TIMEOUT_EXIT_CODE) {
        return { timedOut: true, event: null };
      }
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw formatGhFailure(args, detail);
      }
      const jsonLine = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      return {
        timedOut: false,
        event: jsonLine === undefined ? null : JSON.parse(jsonLine),
      };
    },

    async watchRun(request) {
      const res = await exec.execFile(
        gh,
        ["run", "watch", String(request.runId), "-R", request.repository, "--compact"],
        { timeoutMs: request.timeoutSeconds * 1000 },
      );
      if (res.timedOut || (res.exitCode !== 0 && res.stderr.toLowerCase().includes("timed out"))) {
        return { timedOut: true, event: null };
      }
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw new Error(`gh run watch failed: ${detail}`);
      }
      return {
        timedOut: false,
        event: { source: "gh-run-watch", runId: request.runId },
      };
    },

    async cancelRun(request) {
      await runGh([
        "api",
        "-X",
        "POST",
        `/repos/${request.repository}/actions/runs/${request.runId}/cancel`,
      ]);
    },

    async deleteRun(request) {
      await runGh([
        "api",
        "-X",
        "DELETE",
        `/repos/${request.repository}/actions/runs/${request.runId}`,
      ]);
    },
  };
}

export type FetchPort = (url: string, init?: RequestInit) => Promise<Response>;

export function createHttpConsolePort(options: {
  readonly baseUrl: string;
  readonly fetchImpl?: FetchPort | undefined;
}): ConsolePort {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchFn: FetchPort = options.fetchImpl ?? fetch;

  async function fetchCsrfToken(): Promise<string> {
    const res = await fetchFn(`${baseUrl}/api/session`);
    if (!res.ok) {
      throw new Error(`Console /api/session failed with HTTP ${res.status}.`);
    }
    const doc = (await res.json()) as Record<string, unknown>;
    const token = asString(doc.csrfToken);
    if (token === "") {
      throw new Error("Console /api/session did not return csrfToken.");
    }
    return token;
  }

  return {
    async dispatchWorkflow(request) {
      const token = await fetchCsrfToken();
      const res = await fetchFn(`${baseUrl}/api/hil/dispatch`, {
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
        throw new Error(`Console dispatch failed with HTTP ${res.status}: ${await res.text()}`);
      }
      const doc = (await res.json()) as Record<string, unknown>;
      return {
        workflowRunId: asNumber(doc.workflowRunId),
        runUrl: asString(doc.runUrl) || undefined,
        htmlUrl: asString(doc.htmlUrl) || undefined,
        via: "console",
      };
    },

    async cancelRun(request) {
      const token = await fetchCsrfToken();
      const res = await fetchFn(`${baseUrl}/api/hil/cancel-run`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseUrl,
          "x-console-token": token,
        },
        body: JSON.stringify({ repository: request.repository, runId: request.runId }),
      });
      if (!res.ok) {
        throw new Error(`Console cancel-run failed with HTTP ${res.status}: ${await res.text()}`);
      }
    },

    async deleteRun(request) {
      const token = await fetchCsrfToken();
      const res = await fetchFn(`${baseUrl}/api/hil/runs/${request.repository}/${request.runId}`, {
        method: "DELETE",
        headers: { origin: baseUrl, "x-console-token": token },
      });
      if (!res.ok) {
        throw new Error(`Console delete run failed with HTTP ${res.status}: ${await res.text()}`);
      }
    },

    async listRunArtifacts(request) {
      const token = await fetchCsrfToken();
      const res = await fetchFn(
        `${baseUrl}/api/runs/${request.repository}/${request.runId}/artifacts`,
        {
          headers: { "x-console-token": token },
        },
      );
      if (!res.ok) {
        throw new Error(`Console list artifacts failed with HTTP ${res.status}.`);
      }
      const doc = (await res.json()) as Record<string, unknown>;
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
      const res = await fetchFn(
        `${baseUrl}/api/runs/${request.repository}/${request.runId}/artifacts/${request.artifactId}/media${query}`,
        {
          headers: { "x-console-token": token },
        },
      );
      if (!res.ok) {
        throw new Error(`Console artifact media failed with HTTP ${res.status}.`);
      }
      return res.text();
    },

    async awaitConsoleEvent(request) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutSeconds * 1000);
      try {
        const res = await fetchFn(`${baseUrl}/api/events`, {
          headers: { accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok || res.body === null) {
          throw new Error(`Console /api/events failed with HTTP ${res.status}.`);
        }
        const matched = await readFirstMatchingSseEvent(res.body, request);
        return matched === undefined
          ? { timedOut: true, event: null }
          : { timedOut: false, event: matched };
      } catch (error) {
        if (controller.signal.aborted) {
          return { timedOut: true, event: null };
        }
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

const KIND_SPECIFIC_ID_KEYS: Readonly<Record<"issue" | "pr" | "run", readonly string[]>> =
  Object.freeze({
    issue: ["issueNumber"],
    pr: ["prNumber", "pullNumber"],
    run: ["runId", "workflowRunId"],
  });

const KIND_ALIASES: Readonly<Record<"issue" | "pr" | "run", ReadonlySet<string>>> = Object.freeze({
  issue: new Set(["issue"]),
  pr: new Set(["pr", "pull_request", "pull-request"]),
  run: new Set(["run", "workflow_run", "workflow-run"]),
});

function extractNumericId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return undefined;
}

function resolveRecordKind(record: Record<string, unknown>): string {
  return (asString(record.targetKind) || asString(record.entityKind) || asString(record.kind) || "")
    .trim()
    .toLowerCase();
}

function recordMatchesTarget(
  record: Record<string, unknown>,
  request: {
    readonly repository: string;
    readonly kind: "issue" | "pr" | "run";
    readonly id: number;
  },
  inheritedRepo: string,
): boolean {
  const localRepo = asString(record.repository).toLowerCase();
  const effectiveRepo = localRepo || inheritedRepo;
  if (effectiveRepo !== request.repository.toLowerCase()) return false;

  for (const key of KIND_SPECIFIC_ID_KEYS[request.kind]) {
    if (extractNumericId(record[key]) === request.id) return true;
  }

  const recordKind = resolveRecordKind(record);
  if (KIND_ALIASES[request.kind].has(recordKind)) {
    return (
      extractNumericId(record.id) === request.id ||
      extractNumericId(record.entityId) === request.id ||
      extractNumericId(record.targetNumber) === request.id
    );
  }
  return false;
}

function matchesConsoleEvent(
  payload: unknown,
  request: {
    readonly repository: string;
    readonly kind: "issue" | "pr" | "run";
    readonly id: number;
  },
): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const record = payload as Record<string, unknown>;
  const outerRepo = asString(record.repository).toLowerCase();
  if (outerRepo !== "" && outerRepo !== request.repository.toLowerCase()) return false;
  if (recordMatchesTarget(record, request, outerRepo)) return true;

  for (const nested of [record.data, record.target]) {
    if (
      typeof nested === "object" &&
      nested !== null &&
      recordMatchesTarget(nested as Record<string, unknown>, request, outerRepo)
    ) {
      return true;
    }
  }
  return false;
}

async function readFirstMatchingSseEvent(
  body: ReadableStream<Uint8Array>,
  request: {
    readonly repository: string;
    readonly kind: "issue" | "pr" | "run";
    readonly id: number;
  },
): Promise<unknown | undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return undefined;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = extractMatchingSseData(buffer, request);
      buffer = parsed.remaining;
      if (parsed.matched !== undefined) return parsed.matched;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function parseJsonSafe(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractMatchingSseData(
  buffer: string,
  request: {
    readonly repository: string;
    readonly kind: "issue" | "pr" | "run";
    readonly id: number;
  },
): { readonly matched: unknown | undefined; readonly remaining: string } {
  const lines = buffer.split(/\r?\n/);
  const remaining = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (raw === "") continue;
    const decoded = parseJsonSafe(raw);
    if (decoded !== undefined && matchesConsoleEvent(decoded, request)) {
      return { matched: decoded, remaining };
    }
  }
  return { matched: undefined, remaining };
}
