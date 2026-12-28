import {
  RegistrarError,
  type ServerDescriptor,
  UNVERIFIED_WRITE_HARNESS,
  UNVERIFIED_WRITE_SERVER,
  USER_INTERACTION_META_KEY,
  type WriteSafetyErrorCode,
} from "./descriptor.ts";
import type { HarnessAdapter, HarnessId, RegisterOptions } from "./ports.ts";

export const USER_INTERACTION_META = `_meta["${USER_INTERACTION_META_KEY}"]: true`;
export const UNSAFE_WRITE_OPTION = "unsafe-allow-unverified-write";

export function isExplicitlyTrue(value: unknown): value is true {
  return typeof value === "boolean" && value;
}

export function isExplicitlyFalse(value: unknown): value is false {
  return typeof value === "boolean" && !value;
}

export function isVerifiedHarness(
  adapter: Pick<HarnessAdapter, "supportsInteractiveApproval">,
): boolean {
  return isExplicitlyTrue(adapter.supportsInteractiveApproval);
}

export type SafetyEvaluation = {
  readonly warnings: readonly string[];
} & (
  | { readonly blockedCode?: never; readonly blockedReason?: never }
  | { readonly blockedCode: WriteSafetyErrorCode; readonly blockedReason: string }
);

function unverifiedWrite(
  blockedCode: WriteSafetyErrorCode,
  reason: string,
  options: RegisterOptions,
  verifiedHarnesses?: readonly HarnessId[],
): SafetyEvaluation {
  if (isExplicitlyTrue(options.unsafeAllowUnverifiedWrite)) {
    return { warnings: [`Unsafe override active: ${reason}`] };
  }
  const alternatives = verifiedHarnesses?.length
    ? ` Verified harnesses include ${verifiedHarnesses.map((id) => `"${id}"`).join(", ")}.`
    : "";
  return {
    blockedCode,
    blockedReason: `Refused: ${reason}${alternatives} Use --${UNSAFE_WRITE_OPTION} only to accept this risk explicitly.`,
    warnings: [],
  };
}

export function evaluateInteractiveApprovalSafety(
  descriptor: ServerDescriptor,
  adapter: Pick<HarnessAdapter, "id" | "supportsInteractiveApproval">,
  options: RegisterOptions = {},
  verifiedHarnesses?: readonly HarnessId[],
): SafetyEvaluation {
  const { requiresInteractiveApproval, emitsUserInteractionMeta } = descriptor.capabilities ?? {};
  if (isExplicitlyFalse(requiresInteractiveApproval)) {
    return { warnings: [] };
  }
  const approval = isExplicitlyTrue(requiresInteractiveApproval)
    ? "Registration requires per-call interactive approval (capabilities.requiresInteractiveApproval: true)."
    : "Approval is required because capabilities.requiresInteractiveApproval is undeclared for this registration. Only registrations with capabilities.requiresInteractiveApproval: false are exempt.";
  const emitsMeta = isExplicitlyTrue(emitsUserInteractionMeta);
  const missingMeta = `this registration for server "${descriptor.name}" lacks capabilities.emitsUserInteractionMeta: true. Verify every protected tool emits the metadata before declaring it.`;
  if (!isVerifiedHarness(adapter)) {
    const harnessReason = `Target harness "${adapter.id}" is not verified to enforce per-call write approval for "${descriptor.name}".`;
    const serverReason = emitsMeta ? "" : ` Also, ${missingMeta}`;
    return unverifiedWrite(
      UNVERIFIED_WRITE_HARNESS,
      `${harnessReason} ${approval}${serverReason}`,
      options,
      verifiedHarnesses,
    );
  }
  if (!emitsMeta) {
    return unverifiedWrite(
      UNVERIFIED_WRITE_SERVER,
      `Harness "${adapter.id}" honors ${USER_INTERACTION_META}, but ${missingMeta} ${approval}`,
      options,
    );
  }
  return { warnings: [] };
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
  if (evaluation.blockedCode !== undefined) {
    throw new RegistrarError(evaluation.blockedCode, evaluation.blockedReason);
  }
  return evaluation.warnings;
}
