import type { Refusal } from "./placement-policy.ts";

export type CloudDelegateErrorCode =
  | "USAGE"
  | "CONFIG_INVALID"
  | "CONFIG_NOT_FOUND"
  | "ALLOWLIST_DENIED"
  | "POLICY_DENIED"
  | "PRECONDITION_FAILED"
  | "CONFIRMATION_REQUIRED"
  | "UPSTREAM_FAILED"
  | "ABORTED";

export interface DiagnosticPayload {
  readonly code: CloudDelegateErrorCode;
  readonly error: string;
  readonly hint?: string | undefined;
  readonly reasons?: readonly Refusal[] | undefined;
}

export class CloudDelegateError extends Error {
  readonly code: CloudDelegateErrorCode;
  readonly hint?: string | undefined;
  readonly unreachable?: boolean | undefined;
  readonly reasons?: readonly Refusal[] | undefined;
  /** True only if the failed request certainly changed nothing: it was refused or never sent. */
  readonly noEffect?: boolean | undefined;

  constructor(
    code: CloudDelegateErrorCode,
    message: string,
    hint?: string,
    options?: {
      readonly unreachable?: boolean | undefined;
      readonly reasons?: readonly Refusal[] | undefined;
      readonly cause?: unknown;
      readonly noEffect?: boolean | undefined;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CloudDelegateError";
    this.code = code;
    this.hint = hint;
    this.unreachable = options?.unreachable;
    this.reasons = options?.reasons;
    this.noEffect = options?.noEffect;
  }

  toDiagnostic(): DiagnosticPayload {
    return {
      code: this.code,
      error: this.message,
      ...(this.hint === undefined ? {} : { hint: this.hint }),
      ...(this.reasons === undefined ? {} : { reasons: this.reasons }),
    };
  }
}

export function formatDiagnosticError(error: unknown): DiagnosticPayload {
  if (error instanceof CloudDelegateError) {
    return error.toDiagnostic();
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: "UPSTREAM_FAILED", error: message };
}

export function toUnsentError(cause: unknown): CloudDelegateError {
  const { code, error, hint } = formatDiagnosticError(cause);
  return new CloudDelegateError(code, error, hint, { cause, noEffect: true });
}

const PRE_CONNECT_UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const READ_ONLY_AMBIGUOUS_NETWORK_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "UND_ERR_SOCKET"]);

function extractFromErrorList(errors: readonly unknown[], seen: Set<unknown>): string {
  for (const inner of errors) {
    const code = extractNetworkErrorCode(inner, seen);
    if (code !== "") return code;
  }
  return "";
}

function extractNetworkErrorCode(error: unknown, seen: Set<unknown> = new Set()): string {
  if (typeof error !== "object" || error === null || seen.has(error)) return "";
  seen.add(error);
  const rec = error as {
    readonly code?: unknown;
    readonly cause?: unknown;
    readonly errors?: unknown;
  };
  const isNetworkError = !(error instanceof CloudDelegateError);
  if (isNetworkError && typeof rec.code === "string" && rec.code !== "") return rec.code;
  const fromCause = rec.cause === undefined ? "" : extractNetworkErrorCode(rec.cause, seen);
  if (fromCause !== "") return fromCause;
  return Array.isArray(rec.errors) ? extractFromErrorList(rec.errors, seen) : "";
}

function isReadOnlyNetworkFailure(error: object, code: string): boolean {
  if (READ_ONLY_AMBIGUOUS_NETWORK_CODES.has(code)) return true;
  if (error instanceof TypeError && /fetch failed|network|connect/i.test(error.message)) {
    return true;
  }
  const name = "name" in error ? String((error as { name?: unknown }).name) : "";
  return name === "TimeoutError";
}

export function isConsoleUnreachableError(
  error: unknown,
  options?: { readonly mutating?: boolean | undefined },
): boolean {
  const mutating = Boolean(options?.mutating);
  if (error instanceof CloudDelegateError) {
    if (error.unreachable) return true;
    if (error.cause === undefined) return false;
    return isConsoleUnreachableError(error.cause, { mutating: error.noEffect ? false : mutating });
  }
  if (typeof error !== "object" || error === null) return false;
  const code = extractNetworkErrorCode(error);
  if (PRE_CONNECT_UNREACHABLE_CODES.has(code)) return true;
  return !mutating && isReadOnlyNetworkFailure(error, code);
}

export function describeConsoleFallbackReason(error: unknown): string {
  const code = extractNetworkErrorCode(error);
  if (code !== "") return `console unreachable (${code})`;
  if (error instanceof Error && error.message.trim() !== "") {
    return `console unreachable (${error.message.slice(0, 120)})`;
  }
  return "console unreachable";
}

export function exitCodeForError(error: unknown): number {
  if (error instanceof CloudDelegateError) {
    if (error.code === "USAGE") return 2;
    if (error.code === "ABORTED") return 130;
  }
  return 1;
}
