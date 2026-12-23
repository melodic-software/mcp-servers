import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { meetsNodeFloor } from "../skills/setup/scripts/node-row.mjs";

const packageText = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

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

describe("every place that states the Node.js floor agrees", () => {
  const engines = JSON.parse(packageText("package.json")).engines.node;

  it("package.json sets the floor at >=24.0.0", () => assert.equal(engines, ">=24.0.0"));
  it("the README states the same floor", () =>
    assert.match(packageText("README.md"), /Node\.js 24\.0\.0 or later/));
});
