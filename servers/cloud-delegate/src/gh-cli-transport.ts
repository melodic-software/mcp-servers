import { type ExecFileException, execFile as nodeExecFile } from "node:child_process";

import { MAX_ARTIFACT_ZIP_BYTES } from "./artifact-zip.ts";
import { CloudDelegateError } from "./errors.ts";
import type { ExecPort } from "./port-types.ts";

const MAX_EXEC_BUFFER_BYTES = 16 * 1024 * 1024;
const GH_AUTH_REQUIRED_EXIT_CODE = 4;
const GH_CLIENT_ERROR = /^gh: (?:.*\()?HTTP 4\d{2}\)?(?:\r?\n|$)/;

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

export const nodeExecPort: ExecPort = {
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
            notStarted: error.syscall?.startsWith("spawn"),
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

export function splitRepo(repository: string): { readonly owner: string; readonly name: string } {
  const slash = repository.indexOf("/");
  if (slash <= 0 || slash === repository.length - 1) {
    throw new CloudDelegateError("USAGE", `Invalid repository "${repository}".`);
  }
  return { owner: repository.slice(0, slash), name: repository.slice(slash + 1) };
}

export function parseExternalJson(raw: string, label: string): unknown {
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

export function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  const parsed = parseExternalJson(raw, label);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CloudDelegateError("UPSTREAM_FAILED", `Expected JSON object from ${label}.`);
  }
  return parsed as Record<string, unknown>;
}

export function parsePaginatedArray(
  raw: string,
  field: string,
): readonly Record<string, unknown>[] {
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

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRefusedOrUnsent(result: Awaited<ReturnType<ExecPort["execFile"]>>): boolean {
  return (
    Boolean(result.notStarted) ||
    result.exitCode === GH_AUTH_REQUIRED_EXIT_CODE ||
    GH_CLIENT_ERROR.test(result.stderr)
  );
}

export function formatGhFailure(
  args: readonly string[],
  detail: string,
  noEffect = false,
): CloudDelegateError {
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
      "Enable the GitHub CLI event subscriptions preview for this account.",
    );
  }
  if (args[0] === "issue" && args[1] === "artifact" && lower.includes("unknown command")) {
    return new CloudDelegateError(
      "PRECONDITION_FAILED",
      `gh issue artifact is unavailable (${detail}).`,
      "Upgrade to a GitHub CLI build with Issue Artifacts support.",
    );
  }
  const message = `gh ${args[0] ?? ""} failed: ${detail}`;
  return new CloudDelegateError("UPSTREAM_FAILED", message, undefined, { noEffect });
}

export interface GhRunner {
  readonly exec: ExecPort;
  readonly gh: string;
  readonly timeoutMs: number;
  runGh(
    args: readonly string[],
    opts?: { readonly timeoutMs?: number | undefined; readonly signal?: AbortSignal | undefined },
  ): Promise<string>;
  runGhBuffer(
    args: readonly string[],
    opts?: {
      readonly timeoutMs?: number | undefined;
      readonly maxBufferBytes?: number | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ): Promise<Buffer>;
}

export function createGhRunner(options: {
  readonly exec?: ExecPort | undefined;
  readonly ghCommand?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
}): GhRunner {
  const exec = options.exec ?? nodeExecPort;
  const gh = options.ghCommand ?? "gh";
  const timeoutMs = options.defaultTimeoutMs ?? 30_000;

  return {
    exec,
    gh,
    timeoutMs,
    async runGh(args, opts) {
      const res = await exec.execFile(gh, args, {
        timeoutMs: opts?.timeoutMs ?? timeoutMs,
        signal: opts?.signal,
      });
      if (res.aborted) {
        throw new CloudDelegateError("ABORTED", `gh ${args[0] ?? ""} cancelled by caller signal.`);
      }
      if (res.exitCode !== 0) {
        const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`;
        throw formatGhFailure(args, detail, isRefusedOrUnsent(res));
      }
      return res.stdout;
    },
    async runGhBuffer(args, opts) {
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
    },
  };
}
