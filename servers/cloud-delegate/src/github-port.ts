import { type ExecFileException, execFile as nodeExecFile } from "node:child_process";

import {
  MAX_ARTIFACT_ZIP_BYTES,
  normalizeSafeZipEntryPath,
  readRunArtifactPayloadText,
} from "./artifact-zip.ts";
import { CloudDelegateError } from "./errors.ts";
import type { ArtifactSummary, AwaitEventResult, ExecPort, GitHubPort } from "./port-types.ts";

const MAX_EXEC_BUFFER_BYTES = 16 * 1024 * 1024;
const EVENT_LISTEN_TIMEOUT_EXIT_CODE = 8;
const PR_CHECK_SUITE_EVENT = "com.github.pull_request.check_suite.status.changed.v1";

function toBinaryExecResult(
  error: ExecFileException | null,
  stdout: Buffer | string | null | undefined,
  stderr: Buffer | string | null | undefined,
  signal: AbortSignal | undefined,
) {
  const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
  const errStr = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : (stderr ?? "");
  if (error === null) {
    return { stdout: outBuf, stderr: errStr, exitCode: 0, timedOut: false, aborted: false };
  }
  const aborted = Boolean(signal?.aborted || error.name === "AbortError");
  const code = typeof error.code === "number" ? error.code : aborted ? 130 : 1;
  return {
    stdout: outBuf,
    stderr: errStr || error.message,
    exitCode: code,
    timedOut: !aborted && Boolean(error.killed),
    aborted,
  };
}

const nodeExecPort: ExecPort = {
  execFile(command, args, options) {
    return new Promise((resolve) => {
      if (options.signal?.aborted) {
        resolve({ stdout: "", stderr: "Aborted", exitCode: 130, aborted: true, timedOut: false });
        return;
      }
      nodeExecFile(
        command,
        [...args],
        {
          timeout: options.timeoutMs,
          maxBuffer: MAX_EXEC_BUFFER_BYTES,
          windowsHide: true,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve({ stdout, stderr, exitCode: 0, timedOut: false, aborted: false });
            return;
          }
          const aborted = Boolean(options.signal?.aborted || error.name === "AbortError");
          const code = typeof error.code === "number" ? error.code : aborted ? 130 : 1;
          resolve({
            stdout: stdout ?? "",
            stderr: stderr || error.message,
            exitCode: code,
            timedOut: !aborted && Boolean(error.killed),
            aborted,
          });
        },
      );
    });
  },
  execFileBuffer(command, args, options) {
    return new Promise((resolve) => {
      if (options.signal?.aborted) {
        resolve({
          stdout: Buffer.alloc(0),
          stderr: "Aborted",
          exitCode: 130,
          aborted: true,
          timedOut: false,
        });
        return;
      }
      nodeExecFile(
        command,
        [...args],
        {
          encoding: "buffer",
          timeout: options.timeoutMs,
          maxBuffer: options.maxBufferBytes ?? MAX_ARTIFACT_ZIP_BYTES + 65_536,
          windowsHide: true,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        (error, stdout, stderr) => {
          resolve(toBinaryExecResult(error, stdout, stderr, options.signal));
        },
      );
    });
  },
};

function splitRepo(repository: string): { readonly owner: string; readonly name: string } {
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash === repository.length - 1) {
    throw new CloudDelegateError("USAGE", `Invalid repository "${repository}".`);
  }
  return { owner: repository.slice(0, slash), name: repository.slice(slash + 1) };
}

