import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

try {
  import.meta.resolve("@biomejs/biome/package.json");
} catch {
  fail(
    "@biomejs/biome is not installed here, so Biome did not run. Fix: run 'npm ci --ignore-scripts'. Not a fix: another Biome on PATH.",
  );
}

const { stdout } = spawnSync(
  "git",
  ["rev-parse", "--git-path", "info/lefthook-remotes/standards-main"],
  { encoding: "utf8" },
);
const sharedBiome = path.resolve((stdout ?? "").trim(), "components/biome/biome.sh");
if (!existsSync(sharedBiome)) {
  fail(
    `${sharedBiome} is missing, so Biome did not run. Fix: run 'lefthook install' in this repository. Not a fix: a copy of the shared rules here, or skipping this check.`,
  );
}

const { status } = spawnSync("sh", [sharedBiome, ...process.argv.slice(2)], { stdio: "inherit" });
process.exitCode = status ?? 1;
