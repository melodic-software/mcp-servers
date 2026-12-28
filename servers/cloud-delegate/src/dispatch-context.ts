import { ALLOWED_VERIFY_MODES, type AllowedVerifyMode, VALID_REPO } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import type { GitHubPort } from "./port-types.ts";
import { REPOSITORY_VISIBILITY } from "./repository-facts.ts";

const BOUNDED_RUN_MODE = Object.freeze({
  readonlyRun: "readonly",
  draftPrRun: "draft-pr",
} as const);

export type BoundedRunKind = keyof typeof BOUNDED_RUN_MODE;

const RUN_MODE_TAG = /\[mode=([A-Za-z0-9._-]+)\]/i;
const READONLY_MODES: ReadonlySet<string> = new Set([
  BOUNDED_RUN_MODE.readonlyRun,
  ...ALLOWED_VERIFY_MODES,
]);
const DRAFT_PR_MODES: ReadonlySet<string> = new Set([BOUNDED_RUN_MODE.draftPrRun]);

function parseRunModeTag(title: string | undefined): string | undefined {
  if (title === undefined || title === "") return undefined;
  const match = RUN_MODE_TAG.exec(title);
  return match?.[1]?.toLowerCase();
}

export function matchesBoundedRunMode(options: {
  readonly kind: BoundedRunKind;
  readonly title: string | undefined;
  readonly recordedKind?: BoundedRunKind | undefined;
}): boolean {
  if (options.recordedKind !== undefined) {
    return options.recordedKind === options.kind;
  }
  const mode = parseRunModeTag(options.title);
  if (mode === undefined) return true;
  if (options.kind === "readonlyRun") {
    return !DRAFT_PR_MODES.has(mode);
  }
  return !READONLY_MODES.has(mode);
}

const WORKFLOW_INPUT = Object.freeze({
  task: "task_instructions",
  mode: "mode",
  capability: "capability",
  contextRepositories: "context_repos",
  contextRepositoryIds: "context_repo_ids",
  prefetchUrls: "prefetch_urls",
} as const);

const VALID_INPUT_KEY = /^[A-Za-z0-9_-]{1,64}$/;
const CONTEXT_REPOS_OPTION = "contextRepos (--context-repo)";
const PREFETCH_URLS_OPTION = "prefetchUrls (--prefetch-url)";
const INPUTS_OPTION = "inputs (--input)";
const REF_OPTION = "ref (--ref)";
const ISSUE_NUMBER_KEY_OPTION = "issueNumberInputKey (--issue-number-key)";
const OPTION_BY_MANAGED_INPUT: ReadonlyMap<string, string> = new Map([
  [WORKFLOW_INPUT.contextRepositories, CONTEXT_REPOS_OPTION],
  [WORKFLOW_INPUT.contextRepositoryIds, CONTEXT_REPOS_OPTION],
  [WORKFLOW_INPUT.prefetchUrls, PREFETCH_URLS_OPTION],
]);

export const MAX_PROMPT_CHARS = 4_000;
const PROMPT_INPUT_KEYS: readonly string[] = Object.freeze([
  "prompt",
  "task",
  "instructions",
  WORKFLOW_INPUT.task,
]);
const MAX_CONTEXT_REPOS = 5;
const MAX_PREFETCH_URLS = 10;

const UNSAFE_URL_CHARS = /[\0\r\n]/;

function assertPromptInputsWithinLimit(inputs: Readonly<Record<string, string>>): void {
  for (const key of PROMPT_INPUT_KEYS) {
    const value = inputs[key];
    if (value !== undefined && value.length > MAX_PROMPT_CHARS) {
      throw new CloudDelegateError(
        "USAGE",
        `Workflow input "${key}" length (${value.length} chars) exceeds maximum ${MAX_PROMPT_CHARS} characters.`,
        `Shorten "${key}" to <= ${MAX_PROMPT_CHARS} characters or place longer details in an issue body / artifact.`,
      );
    }
  }
}

function splitOwner(repository: string): string {
  const slash = repository.indexOf("/");
  return slash > 0 ? repository.slice(0, slash) : "";
}