function parseExternalJson(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Malformed JSON from ${label}: response does not parse as JSON.`,
      "Check GitHub CLI output and authentication status.",
    );
  }
}

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  const parsed = parseExternalJson(raw, label);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CloudDelegateError("UPSTREAM_FAILED", `Expected JSON object from ${label}.`);
  }
  return parsed as Record<string, unknown>;
}

function parsePaginatedArray(raw: string, field: string): readonly Record<string, unknown>[] {
  const parsed = parseExternalJson(raw, `paginated ${field}`);
  const pages = Array.isArray(parsed) ? parsed : [parsed];
  const out: Record<string, unknown>[] = [];
  for (const page of pages) {
    if (typeof page !== "object" || page === null) continue;
    const items = (page as Record<string, unknown>)[field];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (typeof item === "object" && item !== null) {
        out.push(item as Record<string, unknown>);
      }
    }
  }
  return out;
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function formatGhFailure(args: readonly string[], detail: string): CloudDelegateError {
  const lower = detail.toLowerCase();
  if (args[0] === "pr-artifact" && lower.includes("unknown command")) {
    return new CloudDelegateError(
      "PRECONDITION_FAILED",
      `gh pr-artifact is unavailable (${detail}).`,
      "Install the github/gh-pr-artifact extension: gh extension install github/gh-pr-artifact",
    );
  }
  if (args[0] === "event" && lower.includes("unknown command")) {
    return new CloudDelegateError(
      "PRECONDITION_FAILED",
      `gh event listen is unavailable (${detail}).`,
      "Enable GitHub CLI event subscriptions preview or configure loopback consoleUrl for SSE /api/events.",
    );
  }
  if (args[0] === "issue" && args[1] === "artifact" && lower.includes("unknown command")) {
    return new CloudDelegateError(
      "PRECONDITION_FAILED",
      `gh issue artifact is unavailable (${detail}).`,
      "Upgrade to a GitHub CLI build with Issue Artifacts support.",
    );
  }
  return new CloudDelegateError("UPSTREAM_FAILED", `gh ${args[0] ?? ""} failed: ${detail}`);
}

export function createGhGitHubPort(options: {
  readonly exec?: ExecPort | undefined;
  readonly ghCommand?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}): GitHubPort {
  const exec = options.exec ?? nodeExecPort;
  const gh = options.ghCommand ?? "gh";
  const timeoutMs = options.defaultTimeoutMs ?? 30_000;

  async function runGh(
    args: readonly string[],
    opts?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<string> {
    const res = await exec.execFile(gh, args, {
      timeoutMs: opts?.timeoutMs ?? timeoutMs,
      signal: opts?.signal,
    });
    if (res.aborted) {
      throw new CloudDelegateError("ABORTED", `gh ${args[0] ?? ""} cancelled by caller signal.`);
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
      throw formatGhFailure(args, detail);
    }
    return res.stdout;
  }

  async function runGhBuffer(
    args: readonly string[],
    opts?: {
      readonly timeoutMs?: number | undefined;
      readonly maxBufferBytes?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<Buffer> {
    if (typeof exec.execFileBuffer !== "function") {
      throw new CloudDelegateError(
        "PRECONDITION_FAILED",
        "Binary execFileBuffer port is unavailable for downloading run artifacts.",
      );
    }
    const res = await exec.execFileBuffer(gh, args, {
      timeoutMs: opts?.timeoutMs ?? timeoutMs,
      maxBufferBytes: opts?.maxBufferBytes ?? MAX_ARTIFACT_ZIP_BYTES + 65_536,
      signal: opts?.signal,
    });
    if (res.aborted) {
      throw new CloudDelegateError("ABORTED", `gh ${args[0] ?? ""} cancelled by caller signal.`);
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim() || `exit code ${res.exitCode}`;
      throw formatGhFailure(args, detail);
    }
    return res.stdout;
  }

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

  async function fetchRunSnapshot(
    repository: string,
    runId: number,
    signal?: AbortSignal | undefined,
  ): Promise<{ readonly status: string; readonly prNumber?: number | undefined } | undefined> {
    if (signal?.aborted) {
      throw new CloudDelegateError("ABORTED", "Run wait cancelled by caller signal.");
    }
    try {
      const out = await runGh(["api", `/repos/${repository}/actions/runs/${runId}`], { signal });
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
    const execTimeoutMs = Math.max((options.remainingSec + 15) * 1000, timeoutMs);
    const eventRes = await exec.execFile(gh, eventArgs, {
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
    const jsonLine = eventRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith("{") && line.endsWith("}"));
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
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        `Could not resolve GraphQL node ID for ${repository}#${issueNumber}.`,
      );
    }
    return id;
  }

  return {
    async getRepositoryMetadata(request) {
      const { owner, name } = splitRepo(request.repository);
      const out = await runGh([
        "api",
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      ]);
      const doc = parseJsonObject(out, `repository metadata (${request.repository})`);
      const id = asNumber(doc.id);
      if (id === undefined || !Number.isSafeInteger(id) || id <= 0) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `GitHub repository metadata for "${request.repository}" returned no valid positive integer id.`,
        );
      }
      const fullName = asString(doc.full_name).trim();
      if (fullName !== "" && fullName.toLowerCase() !== request.repository.toLowerCase()) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Repository "${request.repository}" resolved to unexpected full_name "${fullName}".`,
          "Use the canonical owner/name slug for contextRepos.",
        );
      }
      const isPrivate = typeof doc.private === "boolean" ? doc.private : true;
      const rawVisibility = asString(doc.visibility).trim().toLowerCase();
      const visibility = rawVisibility === "" ? (isPrivate ? "private" : "public") : rawVisibility;
      return { id, visibility, isPrivate };
    },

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
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          "GitHub create issue response missing number or html_url.",
        );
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
        "query($owner:String!,$name:String!,$num:Int!){repository(owner:$owner,name:$name){issue(number:$num){number title state url labels(first:30){pageInfo{hasNextPage} nodes{name}} subIssues(first:50){pageInfo{hasNextPage} nodes{number title state}}}}}";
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
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Issue ${request.repository}#${request.issueNumber} not found.`,
        );
      }
      const labelsConn = issue.labels as Record<string, unknown> | undefined;
      const subsConn = issue.subIssues as Record<string, unknown> | undefined;
      const labelNodes =
        (labelsConn?.nodes as readonly Record<string, unknown>[] | undefined) ?? [];
      const subNodes = (subsConn?.nodes as readonly Record<string, unknown>[] | undefined) ?? [];
      return {
        number: asNumber(issue.number) ?? request.issueNumber,
        title: asString(issue.title),
        state: asString(issue.state),
        url: asString(issue.url),
        labels: labelNodes.map((n) => asString(n.name)).filter((n) => n !== ""),
        labelsTruncated: Boolean(
          (labelsConn?.pageInfo as Record<string, unknown> | undefined)?.hasNextPage,
        ),
        subIssues: subNodes.map((n) => ({
          number: asNumber(n.number) ?? 0,
          title: asString(n.title),
          state: asString(n.state),
        })),
        subIssuesTruncated: Boolean(
          (subsConn?.pageInfo as Record<string, unknown> | undefined)?.hasNextPage,
        ),
      };
    },

    async getRunStatus(request) {
      const [runRaw, jobsRaw] = await Promise.all([
        runGh(["api", `/repos/${request.repository}/actions/runs/${request.runId}`]),
        runGh([
          "api",
          "--paginate",
          "--slurp",
          `/repos/${request.repository}/actions/runs/${request.runId}/jobs?per_page=100`,
        ]),
      ]);
      const runDoc = parseJsonObject(runRaw, "run status");
      const rawJobs = parsePaginatedArray(jobsRaw, "jobs");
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
      const arr = parseExternalJson(out, "gh issue artifact list");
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
      const arr = parseExternalJson(out, "gh pr-artifact list");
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

    async listRunArtifacts(request): Promise<readonly ArtifactSummary[]> {
      const out = await runGh([
        "api",
        "--paginate",
        "--slurp",
        `/repos/${request.repository}/actions/runs/${request.runId}/artifacts?per_page=100`,
      ]);
      const raw = parsePaginatedArray(out, "artifacts");
      return raw.map((a) => ({
        kind: "run" as const,
        id: String(a.id ?? ""),
        name: asString(a.name),
        sizeInBytes: asNumber(a.size_in_bytes),
        updatedAt: asString(a.updated_at) || undefined,
      }));
    },

    async fetchRunArtifactText(request): Promise<string> {
      if (
        request.entry !== undefined &&
        request.entry.trim() !== "" &&
        normalizeSafeZipEntryPath(request.entry.trim()) === null
      ) {
        throw new CloudDelegateError(
          "USAGE",
          `Invalid artifact entry path "${request.entry}".`,
          "Entry paths must be relative POSIX paths without '..' segments or drive prefixes.",
        );
      }
      const listed = await runGh([
        "api",
        "--paginate",
        "--slurp",
        `/repos/${request.repository}/actions/runs/${request.runId}/artifacts?per_page=100`,
      ]);
      const artifacts = parsePaginatedArray(listed, "artifacts");
      const meta = artifacts.find((item) => asNumber(item.id) === request.artifactId);
      if (meta === undefined) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Artifact ${request.artifactId} was not found on workflow run ${request.runId} (${request.repository}).`,
        );
      }
      const sizeBytes = asNumber(meta.size_in_bytes);
      if (sizeBytes !== undefined && sizeBytes > MAX_ARTIFACT_ZIP_BYTES) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Artifact ${request.artifactId} size (${sizeBytes} bytes) exceeds download cap (${MAX_ARTIFACT_ZIP_BYTES} bytes).`,
          `Download locally via "gh run download ${request.runId} -R ${request.repository}".`,
        );
      }
      const zipBuffer = await runGhBuffer(
        ["api", `/repos/${request.repository}/actions/artifacts/${request.artifactId}/zip`],
        { maxBufferBytes: MAX_ARTIFACT_ZIP_BYTES + 65_536 },
      );
      return readRunArtifactPayloadText({
        bytes: new Uint8Array(zipBuffer.buffer, zipBuffer.byteOffset, zipBuffer.byteLength),
        artifactName: asString(meta.name),
        requestedEntry: request.entry,
      });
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
      const res = await exec.execFile(gh, args, {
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
      const jsonLine = res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.startsWith("{") && line.endsWith("}"));
      return {
        timedOut: false,
        event: jsonLine === undefined ? null : parseExternalJson(jsonLine, "gh event listen"),
      };
    },

    async watchRun(request) {
      const prEvent = await tryWaitRunViaPrEvent(request);
      if (prEvent !== undefined) return prEvent;

      const res = await exec.execFile(
        gh,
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
