import { WRITE_MAX_ROWS_CEILING } from "../../kernel/config/semantics.mjs";

const OBJECT_SCHEMA = "COALESCE(@schema, SCHEMA_NAME())";

const CASCADE_REACH = `WITH reached AS (
  SELECT t.object_id AS object_id, CAST(NULL AS int) AS fk_id, 0 AS depth
  FROM sys.tables AS t
  WHERE t.object_id = OBJECT_ID(QUOTENAME(${OBJECT_SCHEMA}) + N'.' + QUOTENAME(@name))
  UNION ALL
  SELECT fk.parent_object_id, fk.object_id, r.depth + 1
  FROM reached AS r
  JOIN sys.foreign_keys AS fk ON fk.referenced_object_id = r.object_id
  WHERE (fk.delete_referential_action <> 0 OR fk.update_referential_action <> 0) AND r.depth < 32
)`;

export const PREVIEW_CASCADES = `${CASCADE_REACH}
SELECT r.depth AS [depth], OBJECT_SCHEMA_NAME(r.object_id) + N'.' + OBJECT_NAME(r.object_id) AS [table],
  fk.name AS [foreignKey], OBJECT_SCHEMA_NAME(fk.referenced_object_id) + N'.' + OBJECT_NAME(fk.referenced_object_id) AS [references],
  fk.delete_referential_action_desc AS [onDelete], fk.update_referential_action_desc AS [onUpdate]
FROM reached AS r
LEFT JOIN sys.foreign_keys AS fk ON fk.object_id = r.fk_id
ORDER BY r.depth, [table], [foreignKey];`;

export const PREVIEW_TRIGGERS = `${CASCADE_REACH}
SELECT OBJECT_SCHEMA_NAME(tr.parent_id) + N'.' + OBJECT_NAME(tr.parent_id) AS [table], tr.name AS [name],
  te.type_desc AS [event], tr.is_instead_of_trigger AS [insteadOf], tr.is_disabled AS [disabled]
FROM sys.triggers AS tr
JOIN sys.trigger_events AS te ON te.object_id = tr.object_id
WHERE tr.parent_id IN (SELECT object_id FROM reached)
ORDER BY [table], [name], [event];`;

export const GUARD_REFUSALS = Object.freeze({
  insteadOf: Object.freeze({
    number: 51010,
    text: "an enabled INSTEAD OF trigger could run in place of the statement",
  }),
  linkedServer: Object.freeze({
    number: 51011,
    text: "the server has a linked server, and a write that runs without approval may not run where one could be reached",
  }),
});

const EVENTS = Object.freeze({
  INSERT: ["INSERT"],
  UPDATE: ["UPDATE"],
  DELETE: ["DELETE"],
  MERGE: ["INSERT", "UPDATE", "DELETE"],
});

const guard = (condition, { number, text }) => [condition, `  THROW ${number}, N'${text}', 1;`];

export function writeBatch(statement, expectedRows, kind, { unapproved = false } = {}) {
  if (
    !Number.isInteger(expectedRows) ||
    expectedRows < 0 ||
    expectedRows > WRITE_MAX_ROWS_CEILING
  ) {
    throw new RangeError(`expectedRows must be an integer from 0 to ${WRITE_MAX_ROWS_CEILING}`);
  }
  const events = EVENTS[kind].map((event) => `N'${event}'`).join(", ");
  return [
    "DECLARE @affected bigint;",
    ...(unapproved
      ? guard(
          "IF EXISTS (SELECT 1 FROM sys.servers WHERE server_id <> 0)",
          GUARD_REFUSALS.linkedServer,
        )
      : []),
    "IF EXISTS (SELECT 1 FROM sys.triggers AS tr JOIN sys.trigger_events AS te ON te.object_id = tr.object_id",
    ...guard(
      `  WHERE tr.is_instead_of_trigger = 1 AND tr.is_disabled = 0 AND te.type_desc IN (${events}))`,
      GUARD_REFUSALS.insteadOf,
    ),
    "BEGIN TRANSACTION;",
    statement,
    "SET @affected = ROWCOUNT_BIG();",
    `IF @affected <> ${expectedRows} ROLLBACK TRANSACTION;`,
    `SELECT CAST(CASE WHEN @affected = ${expectedRows} THEN 1 ELSE 0 END AS bit) AS [matched], @affected AS [affected];`,
  ].join("\n");
}

export const BEFORE_IMAGE_VAR = "@__sql_server_before";

export const BEFORE_IMAGE_MARKER_BASE = "__sql_server_before_image";

export const VERDICT_MARKER_COLUMN = "__sql_server_verdict";

export const MAX_DESCRIBE_COLUMNS = 30_000;

export const DESCRIBE_TARGET_COLUMNS =
  "SELECT column_ordinal AS [ordinal], name AS [name], system_type_name AS [systemType], " +
  "user_type_schema AS [userTypeSchema], user_type_name AS [userTypeName], " +
  "error_number AS [errorNumber], error_message AS [errorMessage] " +
  "FROM sys.dm_exec_describe_first_result_set(@tsql, NULL, 0) ORDER BY column_ordinal;";

const UNSUPPORTED_OUTPUT_TYPES = new Set(["text", "ntext", "image"]);
const quoteIdent = (name) => `[${String(name).replaceAll("]", "]]")}]`;

