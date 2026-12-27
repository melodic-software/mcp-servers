import {
  assertRepositoryAllowed,
  assertWorkflowAllowed,
  type ResolvedCloudDelegateConfig,
} from "./config.ts";
import {
  type CloudTargetKind,
  DEFAULT_PR_EVENTS,
  DEFAULT_REF,
  DEFAULT_WAIT_SECONDS,
  type DelegateCloudIssueInput,
  MAX_WAIT_SECONDS,
  MIN_WAIT_SECONDS,
} from "./core-types.ts";
import {
  assertCallerInputKey,
  assertNoWorkflowOptions,
  planContextDispatch,
} from "./dispatch-context.ts";
import { CloudDelegateError } from "./errors.ts";

const VALID_REF = /^[A-Za-z0-9._/-]{1,256}$/;
const UNSAFE_CHARS = /[\0\r\n]/;

export function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new CloudDelegateError("USAGE", `Invalid ${label}: expected a positive integer.`);
  }
  return value;
}

export function assertValidRef(ref: string): string {
  const trimmed = ref.trim();
  if (!VALID_REF.test(trimmed) || trimmed.includes("..")) {
    throw new CloudDelegateError("USAGE", `Invalid git ref "${ref}".`);
  }
  return trimmed;
}

export function sanitizeInputs(
  inputs: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (inputs === undefined) return out;
  for (const [key, value] of Object.entries(inputs)) {
    assertCallerInputKey(key);
    if (value.includes("\0")) {
      throw new CloudDelegateError("USAGE", `Workflow input "${key}" contains a NUL byte.`);
    }
    out[key] = value;
  }
  return out;
}

function sanitizeLabels(labels: readonly string[] | undefined): string[] {
  if (labels === undefined) return [];
  const out: string[] = [];
  for (const raw of labels) {
    const trimmed = raw.trim();
    if (trimmed === "" || UNSAFE_CHARS.test(trimmed)) {
      throw new CloudDelegateError(
        "USAGE",
        `Invalid label "${raw}".`,
        "Labels must be non-empty single-line strings without NUL bytes.",
      );
    }
    out.push(trimmed);
  }
  return out;
}

export function resolvePrEvents(events: readonly string[] | undefined): readonly string[] {
  const chosen = events !== undefined && events.length > 0 ? events : DEFAULT_PR_EVENTS;
  for (const evt of chosen) {
    if (!/^[a-z0-9_.:-]+$/i.test(evt)) {
      throw new CloudDelegateError("USAGE", `Invalid event name "${evt}".`);
    }
  }
  return chosen;
}

export function resolveTimeoutSeconds(timeoutSeconds: number | undefined): number {
  const resolved = timeoutSeconds ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isInteger(resolved) || resolved < MIN_WAIT_SECONDS || resolved > MAX_WAIT_SECONDS) {
    throw new CloudDelegateError(
      "USAGE",
      `timeoutSeconds must be an integer between ${MIN_WAIT_SECONDS} and ${MAX_WAIT_SECONDS}.`,
    );
  }
  return resolved;
}

export function validateDelegateInput(
  config: ResolvedCloudDelegateConfig,
  input: DelegateCloudIssueInput,
) {
  const repository = assertRepositoryAllowed(config, input.repository);
  const title = input.title.trim();
  if (title === "" || UNSAFE_CHARS.test(title)) {
    throw new CloudDelegateError(
      "USAGE",
      "Invalid issue title.",
      "Title must be a non-empty single-line string without NUL bytes or line breaks.",
    );
  }
  const workflow =
    input.workflow !== undefined && input.workflow.trim() !== ""
      ? assertWorkflowAllowed(config, input.workflow)
      : undefined;
  if (workflow === undefined) assertNoWorkflowOptions(input);
  const parentIssueNumber =
    input.parentIssueNumber === undefined
      ? undefined
      : assertPositiveInt(input.parentIssueNumber, "parentIssueNumber");
  return {
    repository,
    title,
    labels: sanitizeLabels(input.labels),
    triggerLabels: sanitizeLabels(input.triggerLabels),
    workflow,
    parentIssueNumber,
  };
}

export function injectIssueNumberInput(
  baseInputs: Readonly<Record<string, string>>,
  issueNumber: number,
  issueKey: string | undefined,
): Record<string, string> {
  const inputs: Record<string, string> = { ...baseInputs };
  if (issueKey === undefined) return inputs;
  const alreadyPresent =
    inputs[issueKey] !== undefined ||
    inputs["issue-number"] !== undefined ||
    inputs.issue_number !== undefined;
  if (!alreadyPresent) {
    inputs[issueKey] = String(issueNumber);
  }
  return inputs;
}

export function planDelegateDispatch(
  targetRepository: string,
  workflow: string,
  input: DelegateCloudIssueInput,
): {
  readonly workflow: string;
  readonly ref: string;
  readonly issueKey: string | undefined;
  readonly context: ReturnType<typeof planContextDispatch>;
} {
  const ref = assertValidRef(input.ref ?? DEFAULT_REF);
  const includeIssueNumber = input.includeIssueNumberInput ?? true;
  const issueKey = includeIssueNumber ? (input.issueNumberInputKey ?? "issue-number") : undefined;
  if (issueKey !== undefined) assertCallerInputKey(issueKey);
  const context = planContextDispatch({
    targetRepository,
    contextRepos: input.contextRepos,
    prefetchUrls: input.prefetchUrls,
    baseInputs: sanitizeInputs(input.inputs),
  });
  return { workflow, ref, issueKey, context };
}

export function buildGitHubResourceUrl(
  repository: string,
  kind: CloudTargetKind,
  id: number,
): string {
  switch (kind) {
    case "issue":
      return `https://github.com/${repository}/issues/${id}`;
    case "pr":
      return `https://github.com/${repository}/pull/${id}`;
    case "run":
      return `https://github.com/${repository}/actions/runs/${id}`;
  }
}

export function formatArtifactTruncationGuidance(options: {
  readonly repository: string;
  readonly kind: CloudTargetKind;
  readonly id: number;
  readonly maxChars: number;
  readonly totalChars: number;
  readonly totalBytes: number;
}): string {
  const prefix = `Artifact output was truncated to ${options.maxChars} of ${options.totalChars} characters (${options.totalBytes} bytes).`;
  if (options.kind === "run") {
    return `${prefix} Pass a narrower zip entry via "entry", raise "maxChars", or download locally with "gh run download ${options.id} -R ${options.repository}".`;
  }
  return `${prefix} Raise "maxChars" or inspect the full artifact with the GitHub CLI.`;
}
