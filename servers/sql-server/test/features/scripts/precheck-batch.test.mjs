import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LINKED_SERVER_REFUSAL,
  precheckBatch,
  SERVER_TRIGGER_REFUSAL,
  VIEW_DEFINITION_REFUSAL,
} from "#src/features/scripts/runner.mjs";
import { checkScript } from "#src/features/scripts/statement.mjs";

describe("precheckBatch", () => {
  it("puts every guard ahead of the first catalog read, for an unapproved script", () => {
    const sql = precheckBatch(1, { unapproved: true });
    const read = sql.indexOf("EXEC sys.sp_executesql");
    assert.ok(read >= 0);
    for (const { number } of [
      LINKED_SERVER_REFUSAL,
      VIEW_DEFINITION_REFUSAL,
      SERVER_TRIGGER_REFUSAL,
    ]) {
      const guard = sql.indexOf(`THROW ${number}, `);
      assert.ok(guard >= 0 && guard < read, `guard ${number}`);
    }
  });
});

describe("checkScript on a synonym", () => {
  const rule = (sql) => checkScript(sql, { maxBytes: 1_000 }).rule;

  it("refuses one whose target it cannot find", () => {
    assert.equal(rule("CREATE SYNONYM dbo.s"), "system-procedure");
  });

  it("reads the target of each synonym, not of the first", () => {
    assert.equal(
      rule("CREATE SYNONYM a FOR dbo.t; CREATE SYNONYM b FOR sys.sp_x"),
      "system-procedure",
    );
  });
});
