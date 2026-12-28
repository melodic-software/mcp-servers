import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import {
  checkFrontmatterKeyOrder,
  findCatalogCodes,
  findUnknownTools,
} from "@melodic-software/mcp-skills";

import { REFUSALS } from "../../src/kernel/policy/refusals.mjs";
import { defaultNumbersIn } from "../support/default-numbers.mjs";

const packageRoot = join(import.meta.dirname, "..", "..");
const SKILLS = ["choose-environment", "query-safely", "write-rows", "run-scripts"];
const LATER_TOOLS = ["script_dry_run", "script_commit", "apply_config"];

const skillDir = (name) => join(packageRoot, "skills", name);
const readSkill = (name) => readFileSync(join(skillDir(name), "SKILL.md"), "utf8");

const listedTools = JSON.parse(
  readFileSync(join(packageRoot, "test", "fixtures", "tools-list.json"), "utf8"),
).map((tool) => tool.name);

const FRONTMATTER_KEYS = ["name", "description", "disable-model-invocation"];
const knownTools = [...listedTools, ...LATER_TOOLS];
const refusalCodes = Object.keys(REFUSALS);
const refusalCodesIn = (text) => findCatalogCodes(text, refusalCodes);
const unknownToolsIn = (text) => findUnknownTools(text, knownTools);

describe("usage-skill detectors catch a planted violation", () => {
  it("finds a default number in milliseconds, in seconds and with a thousands separator", () => {
    assert.deepEqual(defaultNumbersIn("wait 30,000 ms, that is 30 seconds, for 1000 rows"), [
      "30000",
      "30",
      "1000",
    ]);
  });

  it("finds a refusal code from the catalog", () => {
    assert.deepEqual(refusalCodesIn("the call came back statement-refused"), ["statement-refused"]);
  });

  it("finds a backticked tool name the server does not list", () => {
    assert.deepEqual(unknownToolsIn("call `drop_table` after `query` and `list_objects`"), [
      "drop_table",
    ]);
  });

  it("finds a one-word tool name the server does not list, when a call names it", () => {
    assert.deepEqual(
      unknownToolsIn(
        "run `query`, then call `commit`; the `purge` tool clears it; report `committed`",
      ),
      ["commit", "purge"],
    );
  });
});

describe("usage skills served over MCP", () => {
  for (const name of SKILLS) {
    describe(name, () => {
      it("holds only SKILL.md, with the three-key frontmatter profile in order", () => {
        assert.deepEqual(
          readdirSync(skillDir(name)),
          ["SKILL.md"],
          "the skill directory holds exactly one file",
        );
        const text = readSkill(name);
        assert.notEqual(text.charCodeAt(0), 0xfeff, "no byte-order mark");
        assert.equal(text.includes("\r"), false, "LF line endings only");
        const parsed = checkFrontmatterKeyOrder(text, FRONTMATTER_KEYS);
        assert.ok("ok" in parsed, parsed.refused?.rule);
        assert.match(text, /\n---\n/, "the closing fence ends with a newline");
        const lines = text.split("\n").slice(1, 1 + FRONTMATTER_KEYS.length);
        assert.equal(Object.keys(parsed.fields).length, 3, "exactly three frontmatter keys");
        assert.equal(lines[0], `name: ${name}`, "name is plain and equals the directory");
        assert.match(name, /^[a-z0-9]+(-[a-z0-9]+)*$/, "name matches the Agent Skills pattern");
        assert.ok(name.length <= 64, "name is at most 64 characters");
        assert.match(
          lines[1],
          /^description: "[^"\\]+"$/,
          "description is double-quoted with no quote or backslash inside",
        );
        assert.equal(
          lines[2],
          "disable-model-invocation: false",
          "model invocation is written out and left on",
        );
      });

      it("states no default number from the defaults module", () => {
        assert.deepEqual(defaultNumbersIn(readSkill(name)), []);
      });

      it("names no refusal code", () => {
        assert.deepEqual(refusalCodesIn(readSkill(name)), []);
      });

      it("backticks only tools the server lists or the script and config tools", () => {
        assert.deepEqual(unknownToolsIn(readSkill(name)), []);
      });

      it("names the script and config tools only in run-scripts, behind the tool-list gate", () => {
        const text = readSkill(name);
        const named = LATER_TOOLS.filter((tool) => text.includes(tool));
        if (name !== "run-scripts") {
          assert.deepEqual(named, []);
          return;
        }
        assert.ok(named.includes("script_dry_run"), "run-scripts names script_dry_run");
        const firstNaming = text
          .split(/\n\s*\n/)
          .find((paragraph) => paragraph.includes("script_dry_run"));
        assert.match(
          firstNaming,
          /tool list/,
          "the first paragraph naming script_dry_run gates it on the tool list",
        );
      });
    });
  }
});
