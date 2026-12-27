import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { HELP_TEXT, WORKSPACE_PROBE_SCHEMA_VERSION } from "./cli.ts";

const PACKAGE_JSON_PATH = fileURLToPath(new URL("../package.json", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("./server.ts", import.meta.url));

describe("host-inspect CLI and MCP parity", () => {
  it("keeps package.json bin, HELP_TEXT flags, and server.ts workspace tool aligned", async () => {
    const [pkgRaw, serverSource] = await Promise.all([
      readFile(PACKAGE_JSON_PATH, "utf8"),
      readFile(SERVER_PATH, "utf8"),
    ]);
    const pkg = JSON.parse(pkgRaw) as { bin?: Record<string, string> };

    assert.equal(pkg.bin?.["host-inspect-cli"], "./dist/cli-bin.js");
    assert.equal(pkg.bin?.["host-inspect-mcp"], "./dist/index.js");
    assert.equal(WORKSPACE_PROBE_SCHEMA_VERSION, "preflight.workspace-probe.v1");

    assert.ok(serverSource.includes("get_git_workspaces"));
    assert.ok(serverSource.includes("includeClean"));
    assert.ok(serverSource.includes("maxRepos"));

    for (const flag of [
      "--config",
      "--version",
      "--help",
      "--format",
      "--target",
      "--repo-slug",
      "--include-clean",
      "--max-repos",
      "--timeout-ms",
    ]) {
      assert.ok(HELP_TEXT.includes(flag), `HELP_TEXT missing ${flag}`);
    }
  });
});
