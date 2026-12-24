import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { writeBatch, writeBatchWithBeforeImage } from "#src/features/write/sql.mjs";
import { prepareWrite } from "#src/features/write/statement.mjs";

const LINKED_SERVER_GUARD = [
  "IF EXISTS (SELECT 1 FROM sys.servers WHERE server_id <> 0)",
  "  THROW 51011, N'the server has a linked server, and a write that runs without approval may not run where one could be reached', 1;",
];
const triggerGuard = (events) => [
  "IF EXISTS (SELECT 1 FROM sys.triggers AS tr JOIN sys.trigger_events AS te ON te.object_id = tr.object_id",
  `  WHERE tr.is_instead_of_trigger = 1 AND tr.is_disabled = 0 AND te.type_desc IN (${events}))`,
  "  THROW 51010, N'an enabled INSTEAD OF trigger could run in place of the statement', 1;",
];
const TRANSACTION = [
  "BEGIN TRANSACTION;",
  "STATEMENT;",
  "SET @affected = ROWCOUNT_BIG();",
  "IF @affected <> 2 ROLLBACK TRANSACTION;",
];
const VERDICT =
  "SELECT CAST(CASE WHEN @affected = 2 THEN 1 ELSE 0 END AS bit) AS [matched], @affected AS [affected]";
const MERGE_EVENTS = "N'INSERT', N'UPDATE', N'DELETE'";
const COLUMNS = [
  { name: "id", sqlType: "int" },
  { name: "a]b", sqlType: "nvarchar(10)" },
];

describe("the write batches keep their exact text", () => {
  it("builds the plain batch", () => {
    assert.equal(
      writeBatch("STATEMENT;", 2, "UPDATE"),
      [
        "DECLARE @affected bigint;",
        ...triggerGuard("N'UPDATE'"),
        ...TRANSACTION,
        `${VERDICT};`,
      ].join("\n"),
    );
  });

  it("adds the linked-server guard to an unapproved plain batch", () => {
    assert.equal(
      writeBatch("STATEMENT;", 2, "MERGE", { unapproved: true }),
      [
        "DECLARE @affected bigint;",
        ...LINKED_SERVER_GUARD,
        ...triggerGuard(MERGE_EVENTS),
        ...TRANSACTION,
        `${VERDICT};`,
      ].join("\n"),
    );
  });

  it("builds the before-image batch", () => {
    assert.equal(
      writeBatchWithBeforeImage("STATEMENT;", 2, "DELETE", COLUMNS),
      [
        "DECLARE @affected bigint;",
        "DECLARE @__sql_server_before TABLE ([id] int NULL, [a]]b] nvarchar(10) NULL);",
        ...triggerGuard("N'DELETE'"),
        ...TRANSACTION,
        "IF @affected = 2 SELECT CAST(1 AS bit) AS [__sql_server_before_image], [id], [a]]b] FROM @__sql_server_before;",
        `${VERDICT}, CAST(1 AS bit) AS [__sql_server_verdict];`,
      ].join("\n"),
    );
  });

  it("adds the action column and the linked-server guard to an unapproved MERGE", () => {
    assert.equal(
      writeBatchWithBeforeImage("STATEMENT;", 2, "MERGE", COLUMNS, { unapproved: true }),
      [
        "DECLARE @affected bigint;",
        "DECLARE @__sql_server_before TABLE ([__sql_server_action] nvarchar(10) NULL, [id] int NULL, [a]]b] nvarchar(10) NULL);",
        ...LINKED_SERVER_GUARD,
        ...triggerGuard(MERGE_EVENTS),
        ...TRANSACTION,
        "IF @affected = 2 SELECT CAST(1 AS bit) AS [__sql_server_before_image], [__sql_server_action], [id], [a]]b] FROM @__sql_server_before WHERE [__sql_server_action] IN (N'UPDATE', N'DELETE');",
        `${VERDICT}, CAST(1 AS bit) AS [__sql_server_verdict];`,
      ].join("\n"),
    );
  });
});

describe("prepareWrite places the row bound after the statement's own keyword", () => {
  it("passes over the keyword in a comment, a literal and a common table expression name", () => {
    const head =
      "/* update update */ WITH update_ids AS (SELECT id FROM s WHERE why = 'update me') -- update\n";
    const prepared = prepareWrite(`${head}Update t SET a = 'update' WHERE id = 1;`, {
      expectedRows: 3,
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.kind, "UPDATE");
    assert.equal(prepared.statement, `${head}Update TOP (4) t SET a = 'update' WHERE id = 1;`);
  });
});
