#!/usr/bin/env node
import { writeStderr } from "@melodic-software/mcp-skills/sdk";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createHostInspectServer } from "./server.ts";

async function main(): Promise<void> {
  const server = createHostInspectServer();
  await server.connect(new StdioServerTransport());
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  writeStderr(`host-inspect-mcp failed to start: ${message}`);
  process.exitCode = 1;
}
