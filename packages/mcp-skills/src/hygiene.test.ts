import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  checkFrontmatterKeyOrder,
  checkSkillByteBudget,
  findCatalogCodes,
  findDefaultNumbers,
  findUnknownTools,
} from "./index.ts";

const NAME = "name: guide";
const DESCRIPTION = "description: Read the guide.";
const INVOCATION = "disable-model-invocation";
const header = (...lines: string[]) => ["---", ...lines, "---", "Body"].join("\n");

describe("checkFrontmatterKeyOrder", () => {
  it("accepts the standard profile or an exact custom order", () => {
    const standard = header(NAME, DESCRIPTION);
    assert.ok("ok" in checkFrontmatterKeyOrder(standard));
    const extended = header(NAME, DESCRIPTION, `${INVOCATION}: false`);
    assert.ok("ok" in checkFrontmatterKeyOrder(extended, ["name", "description", INVOCATION]));
  });

  it("refuses reordered, additional or missing keys", () => {
    const wrongOrder = { refused: { rule: "frontmatter-key-order" } };
    assert.deepEqual(checkFrontmatterKeyOrder(header(DESCRIPTION, NAME)), wrongOrder);
    assert.deepEqual(
      checkFrontmatterKeyOrder(header(NAME, DESCRIPTION, "extra: true")),
      wrongOrder,
    );
    assert.deepEqual(
      checkFrontmatterKeyOrder(header(NAME, DESCRIPTION), ["name", "description", INVOCATION]),
      wrongOrder,
    );
  });

  it("propagates malformed frontmatter refusals", () => {
    assert.deepEqual(checkFrontmatterKeyOrder(header(NAME, NAME, DESCRIPTION)), {
      refused: { rule: "frontmatter-key-repeated" },
    });
  });
});

describe("findUnknownTools", () => {
  const tools = ["query", "list_objects"];
  it("allows listed tools and ignores status words, flags and examples", () => {
    assert.deepEqual(
      findUnknownTools(
        "Run `query` with `list_objects`. Report `committed`, `--help`, `a: b`.",
        tools,
      ),
      [],
    );
  });

  it("permits a named field except in a tool call", () => {
    assert.deepEqual(
      findUnknownTools("Pass `board_id`. Then call `board_id`.", tools, ["board_id"]),
      ["board_id"],
    );
  });

  it("reports unlisted snake case names and single words in call context in reading order", () => {
    assert.deepEqual(
      findUnknownTools("`drop_table` then CALL `purge` or the `remove` tool. Use `query`.", tools),
      ["drop_table", "purge", "remove"],
    );
  });
});

describe("findDefaultNumbers", () => {
  it("normalizes commas and matches whole seconds without deduplicating occurrences", () => {
    assert.deepEqual(findDefaultNumbers("30,000 ms, 30 seconds, 300, 30", [30_000, 30]), [
      "30000",
      "30",
      "30",
    ]);
  });

  it("allows literal-only matching for counts unrelated to time", () => {
    assert.deepEqual(findDefaultNumbers("4xx, 4,000 chars", [4_000], { includeSeconds: false }), [
      "4000",
    ]);
  });
});

it("findCatalogCodes reports catalog entries once, including unquoted codes", () => {
  assert.deepEqual(
    findCatalogCodes("DENIED, DENIED or `read-refused`", ["read-refused", "DENIED", "OTHER"]),
    ["read-refused", "DENIED"],
  );
});

describe("checkSkillByteBudget", () => {
  it("measures UTF-8 bytes and includes the exact boundary", () => {
    assert.deepEqual(checkSkillByteBudget("é\n", 3), { bytes: 3, maxBytes: 3, ok: true });
    assert.deepEqual(checkSkillByteBudget("é\n", 2), { bytes: 3, maxBytes: 2, ok: false });
  });

  it("rejects invalid limits", () => {
    for (const limit of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => checkSkillByteBudget("", limit), RangeError);
    }
  });
});
