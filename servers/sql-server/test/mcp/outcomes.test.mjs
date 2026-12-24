import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { createFakeClock } from "../../src/adapters/clock/fake.mjs";
import { createFakeConfigSource } from "../../src/adapters/config/fake.mjs";
import { parseConfigBytes } from "../../src/adapters/config/file.mjs";
import { GUARD_REFUSALS } from "../../src/features/write/sql.mjs";
import { SCRIPT_TOKEN_LIFETIME_MS } from "../../src/kernel/config/defaults.mjs";
import { CATALOG, OUTCOMES, PENDING } from "../../src/kernel/policy/outcomes.mjs";
import { REFUSALS } from "../../src/kernel/policy/refusals.mjs";
import { createConfigGenerations } from "../../src/kernel/session/config-generation.mjs";
import { DriverError } from "../../src/kernel/session/driver-error.mjs";
import { createServer } from "../../src/main.mjs";
import { byCodeUnit } from "../support/by-code-unit.mjs";
import { call, scriptStack, stack, until } from "./stack.mjs";

const serverError = (number, message) => new DriverError(message, { kind: "server", number });
const onStatement = (reply) => ({ answer: (sql, { batch }) => (batch ? undefined : reply(sql)) });

async function toolResult(s, name, args) {
  const response = await s.server.handle(call(1, name, args));
  return response.result;
}

const SELECT_ONE = { sql: "SELECT 1 AS n" };
const queryResult = (options, sql = SELECT_ONE.sql) => toolResult(stack(options), "query", { sql });

const WRITE = { sql: "DELETE FROM shop_orders WHERE id = 1", expectedRows: 1, database: "app" };
const WRITER_AUTH = {
  type: "sql-login",
  user: { env: "ALPHA_WRITE_USER" },
  password: { env: "ALPHA_WRITE_PASSWORD" },
};

const writeDriver = ({ guard, write, matched = true } = {}) => ({
  answer: (sql) => {
    if (sql.startsWith("IF @@TRANCOUNT > 0 ROLLBACK;")) return guard;
    if (/BEGIN TRANSACTION;/.test(sql)) return write ?? [{ matched, affected: matched ? 1 : 2 }];
    if (/COMMIT TRANSACTION;/.test(sql)) return [{ committed: matched }];
    if (/WITH reached AS/.test(sql))
      return /sys\.triggers/.test(sql) ? [] : [{ depth: 0, table: "dbo.shop_orders" }];
    return undefined;
  },
});
const writeResult = (options, environment = {}, args = WRITE, audit) =>
  toolResult(
    stack({
      driver: writeDriver(options),
      environments: { alpha: environment },
      ...(audit === undefined ? {} : { audit }),
    }),
    "write",
    args,
  );
const confirming = (fields = {}) => ({ write: { auth: WRITER_AUTH, confirmAbove: 0, ...fields } });

