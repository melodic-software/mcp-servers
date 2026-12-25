#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { ALLOW_DISPATCH_ENV_VAR } from "./config.ts";
import { createCloudDelegateServer } from "./server.ts";
import { writeStderr } from "./stderr.ts";

function parseStartupOptions(argv: readonly string[]): {
  readonly allowDispatch: boolean;
  readonly configPath?: string | undefined;
} {
  let allowDispatch = process.env[ALLOW_DISPATCH_ENV_VAR]?.trim().toLowerCase() === "true";
  let configPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--allow-dispatch") {
      allowDispatch = true;
    } else if (arg === "--config") {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error("Missing value for --config");
      }
      configPath = next;
      i += 1;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else {
      throw new Error(`Unknown flag "${arg}"`);
    }
  }

  return { allowDispatch, configPath };
}

async function main(): Promise<void> {
  const { allowDispatch, configPath } = parseStartupOptions(process.argv.slice(2));
  const server = createCloudDelegateServer({ allowDispatch, configPath });
  await server.connect(new StdioServerTransport());
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  writeStderr(`cloud-delegate-mcp failed to start: ${message}`);
  process.exitCode = 1;
}
