import { VALID_REPO } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import type { GitHubPort } from "./port-types.ts";

export const MAX_PROMPT_CHARS = 4_000;
const PROMPT_INPUT_KEYS: readonly string[] = Object.freeze([
  "prompt",
  "task",
  "instructions",
  "task_instructions",
]);
const MAX_CONTEXT_REPOS = 5;
const MAX_PREFETCH_URLS = 10;

const UNSAFE_URL_CHARS = /[\0\r\n]/;

export function assertPromptInputsWithinLimit(inputs: Readonly<Record<string, string>>): void {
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

function assertNoConflictingRawInputs(
  inputs: Readonly<Record<string, string>>,
  hasContextRepos: boolean,
  hasPrefetchUrls: boolean,
): void {
  if (
    hasContextRepos &&
    (inputs.context_repos !== undefined || inputs.context_repo_ids !== undefined)
  ) {
    throw new CloudDelegateError(
      "USAGE",
      "Specify contextRepos (--context-repo) OR raw inputs.context_repos/context_repo_ids, not both.",
    );
  }
  if (hasPrefetchUrls && inputs.prefetch_urls !== undefined) {
    throw new CloudDelegateError(
      "USAGE",
      "Specify prefetchUrls (--prefetch-url) OR raw inputs.prefetch_urls, not both.",
    );
  }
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
  const siblingIsPublic = !options.siblingPrivate && sibling === "public";
  const allowed =
    caller === "private" ||
    (caller === "internal" ? siblingIsPublic || sibling === "internal" : siblingIsPublic);
  if (!allowed) {
    throw new CloudDelegateError(
      "ALLOWLIST_DENIED",
      `Refusing to attach "${options.siblingRepository}" (visibility "${sibling || "private"}") to "${options.targetRepository}" (visibility "${caller || "unknown"}").`,
      "Public callers may only reference public sibling repositories; internal callers may only reference public or internal siblings.",
    );
  }
}

export async function resolveContextDispatchInputs(options: {
  readonly targetRepository: string;
  readonly contextRepos?: readonly string[] | undefined;
  readonly prefetchUrls?: readonly string[] | undefined;
  readonly baseInputs: Record<string, string>;
  readonly github: GitHubPort;
}): Promise<Record<string, string>> {
  const repos = normalizeContextRepos(options.contextRepos, options.targetRepository);
  const urls = normalizePrefetchUrls(options.prefetchUrls);
  assertPromptInputsWithinLimit(options.baseInputs);
  assertNoConflictingRawInputs(options.baseInputs, repos.length > 0, urls.length > 0);

  const merged: Record<string, string> = { ...options.baseInputs };
  if (repos.length > 0) {
    const [targetMeta, siblingMetas] = await Promise.all([
      options.github.getRepositoryMetadata({ repository: options.targetRepository }),
      Promise.all(repos.map((repository) => options.github.getRepositoryMetadata({ repository }))),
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
        targetRepository: options.targetRepository,
        targetVisibility: targetMeta.visibility,
        siblingRepository: repository,
        siblingVisibility: meta.visibility,
        siblingPrivate: meta.isPrivate,
      });
      ids.push(String(meta.id));
    }
    merged.context_repos = repos.join(",");
    const targetVis = targetMeta.visibility.trim().toLowerCase();
    if (targetVis === "private" || targetVis === "internal") {
      merged.context_repo_ids = ids.join(",");
    }
  }
  if (urls.length > 0) {
    merged.prefetch_urls = urls.join("\n");
  }
  return merged;
}