function resolveColumnSqlType(name, systemType, userTypeSchema, userTypeName) {
  const lower = typeof systemType === "string" ? systemType.toLowerCase() : "";
  if (UNSUPPORTED_OUTPUT_TYPES.has(lower)) {
    return {
      ok: false,
      outcome: "refused",
      reason: `cannot capture before-images for a target with a ${lower} column (${name}), which SQL Server forbids in OUTPUT deleted.*`,
    };
  }
  if (lower === "timestamp" || lower === "rowversion") return { ok: true, sqlType: "varbinary(8)" };
  if (lower === "sysname") return { ok: true, sqlType: "nvarchar(128)" };
  if (
    userTypeSchema &&
    userTypeName &&
    (lower === "" || lower === String(userTypeName).toLowerCase())
  ) {
    return { ok: true, sqlType: `${quoteIdent(userTypeSchema)}.${quoteIdent(userTypeName)}` };
  }
  if (typeof systemType === "string" && systemType !== "") {
    return { ok: true, sqlType: systemType };
  }
  return {
    ok: false,
    outcome: "refused",
    reason: `cannot capture before-images for column ${name}: unknown SQL type`,
  };
}

export function beforeImageColumns(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      ok: false,
      outcome: "server-error",
      reason: "could not describe the target table columns before writing",
    };
  }
  const errorRow = rows.find((row) => row[6] !== null && row[6] !== undefined && row[6] !== "");
  if (errorRow !== undefined) {
    return { ok: false, outcome: "server-error", reason: String(errorRow[6]) };
  }
  const columns = [];
  for (const row of rows) {
    const [, name, systemType, userTypeSchema, userTypeName] = row;
    if (typeof name !== "string" || name === "") {
      return {
        ok: false,
        outcome: "refused",
        reason: "cannot capture before-images for a target with an unnamed column",
      };
    }
    const resolved = resolveColumnSqlType(name, systemType, userTypeSchema, userTypeName);
    if (!resolved.ok) return resolved;
    columns.push(Object.freeze({ name, sqlType: resolved.sqlType }));
  }
  return { ok: true, columns: Object.freeze(columns) };
}

function uniqueColumnName(columns, base) {
  const taken = new Set(columns.map(({ name }) => name.toLowerCase()));
  let candidate = base;
  for (let suffix = 1; taken.has(candidate); suffix += 1) candidate = `${base}_${suffix}`;
  return candidate;
}

export const beforeImageMarkerColumn = (columns) =>
  uniqueColumnName(columns, BEFORE_IMAGE_MARKER_BASE);

export function writeBatchWithBeforeImage(
  statement,
  expectedRows,
  kind,
  columns,
  { unapproved = false } = {},
) {
  if (
    !Number.isInteger(expectedRows) ||
    expectedRows < 0 ||
    expectedRows > WRITE_MAX_ROWS_CEILING
  ) {
    throw new RangeError(`expectedRows must be an integer from 0 to ${WRITE_MAX_ROWS_CEILING}`);
  }
  const withAction = kind === "MERGE";
  const actionCol = withAction ? uniqueColumnName(columns, "__sql_server_action") : undefined;
  const markerCol = beforeImageMarkerColumn(columns);
  const defs = [
    ...(withAction ? [`${quoteIdent(actionCol)} nvarchar(10) NULL`] : []),
    ...columns.map(({ name, sqlType }) => `${quoteIdent(name)} ${sqlType} NULL`),
  ];
  const selectCols = [
    `CAST(1 AS bit) AS ${quoteIdent(markerCol)}`,
    ...(withAction ? [quoteIdent(actionCol)] : []),
    ...columns.map(({ name }) => quoteIdent(name)),
  ].join(", ");
  const whereAction = withAction ? ` WHERE ${quoteIdent(actionCol)} IN (N'UPDATE', N'DELETE')` : "";
  const events = EVENTS[kind].map((event) => `N'${event}'`).join(", ");
  return [
    "DECLARE @affected bigint;",
    `DECLARE ${BEFORE_IMAGE_VAR} TABLE (${defs.join(", ")});`,
    ...(unapproved
      ? guard(
          "IF EXISTS (SELECT 1 FROM sys.servers WHERE server_id <> 0)",
          GUARD_REFUSALS.linkedServer,
        )
      : []),
    "IF EXISTS (SELECT 1 FROM sys.triggers AS tr JOIN sys.trigger_events AS te ON te.object_id = tr.object_id",
    ...guard(
      `  WHERE tr.is_instead_of_trigger = 1 AND tr.is_disabled = 0 AND te.type_desc IN (${events}))`,
      GUARD_REFUSALS.insteadOf,
    ),
    "BEGIN TRANSACTION;",
    statement,
    "SET @affected = ROWCOUNT_BIG();",
    `IF @affected <> ${expectedRows} ROLLBACK TRANSACTION;`,
    `IF @affected = ${expectedRows} SELECT ${selectCols} FROM ${BEFORE_IMAGE_VAR}${whereAction};`,
    `SELECT CAST(CASE WHEN @affected = ${expectedRows} THEN 1 ELSE 0 END AS bit) AS [matched], @affected AS [affected], CAST(1 AS bit) AS ${quoteIdent(VERDICT_MARKER_COLUMN)};`,
  ].join("\n");
}

export const COMMIT_BATCH =
  "IF @@TRANCOUNT > 0 BEGIN COMMIT TRANSACTION; SELECT CAST(1 AS bit) AS [committed]; END ELSE SELECT CAST(0 AS bit) AS [committed];";

export const ROLLBACK_BATCH =
  "IF @@TRANCOUNT > 0 BEGIN ROLLBACK TRANSACTION; SELECT CAST(1 AS bit) AS [rolledBack]; END ELSE SELECT CAST(0 AS bit) AS [rolledBack];";
