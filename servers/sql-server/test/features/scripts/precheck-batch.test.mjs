import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  LINKED_SERVER_REFUSAL,
  precheckBatch,
  SERVER_TRIGGER_REFUSAL,
  VIEW_DEFINITION_REFUSAL,
} from "#src/features/scripts/runner.mjs";
import { checkScript } from "#src/features/scripts/statement.mjs";

const GUARDS = [LINKED_SERVER_REFUSAL, VIEW_DEFINITION_REFUSAL, SERVER_TRIGGER_REFUSAL];
const thrown = ({ number, text }) => `THROW ${number}, N'${text}', 1;`;
const guardLines = (sql) =>
  GUARDS.map((guard) => sql.split("\n").findIndex((line) => line.endsWith(` ${thrown(guard)}`)));

describe("precheckBatch", () => {
  it("puts every guard first, in order, for an unapproved script", () => {
    const sql = precheckBatch(1, { unapproved: true });
    assert.deepEqual(guardLines(sql), [0, 1, 2]);
    assert.match(sql, /\nSELECT N'T', [^\n]+\nUNION ALL SELECT N'C', [^\n]+\n;$/u);
  });

  it("leaves the linked-server guard out for an approved script", () => {
    assert.deepEqual(guardLines(precheckBatch(0)), [-1, 0, 1]);
  });

  it("sends only the procedure lookup in a later round", () => {
    const sql = precheckBatch(1, { unapproved: true, first: false });
    assert.deepEqual(guardLines(sql), [-1, -1, -1]);
    assert.match(sql, /^SELECT N'C', [^\n]+\n;$/u);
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
