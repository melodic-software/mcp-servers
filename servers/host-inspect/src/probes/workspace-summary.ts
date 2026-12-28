import { BARE_CHECKOUT_KIND, bareCheckoutError } from "./bare-checkout.ts";
import type { RepoLocation } from "./git-discovery.ts";
import { UNSAFE_CROSS_USER_CONFIG_REASON } from "./git-safety.ts";
import { parsePorcelainPath } from "./porcelain-path.ts";
import { isValidRepoSlug } from "./repo-slug.ts";

export const TRUNCATED_MARKER = "===TRUNCATED===";
const DIRTY_LINE_PREFIX = "===DIRTY===\t";

export const FILTER_SKIP_REASON =
  "Repository defines repo-local Git filter or LFS extension hooks (filter.* / lfs.extension.*); skipped for read-only safety.";

const DEFAULT_BRANCHES = new Set(["main", "master"]);

export interface GitWorkspaceSummary {
  readonly path: string;
  readonly repoSlug?: string | undefined;
  readonly branch: string;
  readonly upstream?: string | undefined;
  readonly ahead: number;
  readonly behind: number;
  readonly dirtyCount: number;
  readonly dirtyPaths?: readonly string[] | undefined;
  readonly dirtyPathsTruncated?: boolean | undefined;
  readonly goneBranchCount?: number | undefined;
  readonly isDetached: boolean;
  readonly isWorktree: boolean;
  readonly skippedReason?: string | undefined;
  readonly error?: string | undefined;
}

export function isInterestingWorkspace(ws: GitWorkspaceSummary): boolean {
  return (
    ws.error !== undefined ||
    ws.skippedReason !== undefined ||
    ws.dirtyCount > 0 ||
    ws.ahead > 0 ||
    ws.behind > 0 ||
    (ws.goneBranchCount ?? 0) > 0 ||
    ws.isDetached ||
    ws.isWorktree ||
    !DEFAULT_BRANCHES.has(ws.branch)
  );
}

function parseAheadBehind(line: string): readonly [number, number] | undefined {
  const match = /\+(\d+)\s+-(\d+)/.exec(line);
  if (match === null) return undefined;
  return [Number(match[1]) || 0, Number(match[2]) || 0];
}

function applyPorcelainLine(
  line: string,
  state: {
    branch: string;
    upstream?: string | undefined;
    ahead: number;
    behind: number;
    dirtyCount: number;
    readonly dirtyLines: string[];
  },
): void {
  if (line.startsWith("# branch.head ")) {
    state.branch = line.slice("# branch.head ".length).trim();
    return;
  }
  if (line.startsWith("# branch.upstream ")) {
    state.upstream = line.slice("# branch.upstream ".length).trim();
    return;
  }
  if (line.startsWith("# branch.ab ")) {
    const ab = parseAheadBehind(line);
    if (ab !== undefined) [state.ahead, state.behind] = ab;
    return;
  }
  if (!line.startsWith("#") && line.trim() !== "") {
    state.dirtyCount += 1;
    state.dirtyLines.push(line);
  }
}

function dirtyPathFields(
  dirtyLines: readonly string[],
  dirtyCount: number,
  limit: number | undefined,
): Pick<GitWorkspaceSummary, "dirtyPaths" | "dirtyPathsTruncated"> {
  if (limit === undefined) return {};
  const dirtyPaths = dirtyLines.slice(0, limit).flatMap((line) => parsePorcelainPath(line) ?? []);
  return { dirtyPaths, dirtyPathsTruncated: dirtyCount > dirtyPaths.length };
}

export function parsePorcelainBlock(
  repoPath: string,
  isWorktree: boolean,
  lines: readonly string[],
  meta?: {
    readonly goneBranchCount?: number | undefined;
    readonly repoSlug?: string | undefined;
    readonly dirtyPathLimit?: number | undefined;
  },
): GitWorkspaceSummary {
  const state: {
    branch: string;
    upstream?: string | undefined;
    ahead: number;
    behind: number;
    dirtyCount: number;
    readonly dirtyLines: string[];
  } = { branch: "(unknown)", ahead: 0, behind: 0, dirtyCount: 0, dirtyLines: [] };

  for (const line of lines) {
    applyPorcelainLine(line, state);
  }

  return {
    path: repoPath,
    ...(meta?.repoSlug === undefined ? {} : { repoSlug: meta.repoSlug }),
    branch: state.branch,
    ...(state.upstream === undefined ? {} : { upstream: state.upstream }),
    ahead: state.ahead,
    behind: state.behind,
    dirtyCount: state.dirtyCount,
    ...dirtyPathFields(state.dirtyLines, state.dirtyCount, meta?.dirtyPathLimit),
    ...(meta?.goneBranchCount === undefined ? {} : { goneBranchCount: meta.goneBranchCount }),
    isDetached: state.branch === "(detached)",
    isWorktree,
  };
}

function emptySummary(item: RepoLocation, branch: string, repoSlug?: string): GitWorkspaceSummary {
  return {
    path: item.path,
    ...(repoSlug === undefined ? {} : { repoSlug }),
    branch,
    ahead: 0,
    behind: 0,
    dirtyCount: 0,
    isDetached: false,
    isWorktree: item.isWorktree,
  };
}

