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

describe("host-inspect-mcp stdio entrypoint without config file", () => {
  it("starts cleanly with implicit local fallback, lists 5 tools, and inspects local health and hygiene", async () => {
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
      assert.equal(tools.tools.length, 5);

      const resources = await client.listResources();
      assert.equal(
        resources.resources.some((r) => r.uri === "skill://host-inspect/SKILL.md"),
        true,
      );

      const health = await client.callTool({ name: "host_inspect_get_health", arguments: {} });
      assert.equal(health.isError ?? false, false);
      const parsed = parseText<{
        configSource: string;
        results: Array<{ target: string; online: boolean; cpuCount?: number }>;
      }>(health);
      assert.equal(parsed.configSource, "implicit-local");
      assert.equal(parsed.results.length, 1);
      assert.equal(parsed.results[0]?.target, "local");
      assert.equal(parsed.results[0]?.online, true);
      assert.ok((parsed.results[0]?.cpuCount ?? 0) >= 1);

      const procs = await client.callTool({
        name: "host_inspect_get_active_processes",
        arguments: { limit: 3 },
      });
      assert.equal(procs.isError ?? false, false);
      const procParsed = parseText<{
        results: Array<{ online: boolean; processes: unknown[] }>;
      }>(procs);
      assert.equal(procParsed.results[0]?.online, true);
      assert.ok((procParsed.results[0]?.processes.length ?? 0) >= 1);

      const hygiene = await client.callTool({
        name: "host_inspect_get_hygiene",
        arguments: {},
      });
      assert.equal(hygiene.isError ?? false, false);
      const hygieneParsed = parseText<{
        results: Array<{ target: string; online: boolean }>;
      }>(hygiene);
      assert.equal(hygieneParsed.results[0]?.target, "local");
      assert.equal(hygieneParsed.results[0]?.online, true);
    } finally {
      await client.close();
    }
  });
});
