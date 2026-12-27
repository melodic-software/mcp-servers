import { McpServer, type ResourceMetadata } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type CallToolResult,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { loadSkillCatalog, SKILLS_EXTENSION_ID, type SkillCatalog } from "./catalog.ts";

export interface RegisterSkillCatalogOptions {
  readonly enableSkillsExtension?: boolean;
}

export interface SkillServerMetadata {
  readonly name: string;
  readonly version: string;
  readonly instructions: string;
  readonly defaultSkillsDir: string;
}

export interface SkillServerOptions {
  readonly skillsDir?: string | undefined;
  readonly skillCatalog?: SkillCatalog | undefined;
  readonly enableSkillsExtension?: boolean | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

export function writeStderr(message: string): void {
  process.stderr.write(`${message}\n`);
}

export function jsonResponse(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

export function structuredJsonResponse(data: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

export function errorResponse(payload: string | object): CallToolResult {
  return {
    content: [
      { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
    ],
    isError: true,
  };
}

export function createMcpServerWithSkills(
  meta: SkillServerMetadata,
  options: SkillServerOptions,
  registerTools: (server: McpServer) => void,
): McpServer {
  const server = new McpServer(
    { name: meta.name, version: meta.version },
    { instructions: meta.instructions },
  );

  registerTools(server);

  const catalog =
    options.skillCatalog ??
    loadSkillCatalog(options.skillsDir ?? meta.defaultSkillsDir, {
      log: options.log ?? writeStderr,
      logPrefix: meta.name,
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

const SkillsListRequestSchema = z.object({
  method: z.literal("skills/list"),
  params: z
    .object({
      cursor: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

const SkillsGetRequestSchema = z.object({
  method: z.literal("skills/get"),
  params: z
    .object({
      uri: z.string(),
    })
    .passthrough(),
});

function ensureEmptyResourceHandlers(server: McpServer): void {
  try {
    server.server.assertCanSetRequestHandler("resources/list");
  } catch {
    return;
  }
  server.server.registerCapabilities({ resources: {} });
  server.server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [],
  }));
  server.server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [],
  }));
  server.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${request.params.uri}`);
  });
}

export function registerSkillCatalog(
  server: McpServer,
  catalog: SkillCatalog,
  options: RegisterSkillCatalogOptions = {},
): void {
  const { enableSkillsExtension = true } = options;

  if (catalog.resources.length === 0) {
    ensureEmptyResourceHandlers(server);
  } else {
    for (const resource of catalog.resources) {
      const metadata: ResourceMetadata = {
        mimeType: resource.mimeType,
        size: resource.size,
        ...(resource.description === undefined ? {} : { description: resource.description }),
      };

      server.registerResource(resource.name, resource.uri, metadata, async (uri) => {
        const content = catalog.read(uri.href);
        if (content === undefined) {
          throw new McpError(ErrorCode.InvalidParams, `Resource not found: ${uri.href}`);
        }
        return {
          contents: [
            {
              uri: content.uri,
              mimeType: content.mimeType,
              text: content.text,
            },
          ],
        };
      });
    }
  }

  if (enableSkillsExtension) {
    server.server.registerCapabilities({
      extensions: {
        [SKILLS_EXTENSION_ID]: {},
      },
    });

    server.server.setRequestHandler(SkillsListRequestSchema, async () => ({
      skills: catalog.skills,
    }));

    server.server.setRequestHandler(SkillsGetRequestSchema, async (request) => {
      const skill = catalog.get(request.params.uri);
      if (skill === undefined) {
        throw new McpError(ErrorCode.InvalidParams, "Skill not found");
      }
      return { skill };
    });
  }
}