export function makeErrorSummary(
  item: RepoLocation,
  error: string,
  repoSlug?: string,
): GitWorkspaceSummary {
  return { ...emptySummary(item, "(error)", repoSlug), error };
}

export function makeSkippedSummary(
  item: RepoLocation,
  reason = FILTER_SKIP_REASON,
  repoSlug?: string,
): GitWorkspaceSummary {
  return {
    ...emptySummary(item, "(skipped)", repoSlug),
    skippedReason: reason,
  };
}

function parseOptionalRepoSlug(raw: string | undefined): string | undefined {
  const trimmed = (raw ?? "").trim();
  return trimmed !== "" && isValidRepoSlug(trimmed) ? trimmed : undefined;
}

function parseOkSummary(
  parts: readonly string[],
  repoPath: string,
  isWorktree: boolean,
  dirtyLines: readonly string[],
  dirtyPathLimit: number | undefined,
): GitWorkspaceSummary {
  const branch = parts[4] || "(unknown)";
  const upstream = parts[5] || undefined;
  const ahead = Number(parts[6]) || 0;
  const behind = Number(parts[7]) || 0;
  const dirtyCount = Number(parts[8]) || 0;
  const goneRaw = (parts[9] ?? "").trim();
  const parsedGone = goneRaw === "" ? undefined : Number(goneRaw);
  const goneBranchCount =
    !isWorktree && parsedGone !== undefined && Number.isFinite(parsedGone) ? parsedGone : undefined;
  const repoSlug = parseOptionalRepoSlug(parts[10]);
  return {
    path: repoPath,
    ...(repoSlug === undefined ? {} : { repoSlug }),
    branch,
    ...(upstream === undefined ? {} : { upstream }),
    ahead,
    behind,
    dirtyCount,
    ...dirtyPathFields(dirtyLines, dirtyCount, dirtyPathLimit),
    ...(goneBranchCount === undefined ? {} : { goneBranchCount }),
    isDetached: branch === "(detached)",
    isWorktree,
  };
}

function parseSummaryLine(
  line: string,
  dirtyLinesByRepo: ReadonlyMap<string, readonly string[]>,
  dirtyPathLimit: number | undefined,
): GitWorkspaceSummary | undefined {
  const parts = line.split("\t");
  if (parts.length < 10 || parts[0] !== "===REPO===") return undefined;
  const repoPath = parts[1] ?? "";
  if (repoPath === "") return undefined;

  const isWorktree = parts[2] === "1";
  const statusKind = parts[3] ?? "ok";
  const repoSlug = parseOptionalRepoSlug(parts[10]);
  if (statusKind === "filter") {
    return makeSkippedSummary({ path: repoPath, isWorktree }, FILTER_SKIP_REASON, repoSlug);
  }
  if (statusKind === "unsafe-config") {
    return makeSkippedSummary(
      { path: repoPath, isWorktree },
      UNSAFE_CROSS_USER_CONFIG_REASON,
      repoSlug,
    );
  }
  if (statusKind === BARE_CHECKOUT_KIND) {
    return makeErrorSummary({ path: repoPath, isWorktree }, bareCheckoutError(parts[11]), repoSlug);
  }
  if (statusKind !== "ok") {
    return makeErrorSummary({ path: repoPath, isWorktree }, `git probe failed (${statusKind})`);
  }
  const dirtyLines = dirtyLinesByRepo.get(repoPath) ?? [];
  return parseOkSummary(parts, repoPath, isWorktree, dirtyLines, dirtyPathLimit);
}

// Invariant: rename lines contain a second TAB after the new path, so split once.
function collectDirtyLine(line: string, dirtyLinesByRepo: Map<string, string[]>): void {
  const rest = line.slice(DIRTY_LINE_PREFIX.length);
  const tab = rest.indexOf("\t");
  if (tab === -1) return;
  const repoPath = rest.slice(0, tab);
  const lines = dirtyLinesByRepo.get(repoPath) ?? [];
  lines.push(rest.slice(tab + 1));
  dirtyLinesByRepo.set(repoPath, lines);
}

export function parseRemoteOutput(
  stdout: string,
  maxRepos: number,
  dirtyPathLimit: number | undefined,
): {
  readonly workspaces: GitWorkspaceSummary[];
  readonly unavailableRoots: string[];
  readonly truncated: boolean;
} {
  const workspaces: GitWorkspaceSummary[] = [];
  const unavailableRoots: string[] = [];
  const dirtyLinesByRepo = new Map<string, string[]>();
  let truncated = false;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith(DIRTY_LINE_PREFIX)) {
      collectDirtyLine(line, dirtyLinesByRepo);
      continue;
    }
    if (line === TRUNCATED_MARKER) {
      truncated = true;
      continue;
    }
    if (line.startsWith("===UNAVAILABLE===\t")) {
      const root = line.slice("===UNAVAILABLE===\t".length).trim();
      if (root !== "") unavailableRoots.push(root);
      continue;
    }
    const summary = parseSummaryLine(line, dirtyLinesByRepo, dirtyPathLimit);
    if (summary === undefined) continue;
    if (workspaces.length < maxRepos) workspaces.push(summary);
    else truncated = true;
  }
  return { workspaces, unavailableRoots, truncated };
}
