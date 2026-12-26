export type CloudDelegateErrorCode =
  | "USAGE"
  | "CONFIG_INVALID"
  | "CONFIG_NOT_FOUND"
  | "ALLOWLIST_DENIED"
  | "PRECONDITION_FAILED"
  | "CONFIRMATION_REQUIRED"
  | "UPSTREAM_FAILED"
  | "ABORTED";

export interface DiagnosticPayload {
  readonly code: CloudDelegateErrorCode;
  readonly error: string;
  readonly hint?: string | undefined;
}

export class CloudDelegateError extends Error {
  readonly code: CloudDelegateErrorCode;
  readonly hint?: string | undefined;

  constructor(code: CloudDelegateErrorCode, message: string, hint?: string) {
    super(message);
    this.name = "CloudDelegateError";
    this.code = code;
    this.hint = hint;
  }

  toDiagnostic(): DiagnosticPayload {
    return {
      code: this.code,
      error: this.message,
      ...(this.hint === undefined ? {} : { hint: this.hint }),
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

export function exitCodeForError(error: unknown): number {
  if (error instanceof CloudDelegateError) {
    if (error.code === "USAGE") return 2;
    if (error.code === "ABORTED") return 130;
  }
  return 1;
}
