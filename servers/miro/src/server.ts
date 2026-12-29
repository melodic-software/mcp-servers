import { fileURLToPath } from "node:url";

import {
  createHttpDescriptor,
  createStdioDescriptor,
  type ServerDescriptor,
} from "@melodic-software/harness-registrar";
import type { SkillCatalog } from "@melodic-software/mcp-skills";
import { createMcpServerWithSkills } from "@melodic-software/mcp-skills/sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { createMiroClients, type MiroClients } from "./miro-client.ts";
import { registerBoardTools } from "./tools/boards.ts";
import { registerConnectorTools } from "./tools/connectors.ts";
import { registerFrameTools } from "./tools/frames.ts";
import { registerOverlapTools } from "./tools/overlaps.ts";
import { registerStickyNoteTools } from "./tools/sticky-notes.ts";
import { registerTagTools } from "./tools/tags.ts";

export const SERVER_NAME = "miro-mcp";
export const SERVER_VERSION = "0.3.0";

export const DEFAULT_SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
export const DEFAULT_ENTRY_PATH = fileURLToPath(new URL("../dist/index.js", import.meta.url));

const SERVER_INSTRUCTIONS =
  "Reads and edits Miro boards: boards, sticky notes, frames, tags, connectors, " +
  "and overlap detection. " +
  "Search these tools when the user names a Miro board or asks to lay out a " +
  "brainstorming, architecture, or diagram board in Miro. " +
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
  const { api, lowLevel } = options.clients ?? createMiroClients(options.token);

  return createMcpServerWithSkills(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
      instructions: SERVER_INSTRUCTIONS,
      defaultSkillsDir: DEFAULT_SKILLS_DIR,
    },
    options,
    (server) => {
      registerBoardTools(server, api, lowLevel);
      registerStickyNoteTools(server, api, lowLevel);
      registerFrameTools(server, api);
      registerTagTools(server, api);
      registerConnectorTools(server, lowLevel);
      registerOverlapTools(server, api);
    },
  );
}

export interface CreateMiroDescriptorOptions {
  readonly name?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: string;
  readonly oauth?: boolean;
  readonly emitsUserInteractionMeta?: boolean;
}

/**
 * Creates a `@melodic-software/harness-registrar` descriptor for this Miro MCP server.
 */
export function createMiroDescriptor(options: CreateMiroDescriptorOptions = {}): ServerDescriptor {
  const isDefaultLaunch =
    options.url === undefined && options.command === undefined && options.args === undefined;
  const { emitsUserInteractionMeta = isDefaultLaunch ? true : undefined } = options;
  const common = {
    name: options.name ?? "miro",
    description: "Miro MCP server for boards, sticky notes, shapes, frames, connectors, and tags.",
    capabilities: {
      requiresInteractiveApproval: true,
      ...(emitsUserInteractionMeta === undefined ? {} : { emitsUserInteractionMeta }),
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
    command: options.command ?? process.execPath,
    args: options.args ?? [DEFAULT_ENTRY_PATH],
    ...(options.env === undefined ? {} : { env: options.env }),
  });
}

export {
  createMiroClients,
  isTokenUnset,
  MISSING_TOKEN_MESSAGE,
  type MiroClients,
} from "./miro-client.ts";
