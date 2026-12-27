#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

sh_list="$(git ls-files 'scripts/*.sh')"
if [[ -z "$sh_list" ]]; then
  echo "pre-pr-check: git ls-files returned no shell scripts" >&2
  exit 1
fi
mapfile -t sh_files <<<"$sh_list"
for f in "${sh_files[@]}"; do
  [[ -f "$f" ]] && bash -n "$f"
done

mjs_list="$(git ls-files 'scripts/*.mjs')"
if [[ -z "$mjs_list" ]]; then
  echo "pre-pr-check: git ls-files returned no mjs scripts" >&2
  exit 1
fi
mapfile -t mjs_files <<<"$mjs_list"
for f in "${mjs_files[@]}"; do
  [[ -f "$f" ]] && node --check "$f"
done

node -e '
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const files = execFileSync("git", ["ls-files", "*.json"], { encoding: "utf8" })
  .trim()
  .split("\n")
  .filter(Boolean);
for (const file of files) {
  if (fs.existsSync(file)) {
    JSON.parse(fs.readFileSync(file, "utf8"));
  }
}
'

node --test scripts/check-agnostic.test.mjs
node scripts/check-agnostic.mjs

if [[ -d node_modules ]] && command -v npm >/dev/null 2>&1; then
  NO_UPDATE_NOTIFIER=1 NPM_CONFIG_UPDATE_NOTIFIER=false npm run build
  NO_UPDATE_NOTIFIER=1 NPM_CONFIG_UPDATE_NOTIFIER=false npm run typecheck
  NO_UPDATE_NOTIFIER=1 NPM_CONFIG_UPDATE_NOTIFIER=false npm run lint
  NO_UPDATE_NOTIFIER=1 NPM_CONFIG_UPDATE_NOTIFIER=false npm test
else
  echo "SKIP: node_modules or npm unavailable; workspace build, typecheck, lint, and tests skipped (CI runs them)" >&2
fi
