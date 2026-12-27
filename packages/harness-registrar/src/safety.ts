import { RegistrarError, type ServerDescriptor } from "./descriptor.ts";
import type { HarnessAdapter, HarnessId, RegisterOptions } from "./ports.ts";

export interface SafetyEvaluation {
  readonly blockedReason?: string;
  readonly warnings: readonly string[];
}

function formatVerifiedHarnesses(verifiedHarnesses: readonly HarnessId[] | undefined): string {
  if (verifiedHarnesses === undefined || verifiedHarnesses.length === 0) {
    return "harnesses verified for interactive approval";
  }
  return verifiedHarnesses.map((id) => `"${id}"`).join(", ");
}

export function evaluateInteractiveApprovalSafety(
  descriptor: ServerDescriptor,
  adapter: Pick<HarnessAdapter, "id" | "supportsInteractiveApproval">,
  options: RegisterOptions = {},
  verifiedHarnesses?: readonly HarnessId[],
): SafetyEvaluation {
  if (!descriptor.capabilities?.requiresInteractiveApproval) {
    return { warnings: [] };
  }
  if (adapter.supportsInteractiveApproval) {
    return { warnings: [] };
  }
  if (options.unsafeAllowUnverifiedWrite) {
    return {
      warnings: [
        `Unsafe override active: registering "${descriptor.name}" (requires interactive per-call approval) on harness "${adapter.id}", which is NOT verified to enforce per-call write approval.`,
      ],
    };
  }
  const verifiedSummary = formatVerifiedHarnesses(verifiedHarnesses);
  return {
    blockedReason: `Refused: server "${descriptor.name}" requires per-call interactive user approval (requiresInteractiveApproval: true), which is only verified on ${verifiedSummary}. Target harness "${adapter.id}" cannot guarantee interactive approval on write-class tools. Re-run with --unsafe-allow-unverified-write to override explicitly.`,
    warnings: [],
  };
}

export function assertInteractiveApprovalSafety(
  descriptor: ServerDescriptor,
  adapter: Pick<HarnessAdapter, "id" | "supportsInteractiveApproval">,
  options: RegisterOptions = {},
  verifiedHarnesses?: readonly HarnessId[],
): readonly string[] {
  const evaluation = evaluateInteractiveApprovalSafety(
    descriptor,
    adapter,
    options,
    verifiedHarnesses,
  );
  if (evaluation.blockedReason !== undefined) {
    throw new RegistrarError("UNVERIFIED_WRITE_HARNESS", evaluation.blockedReason);
  }
  return evaluation.warnings;
}
