import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fixtureBatches, parseTarget, USAGE } from "../integration/target.mjs";

const AZURE = { kind: "azure", server: "example-dev.database.windows.net" };

describe("parseTarget", () => {
  it("defaults to the local container", () => assert.deepEqual(parseTarget([]), { kind: "local" }));
  it("takes an Azure logical server", () =>
    assert.deepEqual(parseTarget(["--azure-server", AZURE.server]), AZURE));
  for (const argv of [
    ["--azure-server"],
    ["--azure-server", ""],
    ["--azure-server", "localhost"],
    ["--azure-server", `${AZURE.server};Password=x`],
    ["--azure-server", AZURE.server, "extra"],
    ["--server", AZURE.server],
  ]) {
    it(`refuses ${JSON.stringify(argv)}`, () =>
      assert.throws(() => parseTarget(argv), { message: USAGE }));
  }
});

it("fixtureBatches gives the reader principal db_datareader alone", () => {
  const principals = { reader: "r", readerPassword: "rp", writer: "w", writerPassword: "wp" };
  for (const target of [AZURE, { kind: "local" }]) {
    const grants = fixtureBatches(target, principals).filter((sql) => /MEMBER \[r\]/.test(sql));
    assert.deepEqual(grants, ["ALTER ROLE db_datareader ADD MEMBER [r];"]);
  }
});
