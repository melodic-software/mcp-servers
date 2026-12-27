#!/usr/bin/env node
import { writeStderr } from "@melodic-software/mcp-skills/sdk";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import {
  ALLOW_DELETE_OPTION,
  ALLOW_DISPATCH_OPTION,
  isDeleteEnabledFromEnv,
  isDispatchEnabledFromEnv,
  loadCloudDelegateConfig,
} from "./config.ts";
import { createCloudDelegateServer } from "./server.ts";

function parseStartupOptions(argv: readonly string[]): {
  readonly allowDispatch: boolean;
  readonly allowDelete: boolean;
  readonly configPath?: string | undefined;
} {
  let allowDispatch = isDispatchEnabledFromEnv(process.env);
  let allowDelete = isDeleteEnabledFromEnv(process.env);
  let configPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === `--${ALLOW_DISPATCH_OPTION}`) {
      allowDispatch = true;
    } else if (arg === `--${ALLOW_DELETE_OPTION}`) {
      allowDelete = true;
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

  return { allowDispatch, allowDelete, configPath };
}

async function main(): Promise<void> {
  const { allowDispatch, allowDelete, configPath } = parseStartupOptions(process.argv.slice(2));
  const config = await loadCloudDelegateConfig({ configPath });
  const server = createCloudDelegateServer({ allowDispatch, allowDelete, config });
  await server.connect(new StdioServerTransport());
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  writeStderr(`cloud-delegate-mcp failed to start: ${message}`);
  process.exitCode = 1;
}
