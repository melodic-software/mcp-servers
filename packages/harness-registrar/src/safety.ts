import { RegistrarError, type ServerDescriptor } from "./descriptor.ts";
import type { HarnessAdapter, RegisterOptions } from "./ports.ts";

export interface SafetyEvaluation {
  readonly blockedReason?: string;
  readonly warnings: readonly string[];
}

/**
 * Evaluates ADR 0086 Amendment E / ADR 0002 cross-harness write safety.
 *
 * A server that declares `capabilities.requiresInteractiveApproval: true` relies on the host
 * enforcing per-call human approval (for example via `_meta["anthropic/requiresUserInteraction"]`).
 * Only adapters whose harness has been verified to honor that contract (`claude-code`) may apply
 * such registrations by default; all other adapters refuse unless `--unsafe-allow-unverified-write`
 * is passed explicitly.
 */
export function evaluateInteractiveApprovalSafety(
  descriptor: ServerDescriptor,
  adapter: Pick<HarnessAdapter, "id" | "supportsInteractiveApproval">,
  options: RegisterOptions = {},
): SafetyEvaluation {
  if (descriptor.capabilities?.requiresInteractiveApproval !== true) {
    return { warnings: [] };
  }
  if (adapter.supportsInteractiveApproval) {
    return { warnings: [] };
  }
  if (options.unsafeAllowUnverifiedWrite === true) {
    return {
      warnings: [
        `Unsafe override active: registering "${descriptor.name}" (requires interactive per-call approval) on harness "${adapter.id}", which is NOT verified to enforce per-call write approval.`,
      ],
    };
  }
  return {
    blockedReason: `Refused: server "${descriptor.name}" requires per-call interactive user approval (requiresInteractiveApproval: true), which is only verified on "claude-code". Target harness "${adapter.id}" cannot guarantee interactive approval on write-class tools. Re-run with --unsafe-allow-unverified-write to override explicitly.`,
    warnings: [],
  };
}

/**
 * Enforces the interactive-approval guard before mutating or emitting an unverified write
 * registration during `apply()`.
 */
export function assertInteractiveApprovalSafety(
  descriptor: ServerDescriptor,
  adapter: Pick<HarnessAdapter, "id" | "supportsInteractiveApproval">,
  options: RegisterOptions = {},
): readonly string[] {
  const evaluation = evaluateInteractiveApprovalSafety(descriptor, adapter, options);
  if (evaluation.blockedReason !== undefined) {
    throw new RegistrarError("UNVERIFIED_WRITE_HARNESS", evaluation.blockedReason);
  }
  return evaluation.warnings;
}
