import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { meetsNodeFloor } from "../skills/setup/scripts/node-row.mjs";

describe("the setup check compares the whole Node.js version against the floor", () => {
  for (const [version, expected] of [
    ["22.20.0", false],
    ["23.99.99", false],
    ["24.0.0", true],
    ["24.1.0", true],
    ["25.0.0", true],
  ]) {
    it(`${expected ? "accepts" : "refuses"} ${version} against >=24.0.0`, () => {
      assert.equal(meetsNodeFloor(version, ">=24.0.0"), expected);
    });
  }
});
