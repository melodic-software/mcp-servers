import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { EMPTY_SKILL_CATALOG, loadSkillCatalog, SKILLS_EXTENSION_ID } from "./catalog.ts";
import {
  createMcpServerWithSkills,
  errorResponse,
  jsonResponse,
  registerSkillCatalog,
  structuredJsonResponse,
} from "./sdk-adapter.ts";

const sha256 = (text: string): string =>
  `sha256:${createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex")}`;

const SkillSchema = z.object({
  uri: z.string(),
  frontmatter: z.record(z.string(), z.union([z.string(), z.boolean()])),
  resources: z.array(
    z.object({
      uri: z.string(),
      digest: z.string(),
      size: z.number(),
    }),
  ),
});

const SkillsListResultSchema = z.object({ skills: z.array(SkillSchema) });

const SkillsGetResultSchema = z.object({ skill: SkillSchema });

async function connectPair(
  catalog: ReturnType<typeof loadSkillCatalog>,
  options?: Parameters<typeof registerSkillCatalog>[2],
) {
  const server = new McpServer({ name: "test-skills-server", version: "0.1.0" });
  registerSkillCatalog(server, catalog, options);

  const client = new Client({ name: "test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

async function withSkillTree(
  files: Record<string, string>,
  run: (catalog: ReturnType<typeof loadSkillCatalog>) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "mcp-skills-sdk-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, ...relPath.split("/"));
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf8");
    }
    await run(loadSkillCatalog(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("registerSkillCatalog with @modelcontextprotocol/sdk over InMemoryTransport", () => {
  it("exposes skill:// resources, SEP-2640 capability, skills/list, and skills/get", async () => {
    const alphaSkillText =
      "---\nname: alpha-guide\ndescription: Guide for alpha workflows.\nuser-invocable: true\n---\n\n# Alpha\n";
    const alphaRefText = "# Reference\n\nDetails for alpha.\n";
    const files = {
      "alpha-guide/SKILL.md": alphaSkillText,
      "alpha-guide/reference/details.md": alphaRefText,
    };
    await withSkillTree(files, async (catalog) => {
      const { client, close } = await connectPair(catalog);
      try {
        const capabilities = client.getServerCapabilities();
        assert.ok(capabilities?.resources !== undefined, "server advertises resources capability");
        assert.deepEqual(capabilities?.extensions?.[SKILLS_EXTENSION_ID], {});

        const listedResources = await client.listResources();
        assert.deepEqual(
          listedResources.resources.map((resource) => ({
            uri: resource.uri,
            name: resource.name,
            mimeType: resource.mimeType,
            size: resource.size,
            ...(resource.description === undefined ? {} : { description: resource.description }),
          })),
          [
            {
              uri: "skill://alpha-guide/SKILL.md",
              name: "alpha-guide",
              description: "Guide for alpha workflows.",
              mimeType: "text/markdown",
              size: Buffer.byteLength(alphaSkillText, "utf8"),
            },
            {
              uri: "skill://alpha-guide/reference/details.md",
              name: "alpha-guide/reference/details.md",
              mimeType: "text/markdown",
              size: Buffer.byteLength(alphaRefText, "utf8"),
            },
          ],
        );

        const readMain = await client.readResource({ uri: "skill://alpha-guide/SKILL.md" });
        assert.deepEqual(readMain.contents, [
          {
            uri: "skill://alpha-guide/SKILL.md",
            mimeType: "text/markdown",
            text: alphaSkillText,
          },
        ]);

        const readRef = await client.readResource({
          uri: "skill://alpha-guide/reference/details.md",
        });
        assert.deepEqual(readRef.contents, [
          {
            uri: "skill://alpha-guide/reference/details.md",
            mimeType: "text/markdown",
            text: alphaRefText,
          },
        ]);

        await assert.rejects(
          () => client.readResource({ uri: "skill://alpha-guide/missing.md" }),
          /not found/i,
        );

        const skillsList = await client.request(
          { method: "skills/list", params: {} },
          SkillsListResultSchema,
        );
        assert.equal(skillsList.skills.length, 1);
        const skill = skillsList.skills[0];
        assert.ok(skill !== undefined);
        assert.equal(skill.uri, "skill://alpha-guide/SKILL.md");
        assert.deepEqual(skill.frontmatter, {
          name: "alpha-guide",
          description: "Guide for alpha workflows.",
          "user-invocable": true,
        });
        assert.deepEqual(skill.resources, [
          {
            uri: "skill://alpha-guide/SKILL.md",
            digest: sha256(alphaSkillText),
            size: Buffer.byteLength(alphaSkillText, "utf8"),
          },
          {
            uri: "skill://alpha-guide/reference/details.md",
            digest: sha256(alphaRefText),
            size: Buffer.byteLength(alphaRefText, "utf8"),
          },
        ]);

        const fetched = await client.request(
          { method: "skills/get", params: { uri: "skill://alpha-guide/SKILL.md" } },
          SkillsGetResultSchema,
        );
        assert.deepEqual(fetched.skill, skill);

        for (const badUri of [
          "skill://missing/SKILL.md",
          "skill://alpha-guide/reference/details.md",
          "skill://alpha-guide/reference/../SKILL.md",
        ]) {
          await assert.rejects(
            () =>
              client.request(
                { method: "skills/get", params: { uri: badUri } },
                SkillsGetResultSchema,
              ),
            /Skill not found/,
          );
        }
      } finally {
        await close();
      }
    });
  });

  it("handles an empty catalog cleanly with resources capability and empty lists", async () => {
    const { client, close } = await connectPair(EMPTY_SKILL_CATALOG);
    try {
      const capabilities = client.getServerCapabilities();
      assert.ok(capabilities?.resources !== undefined, "server advertises resources capability");
      assert.deepEqual(capabilities?.extensions?.[SKILLS_EXTENSION_ID], {});

      const listedResources = await client.listResources();
      assert.deepEqual(listedResources.resources, []);

      const listedTemplates = await client.listResourceTemplates();
      assert.deepEqual(listedTemplates.resourceTemplates, []);

      await assert.rejects(
        () => client.readResource({ uri: "skill://missing/SKILL.md" }),
        /not found/i,
      );

      const skillsList = await client.request(
        { method: "skills/list", params: {} },
        SkillsListResultSchema,
      );
      assert.deepEqual(skillsList.skills, []);
    } finally {
      await close();
    }
  });

  it("allows opting out of the SEP-2640 extension while still serving skill:// resources", async () => {
    const files = {
      "alpha-guide/SKILL.md": "---\nname: alpha-guide\ndescription: Guide.\n---\n\nBody.\n",
    };
    await withSkillTree(files, async (catalog) => {
      const { client, close } = await connectPair(catalog, { enableSkillsExtension: false });
      try {
        const capabilities = client.getServerCapabilities();
        assert.equal(capabilities?.extensions?.[SKILLS_EXTENSION_ID], undefined);
        const resources = await client.listResources();
        assert.equal(resources.resources.length, 1);
      } finally {
        await close();
      }
    });
  });

  it("bootstraps an MCP server with tools, skills, and shared JSON/error responses", async () => {
    const files = {
      "alpha-guide/SKILL.md": "---\nname: alpha-guide\ndescription: Guide.\n---\n\nBody.\n",
    };
    await withSkillTree(files, async (catalog) => {
      const server = createMcpServerWithSkills(
        {
          name: "shared-bootstrap-test",
          version: "1.0.0",
          instructions: "Test instructions",
          defaultSkillsDir: "/unused",
        },
        { skillCatalog: catalog },
        (s) => {
          s.registerTool("ping", { description: "Ping" }, async () =>
            structuredJsonResponse({ ok: true }),
          );
        },
      );
      const client = new Client({ name: "shared-bootstrap-client", version: "1.0.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      try {
        const listed = await client.listTools();
        assert.deepEqual(
          listed.tools.map((t) => t.name),
          ["ping"],
        );
        const resources = await client.listResources();
        assert.equal(resources.resources.length, 1);
        assert.deepEqual(jsonResponse({ a: 1 }), {
          content: [{ type: "text", text: '{"a":1}' }],
        });
        assert.deepEqual(errorResponse("boom"), {
          content: [{ type: "text", text: "boom" }],
          isError: true,
        });
        assert.deepEqual(errorResponse({ code: "ERR" }), {
          content: [{ type: "text", text: '{"code":"ERR"}' }],
          isError: true,
        });
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    });
  });
});
