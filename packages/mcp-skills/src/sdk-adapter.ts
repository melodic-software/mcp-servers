import type { McpServer, ResourceMetadata } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { SKILLS_EXTENSION_ID, type SkillCatalog } from "./catalog.ts";

export interface RegisterSkillCatalogOptions {
  /**
   * Whether to advertise the SEP-2640 `io.modelcontextprotocol/skills` Beta capability and
   * register `skills/list` + `skills/get` JSON-RPC handlers. Defaults to `true`.
   */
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

/**
 * Registers a loaded {@link SkillCatalog} onto an `@modelcontextprotocol/sdk` {@link McpServer}.
 *
 * - Every file in `catalog.resources` is registered as a `skill://` resource via
 *   `server.registerResource(...)`, so clients supporting standard MCP `resources/list` and
 *   `resources/read` can discover and read all skill files.
 * - Unless `options.enableSkillsExtension` is `false`, advertises the SEP-2640 Beta capability
 *   `extensions["io.modelcontextprotocol/skills"]` and registers `skills/list` and `skills/get`
 *   request handlers on the underlying low-level `Server`.
 */
export function registerSkillCatalog(
  server: McpServer,
  catalog: SkillCatalog,
  options: RegisterSkillCatalogOptions = {},
): void {
  const { enableSkillsExtension = true } = options;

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
