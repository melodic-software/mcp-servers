import { readFileSync } from "node:fs";

import { spawnRunner } from "./register.mjs";

const enginesFloor = () =>
  JSON.parse(readFileSync(new URL(import.meta.resolve("#package")), "utf8")).engines.node;

const versionParts = (text) =>
  /(\d+)(?:\.(\d+))?(?:\.(\d+))?/
    .exec(text)
    .slice(1, 4)
    .map((part) => Number(part ?? 0));

export function meetsNodeFloor(version, engines) {
  const have = versionParts(version);
  const floor = versionParts(engines);
  const differs = have.findIndex((part, i) => part !== floor[i]);
  return differs === -1 || have[differs] > floor[differs];
}

export function nodeRow({
  execPath = process.execPath,
  version = process.versions.node,
  engines = enginesFloor(),
} = {}) {
  return {
    status: meetsNodeFloor(version, engines) ? "PASS" : "FAIL",
    item: "node",
    detail: `${execPath} is ${version}; the server needs ${engines}`,
  };
}

export function nodeVersionOf(path, { run = spawnRunner() } = {}) {
  const result = run(path, ["--version"]);
  if (result.status !== 0) {
    const how = result.error
      ? `could not start (${result.error.code ?? result.error.message})`
      : `exited with status ${result.status}`;
    return { ok: false, reason: `${path} --version ${how}` };
  }
  const match = /^v(\d+\.\d+\.\d+)\s*$/.exec(result.stdout ?? "");
  if (!match) {
    return { ok: false, reason: `${path} --version printed no v<major>.<minor>.<patch> version` };
  }
  return { ok: true, version: match[1] };
}
