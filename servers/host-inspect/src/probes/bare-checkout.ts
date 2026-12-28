import { stat } from "node:fs/promises";

import type { ExecPort } from "../exec.ts";
import type { RepoLocation } from "./git-discovery.ts";
import type { PrivateGitEnv } from "./git-safety.ts";
import { execFailed } from "./shell-exec.ts";

export const GIT_FATAL_EXIT = 128;
export const BARE_CHECKOUT_KIND = "bare-checkout";
export const BARE_CANDIDATE = '^[ \t]*bare([ \t]*=[ \t]*"?(true|yes|on|1)"?)?[ \t]*$';
export const BARE_CANDIDATE_PATTERN = new RegExp(BARE_CANDIDATE, "im");

const BARE_INDEX_ARGS = [
  "rev-parse",
  "--path-format=absolute",
  "--is-bare-repository",
  "--git-path",
  "index",
] as const;
const BARE_SCOPE_ARGS = ["config", "--show-scope", "--get", "core.bare"] as const;

export function bareCheckoutError(scope: string | undefined): string {
  const action =
    scope === "local" || scope === "worktree"
      ? `--${scope} core.bare false`
      : "--show-scope --get core.bare";
  return `core.bare=true with an existing index. If this is meant to be a working tree, run git -C <repo> config ${action}`;
}

export function buildPosixBareCheckoutHelper(allowCrossUser: boolean): string {
  return [
    "check_bare_checkout() {",
    `  bare="$(GIT_NO_LAZY_FETCH=1 git "$@" ${BARE_INDEX_ARGS.join(" ")} 2>/dev/null)" || return`,
    '  printf "%s\\n" "$bare" | { IFS= read -r flag && IFS= read -r idx && [ "$flag" = true ] && [ -f "$idx" ]; } || return',
    `  setting="$(GIT_NO_LAZY_FETCH=1 git "$@" ${BARE_SCOPE_ARGS.join(" ")} 2>/dev/null)" || return`,
    '  case "$setting" in',
    '    worktree"\t"*) scope=worktree ;;',
    '    local"\t"*) scope=local ;;',
    "    *) return ;;",
    "  esac",
    ...(allowCrossUser ? ['  [ "$is_wt" != 1 ] || [ "$scope" = worktree ] || return'] : []),
    `  printf "===REPO===\\t%s\\t%s\\t${BARE_CHECKOUT_KIND}\\t\\t\\t0\\t0\\t0\\t\\t%s\\t%s\\n" "$d" "$wt" "$slug" "$scope"`,
    "  exit 0",
    "}",
  ].join("\n");
}

export function buildWindowsBareCheckoutHelpers(): string {
  return [
    "function Get-BareScope {",
    `  $bare = @(& git --no-optional-locks @args ${BARE_INDEX_ARGS.join(" ")} 2>$null)`,
    "  if ($LASTEXITCODE -ne 0 -or $bare[0] -cne 'true' -or ![IO.File]::Exists($bare[1])) { return }",
    `  $setting = & git --no-optional-locks @args ${BARE_SCOPE_ARGS.join(" ")} 2>$null`,
    "  if ($LASTEXITCODE -eq 0 -and $setting -match '^(local|worktree)\\t') { $Matches[1] }",
    "}",
    "function Write-BareCheckout($scope) {",
    `  Write-Output "===REPO===\`t$d\`t$wt\`t${BARE_CHECKOUT_KIND}\`t\`t\`t0\`t0\`t0\`t\`t$slug\`t$scope"`,
    "}",
  ].join("\n");
}

export async function localBareCheckoutScope(
  item: RepoLocation,
  exec: ExecPort,
  timeoutMs: number,
  privateGit?: PrivateGitEnv,
): Promise<string | undefined> {
  const prefix =
    privateGit === undefined
      ? ["--no-optional-locks", "-C", item.path]
      : ["-c", `safe.directory=${privateGit.safeDir}`, "--no-optional-locks"];
  const options = { timeoutMs, env: privateGit?.env ?? { GIT_NO_LAZY_FETCH: "1" } };
  const bare = await exec.execFile("git", [...prefix, ...BARE_INDEX_ARGS], options);
  if (execFailed(bare)) return undefined;
  const [flag, index] = bare.stdout.split(/\r?\n/);
  if (flag !== "true" || !index) return undefined;
  const indexFile = await stat(index).catch(() => undefined);
  if (!indexFile?.isFile()) return undefined;
  const config = await exec.execFile("git", [...prefix, ...BARE_SCOPE_ARGS], options);
  return execFailed(config) ? undefined : /^(local|worktree)\t/.exec(config.stdout)?.[1];
}

export async function crossUserBareCheckoutScope(
  item: RepoLocation,
  safety: {
    gitDir: string;
    commonDir: string;
    sanitizedConfig: string;
    sanitizedWorktreeConfig?: string;
  },
  privateGit: PrivateGitEnv,
  exec: ExecPort,
  timeoutMs: number,
): Promise<string | undefined> {
  const linked = safety.gitDir !== safety.commonDir;
  const candidate =
    (!linked && BARE_CANDIDATE_PATTERN.test(safety.sanitizedConfig)) ||
    BARE_CANDIDATE_PATTERN.test(safety.sanitizedWorktreeConfig ?? "");
  if (!candidate) return undefined;
  const scope = await localBareCheckoutScope(item, exec, timeoutMs, privateGit);
  return scope !== undefined && (!linked || scope === "worktree") ? scope : undefined;
}