async function expiredToken() {
  const s = stack({
    driver: writeDriver(),
    environments: { alpha: confirming({ previewTokenLifetimeMs: 1 }) },
  });
  const preview = await toolResult(s, "preview_write", { ...WRITE, name: "shop_orders" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  return toolResult(s, "write", {
    ...WRITE,
    previewToken: JSON.parse(preview.content[0].text).previewToken,
  });
}

const SCRIPT = { scriptText: "UPDATE dbo.t SET a = 1;", database: "app" };
const dryRunToken = async (s) =>
  JSON.parse((await toolResult(s, "script_dry_run", SCRIPT)).content[0].text).token;

const ENTRA_CONFIG = {
  schemaVersion: 1,
  environments: {
    alpha: { server: "localhost", databases: ["app"], auth: { type: "entra-default" } },
  },
};
function entraGenerations() {
  const source = createFakeConfigSource(ENTRA_CONFIG);
  const generations = createConfigGenerations({
    source,
    parse: parseConfigBytes,
    launch: { environments: ["alpha"], write: false },
    serve: () => new Map(),
    retire: () => {},
    clock: createFakeClock(),
  });
  return { source, generations };
}

const RAISED = {
  "identity-drift": () =>
    queryResult({
      driver: {
        answer: (sql, { batch }) =>
          batch && /THROW 51000/.test(sql)
            ? serverError(51000, "not signed in as its own login")
            : undefined,
      },
    }),
  "auth-failed": () =>
    queryResult({
      driver: { connectError: { kind: "login", number: 18456, message: "Login failed." } },
    }),
  "database-unavailable": () =>
    queryResult({
      driver: {
        connectError: { kind: "login", number: 4060, message: 'Cannot open database "app".' },
      },
      environments: { alpha: { retry: { maxRetries: 0 } } },
    }),
  busy: async () => {
    const s = stack({
      driver: onStatement(() => "hang"),
      environments: {
        alpha: {
          connection: { poolMax: 1 },
          limits: { maxQueue: 0, requestTimeoutMs: 300, lockTimeoutMs: 100 },
        },
      },
    });
    const holder = s.server.handle(call(1, "query", { sql: "SELECT 1 AS n" }));
    await until(() => s.fake.sends() === 1, "the holder");
    const result = await toolResult(s, "query", { sql: "SELECT 2 AS n" });
    await holder;
    return result;
  },
  internal: () =>
    queryResult(
      {
        driver: onStatement(() => [
          {
            n: {
              toJSON: () => {
                throw new TypeError("no JSON");
              },
            },
          },
        ]),
      },
      "SELECT n FROM shop_orders",
    ),
  "lock-timeout": () =>
    queryResult({
      driver: onStatement(() => serverError(1222, "Lock request time out period exceeded.")),
    }),
  "refused-identity": () =>
    queryResult({
      driver: {
        answer: (sql, { batch }) =>
          batch && /THROW 51001/.test(sql)
            ? serverError(51001, "not the expected server")
            : undefined,
      },
      environments: { alpha: { expect: { serverName: "ALPHA" } } },
    }),
  "result-too-wide": () =>
    queryResult(
      {
        driver: onStatement(() => [
          Object.fromEntries(
            Array.from({ length: 40 }, (_, i) => [`column_${String(i).padStart(3, "0")}`, i]),
          ),
        ]),
        environments: { alpha: { limits: { maxResultChars: 200 } } },
      },
      "SELECT * FROM shop_orders",
    ),
  "server-error": () =>
    queryResult(
      { driver: onStatement(() => serverError(208, "Invalid object name 'nope'.")) },
      "SELECT n FROM nope",
    ),
  timeout: () =>
    queryResult({
      driver: onStatement(() => "hang"),
      environments: { alpha: { limits: { requestTimeoutMs: 100, lockTimeoutMs: 50 } } },
    }),
  tls: () =>
    queryResult({ driver: { connectError: { kind: "tls", message: "self-signed certificate" } } }),
  unreachable: () =>
    queryResult({
      driver: { connectError: { kind: "unreachable", message: "connect ECONNREFUSED" } },
      environments: { alpha: { retry: { maxRetries: 0 } } },
    }),
  "config-invalid": () => {
    const state = {
      failure: "no environment is served: the config is not in force",
      environments: new Map(),
    };
    return toolResult({ server: createServer({ state }) }, "query", SELECT_ONE);
  },
  "config-fingerprint-mismatch": () => {
    const { generations } = entraGenerations();
    const args = { configText: JSON.stringify(ENTRA_CONFIG), expectedFingerprint: "sha256:stale" };
    return toolResult({ server: createServer({ state: generations }) }, "apply_config", args);
  },
  "config-widening": () => {
    const { generations } = entraGenerations();
    const auth = {
      type: "sql-login",
      user: { env: "U" },
      password: { command: ["/bin/sh", "-c", "echo pw"] },
    };
    const args = {
      configText: JSON.stringify({
        ...ENTRA_CONFIG,
        environments: { alpha: { ...ENTRA_CONFIG.environments.alpha, auth } },
      }),
      expectedFingerprint: generations.peek().config.fingerprint(),
    };
    return toolResult({ server: createServer({ state: generations }) }, "apply_config", args);
  },
  "environment-required": () => queryResult({ environments: { alpha: {}, beta: {} } }),
  "environment-not-allowed": () =>
    toolResult(stack(), "query", { sql: "SELECT 1 AS n", environment: "gamma" }),
  "environment-closed": () => {
    const { source, generations } = entraGenerations();
    source.set({
      ...ENTRA_CONFIG,
      environments: { alpha: { ...ENTRA_CONFIG.environments.alpha, databases: ["app2"] } },
    });
    return toolResult({ server: createServer({ state: generations }) }, "query", SELECT_ONE);
  },
  "project-not-allowed": () =>
    queryResult({ environments: { alpha: { allowedProjectRoots: ["/nowhere"] } } }),
  "database-required": () =>
    toolResult(stack(), "write", { sql: "DELETE FROM shop_orders WHERE id = 1", expectedRows: 1 }),
  "database-not-allowed": () =>
    toolResult(stack(), "query", { sql: "SELECT 1 AS n", database: "shop_west" }),
  "write-not-opted-in": () => toolResult(stack({ write: false }), "write", WRITE),
  "expected-rows-above-max": () =>
    toolResult(
      stack({
        environments: {
          alpha: {
            write: {
              auth: WRITER_AUTH,
              maxRows: 1,
            },
          },
        },
      }),
      "write",
      {
        sql: "DELETE FROM shop_orders WHERE id < 3",
        expectedRows: 2,
        database: "app",
      },
    ),
  "statement-refused": () => queryResult({}, "DELETE FROM shop_orders"),
  "statement-too-long": () =>
    queryResult({ environments: { alpha: { limits: { maxStatementChars: 8 } } } }),
  committed: () => writeResult(),
  "failed-before-send": () => writeResult({ guard: serverError(207, "Invalid column name.") }),
  refused: () =>
    writeResult({
      write: serverError(GUARD_REFUSALS.insteadOf.number, GUARD_REFUSALS.insteadOf.text),
    }),
  "rolled-back-count-mismatch": () => writeResult({ matched: false }),
  unknown: () =>
    writeResult({ write: new DriverError("read ECONNRESET", { kind: "closed", code: "ESOCKET" }) }),
  "audit-unavailable": () => writeResult({}, {}, WRITE, null),
  "client-not-accepted": () => writeResult({}, { acceptedClients: ["listed-client"] }),
  "preview-token-required": () => writeResult({}, confirming()),
  "preview-token-mismatch": () =>
    writeResult({}, confirming(), { ...WRITE, previewToken: "never-issued" }),
  "preview-token-expired": expiredToken,
  "scripts-not-opted-in": () =>
    toolResult(scriptStack({ environments: { alpha: { local: true } } }), "script_dry_run", SCRIPT),
  "script-refused": () =>
    toolResult(scriptStack(), "script_dry_run", { ...SCRIPT, scriptText: "USE shop_west" }),
  "script-token-unknown": () =>
    toolResult(scriptStack(), "script_commit", { ...SCRIPT, token: "never-issued" }),
  "script-token-reused": async () => {
    const s = scriptStack();
    const token = await dryRunToken(s);
    await toolResult(s, "script_commit", { ...SCRIPT, token });
    return toolResult(s, "script_commit", { ...SCRIPT, token });
  },
  "script-token-expired": async () => {
    const clock = createFakeClock();
    const s = scriptStack({ clock });
    const token = await dryRunToken(s);
    clock.advance(SCRIPT_TOKEN_LIFETIME_MS);
    return toolResult(s, "script_commit", { ...SCRIPT, token });
  },
  "script-token-mismatch": async () => {
    const s = scriptStack();
    return toolResult(s, "script_commit", {
      ...SCRIPT,
      scriptText: "UPDATE dbo.t SET a = 9;",
      token: await dryRunToken(s),
    });
  },
  "rolled-back-signature-mismatch": async () => {
    let extra = 0;
    const s = scriptStack({
      onBatch: (_text, server) => {
        server.records += 3 + extra;
      },
    });
    const token = await dryRunToken(s);
    extra = 1;
    return toolResult(s, "script_commit", { ...SCRIPT, token });
  },
  "invalid-arguments": () => toolResult(stack(), "query", { sql: 5 }),
  "policy-error": async () => {
    const s = stack();
    const [[name, served]] = [...s.served];
    const broken = {
      ...served,
      binding: {
        ...served.binding,
        allows: () => {
          throw new TypeError("broken allow-list");
        },
      },
    };
    const state = { write: true, environments: new Map([[name, broken]]) };
    return toolResult({ server: createServer({ state }) }, "query", {
      ...SELECT_ONE,
      database: "app",
    });
  },
};

const WITHOUT_ENVIRONMENT = new Set([
  "config-invalid",
  "config-fingerprint-mismatch",
  "config-widening",
  "environment-required",
  "environment-not-allowed",
  "write-not-opted-in",
  "invalid-arguments",
  "policy-error",
]);

describe("the outcome and refusal catalog", () => {
  it("S97 (a) every code has a raising row below or a pending entry naming the feature that will raise it", () => {
    for (const code of Object.keys(CATALOG)) {
      assert.ok(
        Object.hasOwn(RAISED, code) !== Object.hasOwn(PENDING, code),
        `${code} needs exactly one of a raising row and a pending entry`,
      );
      if (Object.hasOwn(PENDING, code))
        assert.match(PENDING[code], /^[a-z]+( [a-z]+)*$/, `${code} names its feature in words`);
    }
    assert.deepEqual(
      Object.keys(CATALOG).sort(byCodeUnit),
      [...new Set([...Object.keys(OUTCOMES), ...Object.keys(REFUSALS)])].sort(byCodeUnit),
    );
    assert.ok(
      Object.keys(CATALOG).every((code) => /^[a-z]+(-[a-z]+)*$/.test(code)),
      "every code is kebab-case",
    );
  });

  it("S97 (b) committed: a write that commits names its outcome in its result", async () => {
    const result = await RAISED.committed();
    assert.equal(result.isError, false);
    assert.equal(JSON.parse(result.content[0].text).outcome, "committed");
  });

  for (const [code, raise] of Object.entries(RAISED).filter(([name]) => name !== "committed")) {
    it(`S97 (b) ${code}: the isError result carries the code, ${WITHOUT_ENVIRONMENT.has(code) ? "no environment" : "the environment"} and its next step`, async () => {
      const result = await raise();
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent?.code, code);
      assert.equal(result.structuredContent.next, CATALOG[code]);
      assert.equal(
        result.structuredContent.environment,
        WITHOUT_ENVIRONMENT.has(code) ? undefined : "alpha",
      );
    });
  }

  it("S97 (c) the README outcome table lists exactly the exported catalog", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const start = readme.indexOf("### Outcome and refusal codes");
    assert.ok(start >= 0, "the README has the outcome table section");
    const section = readme.slice(start, readme.indexOf("\n#", start + 1));
    const rows = Object.fromEntries(
      [...section.matchAll(/^\| `([a-z-]+)` \| (.+?) \|$/gm)].map(([, code, next]) => [
        code,
        next.trim(),
      ]),
    );
    assert.deepEqual(rows, { ...CATALOG });
  });
});
