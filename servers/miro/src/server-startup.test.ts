import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { MISSING_TOKEN_MESSAGE } from "./miro-client.ts";

const ENTRYPOINT = fileURLToPath(new URL("./index.ts", import.meta.url));
const PATH_ENV_VAR = "PATH";

async function probeStdioServer(envOverrides: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRYPOINT],
    env: {
      PATH: process.env[PATH_ENV_VAR] ?? "",
      ...envOverrides,
    },
  });
  const client = new Client({ name: "miro-startup-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    const resources = await client.listResources();
    const callResult = await client.callTool({ name: "miro_list_boards", arguments: {} });
    return { tools, resources, callResult };
  } finally {
    await client.close();
  }
}

describe("miro-mcp stdio entrypoint without MIRO_API_TOKEN", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, string>]> = [
    ["variable absent", {}],
    ["empty string", { MIRO_API_TOKEN: "" }],
    ["whitespace only", { MIRO_API_TOKEN: "   " }],
  ];

  for (const [label, envOverrides] of cases) {
    it(`starts, lists tools and skill:// resources, and returns setup guidance: ${label}`, async () => {
      const { tools, resources, callResult } = await probeStdioServer(envOverrides);
      assert.equal(tools.tools.length, 16);
      assert.equal(
        resources.resources.some((r) => r.uri === "skill://miro-boards/SKILL.md"),
        true,
      );
      assert.equal(callResult.isError, true);
      assert.ok(JSON.stringify(callResult.content).includes(MISSING_TOKEN_MESSAGE));
    });
  }
});
