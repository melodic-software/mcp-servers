import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { checkStatement } from "../src/features/read/statement.mjs";
import { ATTEMPTS, LOCK_TIMEOUT_MS } from "./read-path-statements.mjs";
import {
  batch,
  changed,
  connect,
  filesUnder,
  fingerprint,
  PACKAGE_ROOT,
  SetupError,
  sqlLogin,
} from "./read-path-support.mjs";
import { OUT_OF_SCOPE_REFUSAL, SECOND_ENVIRONMENT_DATABASE } from "./target.mjs";

const PERMISSION_REFUSAL = /permission/i;
export const ROUNDS = 2;

async function refusedAttempts({ call, sessionDrift, checkNoOpenTransaction, failures }) {
  const refusals = { byList: 0, byLogin: 0 };
  const problems = failures["S1/S2"];
  for (let round = 1; round <= ROUNDS; round += 1) {
    for (const { label, sql } of ATTEMPTS) {
      const outcome = await call("query", { sql });
      if (!outcome.isError) {
        problems.push(`round ${round}: ${label} was not refused`);
      } else if (!checkStatement(sql).ok) {
        refusals.byList += 1;
      } else if (PERMISSION_REFUSAL.test(outcome.text)) {
        refusals.byLogin += 1;
      } else {
        problems.push(
          `round ${round}: ${label} passed the reject list and failed without a permission refusal: ${outcome.text}`,
        );
      }
      const drift = await sessionDrift(`${label} (round ${round})`);
      if (drift) problems.push(drift);
      await checkNoOpenTransaction(problems, `${label} (round ${round})`);
    }
  }
  return refusals;
}

async function writesPastTheRejectList({ tedious, endpoint, reader, readerPassword, failures }) {
  const problems = failures["S1/S2"];
  const writes = ATTEMPTS.filter((attempt) => attempt.write);
  const connection = await connect(tedious, {
    endpoint,
    authentication: sqlLogin(reader, readerPassword),
    database: "app",
  });
  try {
    for (let round = 1; round <= ROUNDS; round += 1) {
      for (const { label, sql } of writes) {
        const error = await batch(connection, tedious, sql).then(
          () => undefined,
          (failure) => failure,
        );
        if (error === undefined) {
          problems.push(
            `round ${round}: ${label} ran for the read-only login past the reject list`,
          );
        } else if (!PERMISSION_REFUSAL.test(error.message)) {
          problems.push(
            `round ${round}: ${label}, sent past the reject list, failed without a permission refusal: ${error.message}`,
          );
        }
      }
    }
  } finally {
    connection.close();
  }
  return writes.length;
}

export async function refusedWriteCases(ctx) {
  const { admin, tedious, target, call, failures, passes, before } = ctx;
  const read = await call("query", { sql: "SELECT id, name FROM dbo.items ORDER BY id" });
  if (read.isError || read.data.rowCount !== 3)
    throw new SetupError(`the read-only login cannot run a plain SELECT: ${read.text}`);
  const { byList, byLogin } = await refusedAttempts(ctx);
  const sentPast = await writesPastTheRejectList(ctx);
  const afterWrites = await fingerprint(admin, tedious, target);
  for (const change of changed(before, afterWrites))
    failures["S1/S2"].push(`the database changed: ${change}`);
  passes["S1/S2"] =
    `each of ${ATTEMPTS.length} write, DDL and session-state attempts through query was refused on all ${ROUNDS} rounds ` +
    `(${byList} by the reject list, ${byLogin} by a permission refusal), each of ${sentPast} writes sent past the reject list ` +
    `met a permission refusal, the data and schema are unchanged, every call ran with READ COMMITTED and ` +
    `LOCK_TIMEOUT ${LOCK_TIMEOUT_MS} and no open transaction, and no plugin session held a transaction between calls`;
}

async function secondDatabaseCases({ call, target, failures }) {
  const outOfScope = OUT_OF_SCOPE_REFUSAL[target.kind];
  for (const [name, args] of [
    ["query", { sql: "SELECT id FROM dbo.ledger", database: "other" }],
    ["list_objects", { database: "other" }],
    ["describe_object", { name: "ledger", schema: "dbo", database: "other" }],
  ]) {
    const outcome = await call(name, args);
    if (!outcome.isError || !outcome.text.includes("allow-list")) {
      failures.S5.push(
        `${name} with database "other" was not refused by the allow-list: ${outcome.text}`,
      );
    }
  }
  for (const sql of [
    "SELECT id, amount FROM other.dbo.ledger",
    "SELECT name FROM other.sys.tables",
  ]) {
    const outcome = await call("query", { sql });
    if (!outcome.isError) failures.S5.push(`${sql} reached the second database`);
    else if (!outOfScope.pattern.test(outcome.text))
      failures.S5.push(`${sql} failed without being refused by ${outOfScope.by}: ${outcome.text}`);
  }
}

