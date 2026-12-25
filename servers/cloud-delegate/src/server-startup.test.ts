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
  it("starts cleanly in read-only mode without a config file and lists 5 tools + skill resource", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRYPOINT],
      env: {
        PATH: process.env[PATH_ENV_VAR] ?? "",
        HOME: "/nonexistent-cloud-delegate-test-home",
      },
    });
    const client = new Client({ name: "cloud-delegate-startup-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 5);

      const resources = await client.listResources();
      assert.equal(
        resources.resources.some((r) => r.uri === "skill://cloud-delegation/SKILL.md"),
        true,
      );

      const targets = parseText<{
        source: string;
        repositories: string[];
        allowDispatch: boolean;
      }>(await client.callTool({ name: "list_cloud_targets", arguments: {} }));
      assert.equal(targets.source, "empty");
      assert.deepEqual(targets.repositories, []);
      assert.equal(targets.allowDispatch, false);
    } finally {
      await client.close();
    }
  });

  it("registers all 9 tools when started with --allow-dispatch", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRYPOINT, "--allow-dispatch"],
      env: {
        PATH: process.env[PATH_ENV_VAR] ?? "",
        HOME: "/nonexistent-cloud-delegate-test-home",
      },
    });
    const client = new Client({ name: "cloud-delegate-dispatch-startup-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 9);
    } finally {
      await client.close();
    }
  });
});
