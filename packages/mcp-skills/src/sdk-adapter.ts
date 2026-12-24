import type { McpServer, ResourceMetadata } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { SKILLS_EXTENSION_ID, type SkillCatalog } from "./catalog.ts";

export interface RegisterSkillCatalogOptions {
  readonly enableSkillsExtension?: boolean;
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
