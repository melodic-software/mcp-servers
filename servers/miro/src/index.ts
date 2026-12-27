#!/usr/bin/env node
import { writeStderr } from "@melodic-software/mcp-skills/sdk";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { createMiroServer } from "./server.ts";

async function main(): Promise<void> {
  const server = createMiroServer();
  await server.connect(new StdioServerTransport());
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  writeStderr(`miro-mcp failed to start: ${message}`);
  process.exitCode = 1;
}