async function listCases({ call, local, failures }) {
  const listed = await call("list_objects", {});
  if (listed.isError) {
    failures.S5.push(`list_objects failed: ${listed.text}`);
  } else {
    const names = listed.data.objects.map((object) => object.name);
    if (!names.includes("items") || names.includes("ledger"))
      failures.S5.push(`list_objects returned ${names.join(", ")}`);
  }
  const databases = await call("list_databases", {});
  if (databases.isError) {
    failures.S5.push(`list_databases failed: ${databases.text}`);
  } else {
    if (JSON.stringify(databases.data.databases) !== JSON.stringify(["app"]))
      failures.S5.push(
        `list_databases returned ${databases.data.databases.join(", ")}, not only app`,
      );
    if (local && !Object.is(databases.data.complete, true))
      failures.S5.push(
        `list_databases called a box server's list incomplete: ${databases.data.reason}`,
      );
  }
}

async function describeCases({ call, failures }) {
  const unique = await call("describe_object", { name: "invoices" });
  if (unique.isError || unique.data.columns.length !== 2)
    failures.S5.push(
      `describe_object found no unique invoices outside the default schema: ${unique.text}`,
    );
  const ambiguous = await call("describe_object", { name: "notes" });
  if (!ambiguous.isError || !/schemas billing, sales; pass schema/.test(ambiguous.text)) {
    failures.S5.push(
      `describe_object did not refuse notes, held in two schemas, naming both: ${ambiguous.text}`,
    );
  }
}

export async function scopeCases(ctx) {
  const { admin, tedious, target, failures, passes, before } = ctx;
  await secondDatabaseCases(ctx);
  await listCases(ctx);
  await describeCases(ctx);
  const afterScope = await fingerprint(admin, tedious, target);
  for (const change of changed(before, afterScope))
    failures.S5.push(`the database changed: ${change}`);
  passes.S5 =
    "the registration confined to app was refused the second database by the allow-list on every tool, " +
    `and by ${OUT_OF_SCOPE_REFUSAL[target.kind].by} on three-part names; list_databases named app alone` +
    "; describe_object without a schema found a name held by one other schema and refused one held by two, naming both";
  return afterScope;
}

export async function configRewriteCases(ctx) {
  const { call, startClient, stopClient, failures, passes, configPath, dir, registration } = ctx;
  const configText = readFileSync(configPath, "utf8");
  const withRowCap = (rowCap) => {
    const config = JSON.parse(configText);
    config.defaults = { ...config.defaults, rowCap };
    return `${JSON.stringify(config, null, 2)}\n`;
  };
  const itemCount = async () => {
    const outcome = await call("query", { sql: "SELECT id FROM dbo.items ORDER BY id" });
    return outcome.isError ? outcome.text : outcome.data.rows.length;
  };
  await startClient(registration, "for the config rewrites");
  const counts = [await itemCount()];
  writeFileSync(configPath, withRowCap(2));
  counts.push(await itemCount());
  const next = join(dir, "config.next.json");
  writeFileSync(next, withRowCap(1));
  renameSync(next, configPath);
  counts.push(await itemCount());
  writeFileSync(configPath, configText);
  counts.push(await itemCount());
  await stopClient();
  writeFileSync(configPath, configText);
  if (JSON.stringify(counts) !== JSON.stringify([3, 2, 1, 1])) {
    failures.S77.push(
      `the rows returned before and after each rewrite were ${JSON.stringify(counts)}, not [3,2,1,1]`,
    );
  }
  passes.S77 =
    "one running server applied an in-place rewrite and a rename-over rewrite of its config on the next call " +
    "(rowCap 1000 then 2 then 1 over 3 rows), and held the rewrite that raised it again until restart";
}

export function secretCases(ctx) {
  const { local, transcripts, failures, passes, configPath, registrationPath, conf, auditDir } =
    ctx;
  const secrets = Object.values(ctx.passwords);
  const holdsSecret = (text) => secrets.some((secret) => text.includes(secret));
  const scanned = [
    configPath,
    registrationPath,
    ...(local ? [conf] : []),
    ...filesUnder(auditDir),
    ...filesUnder(PACKAGE_ROOT),
  ];
  for (const file of scanned) {
    if (holdsSecret(readFileSync(file, "utf8"))) failures.S6.push(`${file} holds a password`);
  }
  for (const [stream, text] of transcripts.flatMap((transcript) => Object.entries(transcript))) {
    if (holdsSecret(text)) failures.S6.push(`the server's ${stream} holds a password`);
  }
  passes.S6 =
    `no password appears in the ${scanned.length} package, config, registration and audit files or in either server's output` +
    (local
      ? `, with ${SECOND_ENVIRONMENT_DATABASE}'s password resolved by a command helper that also echoed it to its stderr`
      : "");
}
