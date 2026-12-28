import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ENTRYPOINT = fileURLToPath(new URL("./index.ts", import.meta.url));
const PATH_ENV_VAR = "PATH";

function parseText<T>(result: Awaited<ReturnType<Client["callTool"]>>): T {
  const content = result.content as Array<{ type: string; text?: string }>;
  return JSON.parse(content[0]?.text ?? "{}") as T;
}

describe("cloud-delegate-mcp stdio entrypoint", () => {
  it("starts cleanly in read-only mode (7 tools) and enables all 11 tools with opt-in flags", async () => {
    const roTransport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRYPOINT],
      env: {
        PATH: process.env[PATH_ENV_VAR] ?? "",
        HOME: "/nonexistent-cloud-delegate-test-home",
      },
    });
    const roClient = new Client({ name: "cloud-delegate-startup-test", version: "0.0.0" });
    await roClient.connect(roTransport);
    try {
      assert.equal((await roClient.listTools()).tools.length, 7);
      const targets = parseText<{ source: string; allowDispatch: boolean; allowDelete: boolean }>(
        await roClient.callTool({ name: "list_cloud_targets", arguments: {} }),
      );
      assert.equal(targets.source, "empty");
      assert.equal(targets.allowDispatch, false);
      assert.equal(targets.allowDelete, false);
    } finally {
      await roClient.close();
    }

    const rwTransport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRYPOINT, "--allow-dispatch", "--allow-delete"],
      env: {
        PATH: process.env[PATH_ENV_VAR] ?? "",
        HOME: "/nonexistent-cloud-delegate-test-home",
      },
    });
    const rwClient = new Client({ name: "cloud-delegate-rw-startup-test", version: "0.0.0" });
    await rwClient.connect(rwTransport);
    try {
      assert.equal((await rwClient.listTools()).tools.length, 11);
    } finally {
      await rwClient.close();
    }
  });
});
