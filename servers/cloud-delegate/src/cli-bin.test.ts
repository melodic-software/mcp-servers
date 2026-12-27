import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { TEST_REPOSITORY, TEST_WORKFLOW } from "./test-support/config.ts";

const ENTRYPOINT = fileURLToPath(new URL("./cli-bin.ts", import.meta.url));

describe("cloud-delegate CLI entrypoint", () => {
  let folder = "";

  before(async () => {
    folder = await mkdtemp(join(tmpdir(), "cloud-delegate-"));
    await writeFile(
      join(folder, "config.json"),
      JSON.stringify({
        repositories: [TEST_REPOSITORY],
        allowedWorkflows: [TEST_WORKFLOW],
        ghCommand: join(folder, "missing-gh"),
        apiReserve: 0,
      }),
    );
  });

  after(() => rm(folder, { recursive: true }));

  function readErrorCode(args: readonly string[], env: Record<string, string>): Promise<unknown> {
    const command = [ENTRYPOINT, ...args, "--config", join(folder, "config.json")];
    return new Promise((resolve) => {
      execFile(process.execPath, command, { env }, (_error, _stdout, stderr) =>
        resolve(JSON.parse(stderr).code),
      );
    });
  }

  it("takes the same environment opt-ins as the MCP server", async () => {
    const dispatch = ["dispatch", "--repo", TEST_REPOSITORY, "--workflow", TEST_WORKFLOW];
    const remove = ["delete", "--repo", TEST_REPOSITORY, "--run", "7", "--confirm"];
    const dispatchOptIn = { CLOUD_DELEGATE_DISPATCH_ENABLED: "true" };
    const deleteOptIn = { CLOUD_DELEGATE_DELETE_ENABLED: "true" };
    assert.deepEqual(
      await Promise.all([
        readErrorCode(dispatch, {}),
        readErrorCode(dispatch, deleteOptIn),
        readErrorCode(dispatch, dispatchOptIn),
        readErrorCode(remove, {}),
        readErrorCode(remove, dispatchOptIn),
        readErrorCode(remove, deleteOptIn),
      ]),
      [
        "POLICY_DENIED",
        "POLICY_DENIED",
        "UPSTREAM_FAILED",
        "POLICY_DENIED",
        "POLICY_DENIED",
        "UPSTREAM_FAILED",
      ],
    );
  });
});
