import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createRegistrar,
  type EnvPort,
  type ExecPort,
  type FsPort,
  RegistrarError,
  USER_INTERACTION_META_KEY,
} from "@melodic-software/harness-registrar";
import { SKILLS_EXTENSION_ID } from "@melodic-software/mcp-skills";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { MISSING_TOKEN_MESSAGE } from "./miro-client.ts";
import { createMiroDescriptor, createMiroServer } from "./server.ts";
import { soleElement } from "./test-support/assertions.ts";

const FrontmatterSchema = z
  .object({
    name: z.string(),
    description: z.string(),
  })
  .catchall(z.union([z.string(), z.boolean()]));

const SkillSchema = z.object({
  uri: z.string(),
  frontmatter: FrontmatterSchema,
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

const EXPECTED_TOOLS = [
  "miro_attach_tag",
  "miro_create_board",
  "miro_create_connector",
  "miro_create_frame",
  "miro_create_sticky_notes",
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

async function connectServer() {
  const logs: string[] = [];
  const server = createMiroServer({ token: "", log: (line) => logs.push(line) });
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
    const { client, logs, close } = await connectServer();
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
      const skillResource = soleElement(listedResources.resources);
      assert.equal(skillResource.uri, "skill://miro-boards/SKILL.md");
      assert.equal(skillResource.name, "miro-boards");
      assert.equal(skillResource.mimeType, "text/markdown");

      const readSkill = await client.readResource({ uri: "skill://miro-boards/SKILL.md" });
      const firstContent = soleElement(readSkill.contents);
      assert.ok("text" in firstContent);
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
    const { client, close } = await connectServer();
    try {
      const result = await client.callTool({ name: "miro_list_boards", arguments: {} });
      assert.equal(result.isError, true);
      assert.ok(JSON.stringify(result.content).includes(MISSING_TOKEN_MESSAGE));
    } finally {
      await close();
    }
  });

  it("rejects a tag color the Miro create-tag API does not accept before calling Miro", async () => {
    const { client, close } = await connectServer();
    const createTag = async (color: string) => {
      const result = await client.callTool({
        name: "miro_create_tag",
        arguments: { board_id: "b1", title: "T", color },
      });
      return JSON.stringify(result.content);
    };
    try {
      const orange = await createTag("orange");
      assert.match(orange, /color/);
      assert.equal(orange.includes(MISSING_TOKEN_MESSAGE), false);
      assert.ok((await createTag("black")).includes(MISSING_TOKEN_MESSAGE));
    } finally {
      await close();
    }
  });

  it("attaches anthropic/requiresUserInteraction _meta to all 10 mutating tools and omits it on read-only tools", async () => {
    const { client, close } = await connectServer();
    try {
      const listedTools = await client.listTools();
      const isReadOnly = (tool: (typeof listedTools.tools)[number]): boolean =>
        typeof tool.annotations?.readOnlyHint === "boolean" && tool.annotations.readOnlyHint;
      const mutating = listedTools.tools.filter((tool) => !isReadOnly(tool));
      const readOnly = listedTools.tools.filter((tool) => isReadOnly(tool));

      assert.deepEqual(
        mutating.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
        [
          "miro_attach_tag",
          "miro_create_board",
          "miro_create_connector",
          "miro_create_frame",
          "miro_create_sticky_notes",
          "miro_create_tag",
          "miro_delete_board",
          "miro_delete_item",
          "miro_update_board",
          "miro_update_sticky_note",
        ],
      );
      assert.deepEqual(
        readOnly.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
        [
          "miro_detect_overlaps",
          "miro_get_board",
          "miro_get_frame_items",
          "miro_list_board_items",
          "miro_list_boards",
        ],
      );

      for (const tool of mutating) {
        assert.strictEqual(
          tool._meta?.[USER_INTERACTION_META_KEY],
          true,
          `${tool.name} must require interactive user approval`,
        );
      }
      for (const tool of readOnly) {
        assert.equal(
          tool._meta?.[USER_INTERACTION_META_KEY],
          undefined,
          `${tool.name} is read-only and must not require user interaction`,
        );
      }
    } finally {
      await close();
    }
  });
});

