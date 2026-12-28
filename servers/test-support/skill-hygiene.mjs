import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkFrontmatterKeyOrder,
  checkSkillByteBudget,
  findDefaultNumbers,
  findUnknownTools,
} from "@melodic-software/mcp-skills";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const SKILL_BYTE_BUDGET = 2_048;
const DESCRIBED_DEFAULT = /\bdefault:\s*(\d+)\b/i;

async function readServedSkill(server, name) {
  const client = new Client({ name: "skill-hygiene", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    const { contents } = await client.readResource({ uri: `skill://${name}/SKILL.md` });
    const [resource] = contents;
    assert.equal(typeof resource?.text, "string");
    return { tools, text: resource.text };
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function numericDefaults({ inputSchema }) {
  return Object.values(inputSchema.properties ?? {}).flatMap((field) => {
    if (typeof field.default === "number") return [field.default];
    const match = DESCRIBED_DEFAULT.exec(field.description ?? "");
    return match ? [Number(match[1])] : [];
  });
}

export async function testServedSkill({ server, name, timeoutDefaults = [] }) {
  const { text, tools } = await readServedSkill(server, name);
  const toolNames = tools.map((tool) => tool.name);
  const fields = tools.flatMap(({ inputSchema }) => Object.keys(inputSchema.properties ?? {}));

  describe(name, () => {
    it("serves the standard frontmatter in order", () => {
      const parsed = checkFrontmatterKeyOrder(text);
      assert.ok("ok" in parsed, parsed.refused?.rule);
      assert.equal(parsed.fields.name, name);
    });

    it("names only registered tools", () => {
      assert.ok(toolNames.some((tool) => text.includes(`\`${tool}\``)));
      assert.deepEqual(findUnknownTools(text, toolNames, fields), []);
    });

    it("leaves numeric defaults to the server", () => {
      const numbers = tools.flatMap(numericDefaults);
      assert.ok(numbers.length > 0, "tools/list must provide numeric defaults");
      assert.deepEqual(findDefaultNumbers(text, numbers, { includeSeconds: false }), []);
      assert.deepEqual(findDefaultNumbers(text, timeoutDefaults), []);
    });

    it("stays within the skill byte budget", () => {
      const { bytes, maxBytes, ok } = checkSkillByteBudget(text, SKILL_BYTE_BUDGET);
      assert.ok(ok, `${bytes} bytes exceeds the ${maxBytes}-byte budget`);
    });
  });
  return text;
}
