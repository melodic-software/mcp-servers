import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ENTRYPOINT = fileURLToPath(new URL("./index.ts", import.meta.url));
const PATH_ENV_VAR = "PATH";

describe("host-inspect-mcp stdio entrypoint without config file", () => {
  it("starts cleanly with implicit local fallback, lists 4 tools, and inspects local health", async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [ENTRYPOINT],
      env: {
        PATH: process.env[PATH_ENV_VAR] ?? "",
        HOME: "/nonexistent-host-inspect-test-home",
      },
    });
    const client = new Client({ name: "host-inspect-startup-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 4);

      const resources = await client.listResources();
      assert.equal(
        resources.resources.some((r) => r.uri === "skill://host-inspect/SKILL.md"),
        true,
      );

      const health = await client.callTool({ name: "get_host_health", arguments: {} });
      assert.equal(health.isError ?? false, false);
      const content = health.content as Array<{ type: string; text?: string }>;
      const parsed = JSON.parse(content[0]?.text ?? "{}") as {
        configSource: string;
        results: Array<{ target: string; online: boolean; cpuCount?: number }>;
      };
      assert.equal(parsed.configSource, "implicit-local");
      assert.equal(parsed.results.length, 1);
      assert.equal(parsed.results[0]?.target, "local");
      assert.equal(parsed.results[0]?.online, true);
      assert.ok((parsed.results[0]?.cpuCount ?? 0) >= 1);

      const procs = await client.callTool({
        name: "get_active_processes",
        arguments: { limit: 3 },
      });
      assert.equal(procs.isError ?? false, false);
      const procContent = procs.content as Array<{ type: string; text?: string }>;
      const procParsed = JSON.parse(procContent[0]?.text ?? "{}") as {
        results: Array<{ online: boolean; processes: unknown[] }>;
      };
      assert.equal(procParsed.results[0]?.online, true);
      assert.ok((procParsed.results[0]?.processes.length ?? 0) >= 1);
    } finally {
      await client.close();
    }
  });
});
