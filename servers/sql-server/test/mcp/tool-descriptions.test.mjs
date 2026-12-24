import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as defaults from "../../src/kernel/config/defaults.mjs";
import { createServer } from "../../src/main.mjs";
import { defaultNumbers, defaultNumbersIn } from "../support/default-numbers.mjs";

async function listedTools() {
  const server = createServer({ state: { environments: new Map() } });
  return (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
}

function descriptions(node, at) {
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const path = `${at}/${key}`;
    if ((key === "description" || key === "title") && typeof value === "string")
      return [{ path, text: value }];
    return descriptions(value, path);
  });
}

describe("tool and schema descriptions in tools/list", () => {
  it("state no default from the defaults module, in milliseconds, seconds or with thousands separators", async () => {
    const found = descriptions(await listedTools(), "").flatMap(({ path, text }) =>
      defaultNumbersIn(text).map((number) => `${path}: ${number}`),
    );
    assert.deepEqual(found, []);
  });

  it("are read from every tool, and checked against the defaults module", async () => {
    assert.equal((await listedTools()).length, 10);
    assert.ok(defaultNumbers.includes(defaults.DEFAULT_LIMITS.rowCap));
    assert.ok(defaultNumbers.includes(defaults.DEFAULT_LIMITS.requestTimeoutMs));
  });
});