describe("createMiroDescriptor", () => {
  const exec: ExecPort = {
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };

  it("builds a default stdio descriptor using harness-registrar with ADR 0003 approval", () => {
    const descriptor = createMiroDescriptor();
    assert.equal(descriptor.name, "miro");
    assert.ok(descriptor.transport.kind === "stdio");
    assert.equal(descriptor.transport.command, "npx");
    assert.deepEqual(descriptor.transport.args, ["-y", "@melodic-software/miro-mcp"]);
    assert.equal(descriptor.capabilities?.eagerContextWarning, true);
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, true);
    assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, true);
  });

  it("requires approval without attesting to custom HTTP or stdio servers", () => {
    const shared = {
      name: "miro",
      description:
        "Miro MCP server for boards, sticky notes, shapes, frames, connectors, and tags.",
      capabilities: {
        requiresInteractiveApproval: true,
        eagerContextWarning: true,
      },
    };
    assert.deepEqual(createMiroDescriptor({ url: "https://mcp.example.com/mcp" }), {
      ...shared,
      transport: { kind: "http", url: "https://mcp.example.com/mcp" },
    });
    assert.deepEqual(createMiroDescriptor({ command: "node", args: [] }), {
      ...shared,
      transport: { kind: "stdio", command: "node", args: [] },
    });
  });

  for (const [key, options] of [
    ["url", { url: "https://example.com/mcp" }],
    ["command", { command: "custom-cmd" }],
    ["args", { args: ["custom-arg"] }],
  ] as const) {
    it(`preserves an explicit false metadata claim for custom ${key}`, () => {
      const descriptor = createMiroDescriptor({ ...options, emitsUserInteractionMeta: false });
      assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, false);
    });

    it(`requires attestation or an unsafe override on Claude Code for custom ${key}`, async () => {
      const registrar = createRegistrar({ exec });
      const descriptor = createMiroDescriptor(options);
      await assert.rejects(registrar.apply("claude-code", descriptor), {
        code: "UNVERIFIED_WRITE_SERVER",
      });
      assert.ok(descriptor.capabilities);
      assert.equal(Object.hasOwn(descriptor.capabilities, "emitsUserInteractionMeta"), false);

      const attested = createMiroDescriptor({ ...options, emitsUserInteractionMeta: true });
      assert.equal(attested.capabilities?.emitsUserInteractionMeta, true);
      assert.equal((await registrar.apply("claude-code", attested)).applied, true);

      const overridden = await registrar.apply("claude-code", descriptor, {
        unsafeAllowUnverifiedWrite: true,
      });
      assert.equal(overridden.applied, true);
      assert.match(
        overridden.plan.warnings.join("\n"),
        /Unsafe override.*emitsUserInteractionMeta/,
      );
    });
  }

  it("honors an explicit false metadata claim even for the default launch", async () => {
    const descriptor = createMiroDescriptor({ emitsUserInteractionMeta: false });
    assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, false);
    await assert.rejects(createRegistrar({ exec }).apply("claude-code", descriptor), {
      code: "UNVERIFIED_WRITE_SERVER",
    });
  });

  it("supports custom stdio command and env options", () => {
    const descriptor = createMiroDescriptor({
      name: "miro-custom",
      command: "node",
      args: ["./dist/index.js"],
      env: { MIRO_API_TOKEN: "placeholder" },
    });
    assert.equal(descriptor.name, "miro-custom");
    assert.ok(descriptor.transport.kind === "stdio");
    assert.equal(descriptor.transport.command, "node");
    assert.deepEqual(descriptor.transport.args, ["./dist/index.js"]);
    assert.deepEqual(descriptor.transport.env, { MIRO_API_TOKEN: "placeholder" });
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, true);
  });

  it("registers the default launch on Claude Code and requires an override elsewhere", async () => {
    const descriptor = createMiroDescriptor();
    const files = new Map<string, string>();
    const fs: FsPort = {
      async readFile(path) {
        return files.get(path);
      },
      async writeFileAtomic(path, content) {
        files.set(path, content);
      },
      async removePath(path) {
        return files.delete(path);
      },
    };
    const env: EnvPort = { homedir: () => "/virtual/user" };
    const registrar = createRegistrar({ exec, fs, env });

    const claudeResult = await registrar.apply("claude-code", descriptor);
    assert.equal(claudeResult.applied, true);

    const isUnverifiedWrite = (error: unknown): boolean =>
      error instanceof RegistrarError && error.code === "UNVERIFIED_WRITE_HARNESS";

    for (const harness of ["codex", "antigravity", "json"] as const) {
      await assert.rejects(() => registrar.apply(harness, descriptor), isUnverifiedWrite);
      const allowed = await registrar.apply(harness, descriptor, {
        unsafeAllowUnverifiedWrite: true,
      });
      assert.equal(allowed.applied, true);
    }
  });
});