function validateContextRepoSlug(raw: string, targetOwner: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (!VALID_REPO.test(trimmed) || trimmed.includes("..")) {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid context repository slug "${raw}".`,
      "Expected owner/name format without path traversal.",
    );
  }
  const owner = splitOwner(trimmed);
  if (targetOwner !== "" && owner.toLowerCase() !== targetOwner.toLowerCase()) {
    throw new CloudDelegateError(
      "USAGE",
      `Context repository "${trimmed}" must belong to target owner "${targetOwner}".`,
    );
  }
  return trimmed;
}

function normalizeContextRepos(
  contextRepos: readonly string[] | undefined,
  targetRepository: string,
): readonly string[] {
  if (contextRepos === undefined || contextRepos.length === 0) return [];
  const targetOwner = splitOwner(targetRepository);
  const targetLower = targetRepository.toLowerCase();
  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of contextRepos) {
    const slug = validateContextRepoSlug(raw, targetOwner);
    if (slug === "") continue;
    const key = slug.toLowerCase();
    if (key === targetLower || seen.has(key)) continue;
    seen.add(key);
    out.push(slug);
    if (out.length > MAX_CONTEXT_REPOS) {
      throw new CloudDelegateError(
        "USAGE",
        `Too many context repositories (${out.length}): maximum is ${MAX_CONTEXT_REPOS}.`,
      );
    }
  }
  return out;
}

function validatePrefetchUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (UNSAFE_URL_CHARS.test(trimmed)) {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid prefetch URL "${raw}": must not contain control or newline characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CloudDelegateError("USAGE", `Invalid prefetch URL "${raw}": expected an HTTPS URL.`);
  }
  if (parsed.protocol !== "https:") {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid prefetch URL "${raw}": only https: URLs are permitted.`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid prefetch URL "${raw}": embedded credentials are not permitted.`,
    );
  }
  return parsed.toString();
}

function normalizePrefetchUrls(prefetchUrls: readonly string[] | undefined): readonly string[] {
  if (prefetchUrls === undefined || prefetchUrls.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of prefetchUrls) {
    const normalized = validatePrefetchUrl(raw);
    if (normalized === "" || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length > MAX_PREFETCH_URLS) {
      throw new CloudDelegateError(
        "USAGE",
        `Too many prefetch URLs (${out.length}): maximum is ${MAX_PREFETCH_URLS}.`,
      );
    }
  }
  return out;
}

export function assertCallerInputKey(key: string): void {
  if (!VALID_INPUT_KEY.test(key)) {
    throw new CloudDelegateError("USAGE", `Invalid workflow input key "${key}".`);
  }
  const option = OPTION_BY_MANAGED_INPUT.get(key.toLowerCase().replaceAll("-", "_"));
  if (option !== undefined) {
    throw new CloudDelegateError(
      "USAGE",
      `Workflow input "${key}" cannot be set directly.`,
      `Use ${option} instead.`,
    );
  }
}

export function assertNoWorkflowOptions(request: {
  readonly ref?: string | undefined;
  readonly inputs?: Readonly<Record<string, string>> | undefined;
  readonly contextRepos?: readonly string[] | undefined;
  readonly prefetchUrls?: readonly string[] | undefined;
  readonly issueNumberInputKey?: string | undefined;
}): void {
  const sizeByOption = {
    [REF_OPTION]: request.ref?.length,
    [INPUTS_OPTION]: Object.keys(request.inputs ?? {}).length,
    [CONTEXT_REPOS_OPTION]: request.contextRepos?.length,
    [PREFETCH_URLS_OPTION]: request.prefetchUrls?.length,
    [ISSUE_NUMBER_KEY_OPTION]: request.issueNumberInputKey?.length,
  };
  const unused = Object.entries(sizeByOption).flatMap(([option, size]) => (size ? [option] : []));
  if (unused.length > 0) {
    throw new CloudDelegateError(
      "USAGE",
      `Without a workflow, nothing receives ${unused.join(" or ")}.`,
      "Name a workflow, or remove them. Context can go in the issue body.",
    );
  }
}

export function buildTaskInputs(task: string): Record<string, string> {
  if (task.trim() === "" || task.length > MAX_PROMPT_CHARS) {
    throw new CloudDelegateError(
      "USAGE",
      `Invalid task (${task.length} characters): expected 1 to ${MAX_PROMPT_CHARS} characters of text.`,
    );
  }
  return { [WORKFLOW_INPUT.task]: task };
}

export function applyBoundedRunMode(options: {
  readonly kind: BoundedRunKind;
  readonly capability: string | undefined;
  readonly inputs: Readonly<Record<string, string>>;
  readonly verifyMode?: AllowedVerifyMode | undefined;
}): Record<string, string> {
  const mode =
    options.kind === "readonlyRun" && options.verifyMode !== undefined
      ? options.verifyMode
      : BOUNDED_RUN_MODE[options.kind];
  return {
    ...options.inputs,
    ...(options.capability === undefined
      ? {}
      : { [WORKFLOW_INPUT.capability]: options.capability }),
    [WORKFLOW_INPUT.mode]: mode,
  };
}

function assertSiblingVisibilityCompatible(options: {
  readonly targetRepository: string;
  readonly targetVisibility: string;
  readonly siblingRepository: string;
  readonly siblingVisibility: string;
  readonly siblingPrivate: boolean;
}): void {
  const caller = options.targetVisibility.trim().toLowerCase();
  const sibling = options.siblingVisibility.trim().toLowerCase();
  const siblingIsPublic = !options.siblingPrivate && sibling === REPOSITORY_VISIBILITY.public;
  const allowed =
    caller === REPOSITORY_VISIBILITY.private ||
    (caller === REPOSITORY_VISIBILITY.internal
      ? siblingIsPublic || sibling === REPOSITORY_VISIBILITY.internal
      : siblingIsPublic);
  if (!allowed) {
    throw new CloudDelegateError(
      "ALLOWLIST_DENIED",
      `Refusing to attach "${options.siblingRepository}" (visibility "${sibling || REPOSITORY_VISIBILITY.private}") to "${options.targetRepository}" (visibility "${caller || "unknown"}").`,
      "Public callers may only reference public sibling repositories; internal callers may only reference public or internal siblings.",
    );
  }
}

interface ContextDispatchPlan {
  readonly targetRepository: string;
  readonly baseInputs: Readonly<Record<string, string>>;
  readonly contextRepositories: readonly string[];
  readonly prefetchUrls: readonly string[];
}

export function planContextDispatch(options: {
  readonly targetRepository: string;
  readonly contextRepos?: readonly string[] | undefined;
  readonly prefetchUrls?: readonly string[] | undefined;
  readonly baseInputs: Readonly<Record<string, string>>;
}): ContextDispatchPlan {
  const { targetRepository, baseInputs } = options;
  assertPromptInputsWithinLimit(baseInputs);
  return {
    targetRepository,
    baseInputs,
    contextRepositories: normalizeContextRepos(options.contextRepos, targetRepository),
    prefetchUrls: normalizePrefetchUrls(options.prefetchUrls),
  };
}

export async function resolveContextDispatchInputs(
  plan: ContextDispatchPlan,
  github: Pick<GitHubPort, "getRepositoryMetadata">,
): Promise<Record<string, string>> {
  const { targetRepository, contextRepositories: repos } = plan;
  const merged: Record<string, string> = { ...plan.baseInputs };
  if (repos.length > 0) {
    const [targetMeta, siblingMetas] = await Promise.all([
      github.getRepositoryMetadata({ repository: targetRepository }),
      Promise.all(repos.map((repository) => github.getRepositoryMetadata({ repository }))),
    ]);
    const ids: string[] = [];
    for (let i = 0; i < repos.length; i += 1) {
      const repository = repos[i] ?? "";
      const meta = siblingMetas[i];
      if (meta === undefined || !Number.isSafeInteger(meta.id) || meta.id <= 0) {
        throw new CloudDelegateError(
          "UPSTREAM_FAILED",
          `Invalid repository id resolved for context repo "${repository}".`,
        );
      }
      assertSiblingVisibilityCompatible({
        targetRepository,
        targetVisibility: targetMeta.visibility,
        siblingRepository: repository,
        siblingVisibility: meta.visibility,
        siblingPrivate: meta.isPrivate,
      });
      ids.push(String(meta.id));
    }
    merged[WORKFLOW_INPUT.contextRepositories] = repos.join(",");
    const targetVisibility = targetMeta.visibility.trim().toLowerCase();
    if (
      targetVisibility === REPOSITORY_VISIBILITY.private ||
      targetVisibility === REPOSITORY_VISIBILITY.internal
    ) {
      merged[WORKFLOW_INPUT.contextRepositoryIds] = ids.join(",");
    }
  }
  if (plan.prefetchUrls.length > 0) {
    merged[WORKFLOW_INPUT.prefetchUrls] = plan.prefetchUrls.join("\n");
  }
  return merged;
}
