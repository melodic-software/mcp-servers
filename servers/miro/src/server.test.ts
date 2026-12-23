import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SKILLS_EXTENSION_ID } from "@melodic-software/mcp-skills";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { MISSING_TOKEN_MESSAGE } from "./miro-client.ts";
import { createMiroDescriptor, createMiroServer } from "./server.ts";

const FrontmatterSchema = z
  .object({
    name: z.string(),
    description: z.string(),
  })
  .catchall(z.union([z.string(), z.boolean()]));

const SkillsListResultSchema = z.object({
  skills: z.array(
    z.object({
      uri: z.string(),
      frontmatter: FrontmatterSchema,
      resources: z.array(
        z.object({
          uri: z.string(),
          digest: z.string(),
          size: z.number(),
        }),
      ),
    }),
  ),
});

const SkillsGetResultSchema = z.object({
  skill: z.object({
    uri: z.string(),
    frontmatter: FrontmatterSchema,
    resources: z.array(
      z.object({
        uri: z.string(),
        digest: z.string(),
        size: z.number(),
      }),
    ),
  }),
});

const EXPECTED_TOOLS = [
  "miro_attach_tag",
  "miro_bulk_create_sticky_notes",
  "miro_create_board",
  "miro_create_connector",
  "miro_create_frame",
  "miro_create_sticky_note",
  "miro_create_tag",
  "miro_delete_board",
  "miro_delete_item",
  "miro_detect_overlaps",
  "miro_get_board",
  "miro_get_frame_items",
  "miro_list_board_items",
  "miro_list_boards",
  "miro_update_board",
  "miro_update_sticky_note",
];

async function connectServer(token = "") {
  const logs: string[] = [];
  const server = createMiroServer({ token, log: (line) => logs.push(line) });
  const client = new Client({ name: "miro-server-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    logs,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

describe("createMiroServer", () => {
  it("registers all Miro tools, SEP-2640 skills, and skill:// resources without a token", async () => {
    const { client, logs, close } = await connectServer("");
    try {
      assert.deepEqual(logs, []);

      const capabilities = client.getServerCapabilities();
      assert.ok(capabilities?.tools !== undefined, "server advertises tools capability");
      assert.ok(capabilities?.resources !== undefined, "server advertises resources capability");
      assert.deepEqual(capabilities?.extensions?.[SKILLS_EXTENSION_ID], {});

      const listedTools = await client.listTools();
      const toolNames = listedTools.tools
        .map((tool) => tool.name)
        .sort((a, b) => a.localeCompare(b));
      assert.deepEqual(toolNames, EXPECTED_TOOLS);

      const listedResources = await client.listResources();
      assert.equal(listedResources.resources.length, 1);
      const skillResource = listedResources.resources[0];
      assert.ok(skillResource !== undefined);
      assert.equal(skillResource.uri, "skill://miro-boards/SKILL.md");
      assert.equal(skillResource.name, "miro-boards");
      assert.equal(skillResource.mimeType, "text/markdown");

      const readSkill = await client.readResource({ uri: "skill://miro-boards/SKILL.md" });
      assert.equal(readSkill.contents.length, 1);
      const firstContent = readSkill.contents[0];
      assert.ok(firstContent !== undefined && "text" in firstContent);
      assert.match(firstContent.text, /MIRO_API_TOKEN/);

      const skillsList = await client.request(
        { method: "skills/list", params: {} },
        SkillsListResultSchema,
      );
      assert.equal(skillsList.skills.length, 1);
      assert.equal(skillsList.skills[0]?.uri, "skill://miro-boards/SKILL.md");
      assert.equal(skillsList.skills[0]?.frontmatter.name, "miro-boards");

      const skillGet = await client.request(
        { method: "skills/get", params: { uri: "skill://miro-boards/SKILL.md" } },
        SkillsGetResultSchema,
      );
      assert.deepEqual(skillGet.skill, skillsList.skills[0]);
    } finally {
      await close();
    }
  });

  it("returns generic MIRO_API_TOKEN guidance on tool call when token is unset", async () => {
    const { client, close } = await connectServer("");
    try {
      const result = await client.callTool({ name: "miro_list_boards", arguments: {} });
      assert.equal(result.isError, true);
      assert.ok(JSON.stringify(result.content).includes(MISSING_TOKEN_MESSAGE));
    } finally {
      await close();
    }
  });
});

describe("createMiroDescriptor", () => {
  it("builds a default stdio descriptor using harness-registrar", () => {
    const descriptor = createMiroDescriptor();
    assert.equal(descriptor.name, "miro");
    assert.equal(descriptor.transport.kind, "stdio");
    if (descriptor.transport.kind === "stdio") {
      assert.equal(descriptor.transport.command, "npx");
      assert.deepEqual(descriptor.transport.args, ["-y", "@melodic-software/miro-mcp"]);
    }
    assert.equal(descriptor.capabilities?.eagerContextWarning, true);
  });

  it("supports custom stdio command and env options", () => {
    const descriptor = createMiroDescriptor({
      name: "miro-custom",
      command: "node",
      args: ["./dist/index.js"],
      env: { MIRO_API_TOKEN: "placeholder" },
    });
    assert.equal(descriptor.name, "miro-custom");
    assert.equal(descriptor.transport.kind, "stdio");
    if (descriptor.transport.kind === "stdio") {
      assert.equal(descriptor.transport.command, "node");
      assert.deepEqual(descriptor.transport.args, ["./dist/index.js"]);
      assert.deepEqual(descriptor.transport.env, { MIRO_API_TOKEN: "placeholder" });
    }
  });
});
