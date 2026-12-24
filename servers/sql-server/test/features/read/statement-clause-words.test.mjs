import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { checkStatement } from "#src/features/read/statement.mjs";

describe("checkStatement on a keyword after a complete term", () => {
  it("refuses USER as the start of a second statement", () => {
    assert.deepEqual(checkStatement("SELECT 1 USER"), {
      ok: false,
      reason:
        "USER starts a second statement after a complete SELECT: only one read statement may run",
    });
  });

  it("accepts USER where a term may stand", () => {
    assert.deepEqual(checkStatement("SELECT USER"), { ok: true });
  });

  for (const word of ["TABLE", "TO", "VALUES", "PROC", "IDENTITY", "VIEW"]) {
    it(`refuses ${word} as a keyword no SELECT uses`, () => {
      assert.deepEqual(checkStatement(`SELECT 1 ${word}`), {
        ok: false,
        reason: `${word} is a reserved keyword no SELECT uses: only one read statement may run`,
      });
    });
  }

  it("accepts TO inside a temporal range", () => {
    const sql = "SELECT a FROM t FOR SYSTEM_TIME FROM '2024-01-01' TO '2024-02-01' AS h";
    assert.deepEqual(checkStatement(sql), { ok: true });
  });
});
