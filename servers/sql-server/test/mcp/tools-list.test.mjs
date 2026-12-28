import assert from "node:assert/strict";
import { it } from "node:test";

import { createServer } from "../../src/main.mjs";

it("tools/list is byte-identical under one, two and five environments, within the S139 byte baseline", async () => {
  const lists = [];
  for (const count of [1, 2, 5]) {
    const environments = new Map(Array.from({ length: count }, (_, i) => [`env-${i}`, {}]));
    const { result } = await createServer({ state: { environments } }).handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    lists.push(JSON.stringify(result.tools));
  }
  assert.equal(new Set(lists).size, 1);
  const bytes = Buffer.byteLength(lists[0]);
  assert.ok(bytes <= 15_683, `${bytes} bytes`);
});
