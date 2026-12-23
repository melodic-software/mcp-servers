import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import { MiroApi } from "@mirohq/miro-api";

import { createMiroClients, isTokenUnset, MISSING_TOKEN_MESSAGE } from "./miro-client.ts";

describe("isTokenUnset", () => {
  const unset: ReadonlyArray<string | undefined> = [undefined, "", "   ", "\t\n"];

  for (const value of unset) {
    it(`treats ${JSON.stringify(value)} as unset`, () => {
      assert.equal(isTokenUnset(value), true);
    });
  }

  it("treats a real token as set", () => {
    assert.equal(isTokenUnset("abc123"), false);
  });
});

describe("createMiroClients", () => {
  it("returns real clients when a token is set", () => {
    assert.ok(createMiroClients("abc123").api instanceof MiroApi);
  });

  it("returns clients whose calls throw setup guidance when the token is unset", () => {
    const { api, lowLevel } = createMiroClients("");
    assert.throws(() => api.getBoard("b"), { message: MISSING_TOKEN_MESSAGE });
    assert.throws(() => lowLevel.createBoard({}), { message: MISSING_TOKEN_MESSAGE });
  });

  it("does not exit the process when the token is unset", () => {
    const exit = mock.method(process, "exit", (() => undefined) as never);
    try {
      const clients = createMiroClients("");
      assert.equal(exit.mock.callCount(), 0);
      assert.throws(() => clients.api.getBoard("b"), { message: MISSING_TOKEN_MESSAGE });
    } finally {
      exit.mock.restore();
    }
  });
});
