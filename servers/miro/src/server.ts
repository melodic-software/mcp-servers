import { fileURLToPath } from "node:url";

import {
  createHttpDescriptor,
  createStdioDescriptor,
  type ServerDescriptor,
} from "@melodic-software/harness-registrar";
import { loadSkillCatalog, type SkillCatalog } from "@melodic-software/mcp-skills";
import { registerSkillCatalog } from "@melodic-software/mcp-skills/sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { createMiroClients, type MiroClients } from "./miro-client.ts";
import { writeStderr } from "./stderr.ts";
import { registerBoardTools } from "./tools/boards.ts";
import { registerBulkTools } from "./tools/bulk.ts";
import { registerConnectorTools } from "./tools/connectors.ts";
import { registerFrameTools } from "./tools/frames.ts";
import { registerOverlapTools } from "./tools/overlaps.ts";
import { registerStickyNoteTools } from "./tools/sticky-notes.ts";
import { registerTagTools } from "./tools/tags.ts";

export const SERVER_NAME = "miro-mcp";
export const SERVER_VERSION = "0.3.0";

export const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));

const SERVER_INSTRUCTIONS =
  "Reads and edits Miro boards: boards, sticky notes, frames, tags and connectors, " +
  "plus bulk sticky-note creation and overlap detection. " +
  "Search these tools when the user names a Miro board or asks to lay out an " +
  "EventStorming, brainstorming or diagram board in Miro. " +
  "Every call needs a MIRO_API_TOKEN environment variable; without one, the tool returns " +
  "an error explaining how to configure it.";

export interface CreateMiroServerOptions {
  /** Override the Miro API token instead of reading `process.env.MIRO_API_TOKEN`. */
  readonly token?: string | undefined;
  /** Inject prebuilt Miro clients (primarily for testing). */
  readonly clients?: MiroClients | undefined;
  /** Override the directory containing bundled SEP-2640 skills. */
  readonly skillsDir?: string | undefined;
  /** Inject a preloaded SEP-2640 skill catalog instead of reading `skillsDir`. */
  readonly skillCatalog?: SkillCatalog | undefined;
  /** Whether to advertise the SEP-2640 `io.modelcontextprotocol/skills` Beta capability. */
  readonly enableSkillsExtension?: boolean | undefined;
  /** Diagnostic log sink for skill catalog warnings (defaults to stderr). */
  readonly log?: ((line: string) => void) | undefined;
}

export function createMiroServer(options: CreateMiroServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  );

  const { api, lowLevel } = options.clients ?? createMiroClients(options.token);

  registerBoardTools(server, api, lowLevel);
  registerStickyNoteTools(server, api, lowLevel);
  registerFrameTools(server, api);
  registerTagTools(server, api);
  registerConnectorTools(server, lowLevel);
  registerBulkTools(server, api);
  registerOverlapTools(server, api);

  const catalog =
    options.skillCatalog ??
    loadSkillCatalog(options.skillsDir ?? DEFAULT_SKILLS_DIR, {
      log: options.log ?? writeStderr,
      logPrefix: SERVER_NAME,
    });

  registerSkillCatalog(
    server,
    catalog,
    options.enableSkillsExtension === undefined
      ? {}
      : { enableSkillsExtension: options.enableSkillsExtension },
  );

  return server;
}

export interface CreateMiroDescriptorOptions {
  readonly name?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly oauth?: boolean;
}

/**
 * Creates a `@melodic-software/harness-registrar` descriptor for this Miro MCP server.
 */
export function createMiroDescriptor(options: CreateMiroDescriptorOptions = {}): ServerDescriptor {
  const common = {
    name: options.name ?? "miro",
    description: "Miro MCP server for boards, sticky notes, shapes, frames, connectors, and tags.",
    capabilities: {
      requiresInteractiveApproval: true,
      eagerContextWarning: true,
    },
  };
  if (options.url !== undefined) {
    return createHttpDescriptor({
      ...common,
      url: options.url,
      ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
    });
  }
  return createStdioDescriptor({
    ...common,
    command: options.command ?? "npx",
    args: options.args ?? ["-y", "@melodic-software/miro-mcp"],
    ...(options.env === undefined ? {} : { env: options.env }),
  });
}

export {
  createMiroClients,
  isTokenUnset,
  MISSING_TOKEN_MESSAGE,
  type MiroClients,
} from "./miro-client.ts";
