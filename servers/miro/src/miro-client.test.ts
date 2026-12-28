import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MiroApi } from "@mirohq/miro-api";

import { createMiroClients, MISSING_TOKEN_MESSAGE } from "./miro-client.ts";

describe("createMiroClients", () => {
  it("returns real clients when a token is set", () => {
    assert.ok(createMiroClients("abc123").api instanceof MiroApi);
  });

  it("returns clients whose calls throw setup guidance when the token is unset", () => {
    const { api, lowLevel } = createMiroClients("");
    assert.throws(() => api.getBoard("b"), { message: MISSING_TOKEN_MESSAGE });
    assert.throws(() => lowLevel.createBoard({}), { message: MISSING_TOKEN_MESSAGE });
  });
});
