import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createFakeClock } from "../../src/adapters/clock/fake.mjs";
import { SCRIPT_TOKEN_LIFETIME_MS } from "../../src/kernel/config/defaults.mjs";
import { bindRegistration } from "../../src/kernel/config/registration.mjs";
import { REFUSALS } from "../../src/kernel/policy/refusals.mjs";
import { createServer } from "../../src/main.mjs";
import { LEGACY_PROTOCOL_VERSION, PROTOCOL_VERSION } from "../../src/mcp/server.mjs";
import { byCodeUnit } from "../support/by-code-unit.mjs";
import {
  DATABASES,
  FILE_CONFIG,
  fakeExecutor,
  fromFakeFile,
  modernMeta,
  READER,
  WRITER,
} from "./server-harness.mjs";
import { scriptStack } from "./stack.mjs";

describe("the refusal text", () => {
  const config = {
    environments: {
      alpha: {
        server: "localhost",
        databases: DATABASES,
        auth: READER,
        write: { auth: WRITER, maxRows: 5 },
      },
      beta: { server: "localhost", databases: ["app"], auth: READER },
    },
  };
  const served = (name, write, change = (binding) => binding) => [
    name,
    {
      binding: change(bindRegistration(config, name, { write })),
      executor: fakeExecutor(),
      writeExecutor: fakeExecutor(),
    },
  ];
  const twoEnvironments = (write) => ({
    write,
    environments: new Map([served("alpha", write), served("beta", false)]),
  });
  const brokenMatcher = {
    write: false,
    environments: new Map([
      served("alpha", false, (binding) => ({
        ...binding,
        allows: () => {
          throw new Error("matcher fault");
        },
      })),
    ]),
  };
  const alphaWith = (change) => ({
    write: true,
    environments: new Map([served("alpha", true, change)]),
  });
  const confirming = (fields = {}) =>
    alphaWith((binding) => ({
      ...binding,
      local: true,
      write: { ...binding.write, confirmAbove: 0, ...fields },
    }));
  const DELETE_ONE = {
    sql: "DELETE FROM orders WHERE id = 1",
    expectedRows: 1,
    environment: "alpha",
    database: "app",
  };
  const expiredToken = async () => {
    const state = confirming({ previewTokenLifetimeMs: 1 });
    const { result } = await createServer({ state }).handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "preview_write", arguments: { ...DELETE_ONE, name: "orders" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return {
      state,
      args: { ...DELETE_ONE, previewToken: JSON.parse(result.content[0].text).previewToken },
    };
  };
  const SCRIPT = { scriptText: "UPDATE orders SET n = 1;", environment: "alpha", database: "app" };
  const scripted = async (options = {}, args = {}, { commits, expire = false } = {}) => {
    const s = scriptStack(options);
    const state = { write: true, environments: s.served };
    if (commits === undefined) return { state, args: { ...SCRIPT, ...args } };
    const server = createServer({ state, clock: options.clock });
    const dry = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "script_dry_run", arguments: SCRIPT },
    });
    const { token } = JSON.parse(dry.result.content[0].text);
    for (let i = 0; i < commits; i += 1)
      await server.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "script_commit", arguments: { ...SCRIPT, token } },
      });
    if (expire) options.clock.advance(SCRIPT_TOKEN_LIFETIME_MS);
    return { state, clock: options.clock, args: { ...SCRIPT, token, ...args } };
  };
  const CASES = [
    ["audit-unavailable", twoEnvironments(true), "write", DELETE_ONE],
    [
      "client-not-accepted",
      alphaWith((binding) => ({ ...binding, acceptedClients: ["listed-client"] })),
      "write",
      DELETE_ONE,
    ],
    ["preview-token-required", confirming(), "write", DELETE_ONE],
    [
      "preview-token-mismatch",
      confirming(),
      "write",
      { ...DELETE_ONE, previewToken: "never-issued" },
    ],
    ["preview-token-expired", undefined, "write", expiredToken],
    [
      "config-invalid",
      {
        failure: "no environment is served: the config c.json is not in force: bad",
        environments: new Map(),
      },
      "query",
      { sql: "SELECT 1 AS one" },
    ],
    ["environment-required", twoEnvironments(false), "query", { sql: "SELECT 1 AS one" }],
    [
      "environment-not-allowed",
      twoEnvironments(false),
      "query",
      { sql: "SELECT 1 AS one", environment: "gamma" },
    ],
    [
      "environment-closed",
      { ...twoEnvironments(false), closed: new Map([["gamma", "a config reload closed it"]]) },
      "query",
      { sql: "SELECT 1 AS one", environment: "gamma" },
    ],
    [
      "project-not-allowed",
      alphaWith((binding) => ({ ...binding, allowedProjectRoots: ["/nowhere"] })),
      "query",
      { sql: "SELECT 1 AS one", environment: "alpha" },
    ],
    [
      "database-required",
      twoEnvironments(true),
      "write",
      { sql: "DELETE FROM orders WHERE id = 1", expectedRows: 1, environment: "alpha" },
    ],
    [
      "database-not-allowed",
      twoEnvironments(false),
      "list_objects",
      { environment: "alpha", database: "master" },
    ],
    [
      "write-not-opted-in",
      twoEnvironments(false),
      "write",
      {
        sql: "DELETE FROM orders WHERE id = 1",
        expectedRows: 1,
        environment: "alpha",
        database: "app",
      },
    ],
    [
      "expected-rows-above-max",
      twoEnvironments(true),
      "write",
      { sql: "DELETE FROM orders", expectedRows: 6, environment: "alpha", database: "app" },
    ],
    [
      "statement-refused",
      twoEnvironments(false),
      "query",
      { sql: "DELETE FROM orders", environment: "beta" },
    ],
    [
      "statement-too-long",
      alphaWith((binding) => ({ ...binding, limits: { ...binding.limits, maxStatementChars: 8 } })),
      "query",
      { sql: "SELECT 1 AS one", environment: "alpha", database: "app" },
    ],
    [
      "invalid-arguments",
      twoEnvironments(false),
      "describe_object",
      { environment: "beta", server: "other-host", name: "orders" },
    ],
    ["policy-error", brokenMatcher, "preview_write", { name: "orders", database: "app" }],
    [
      "config-fingerprint-mismatch",
      fromFakeFile(FILE_CONFIG),
      "apply_config",
      { configText: JSON.stringify(FILE_CONFIG), expectedFingerprint: "sha256:not-the-file" },
    ],
    [
      "config-widening",
      undefined,
      "apply_config",
      () => {
        const state = fromFakeFile(FILE_CONFIG);
        const auth = { ...READER, password: { command: ["/bin/sh", "-c", "echo pw"] } };
        const configText = JSON.stringify({
          ...FILE_CONFIG,
          environments: { alpha: { ...FILE_CONFIG.environments.alpha, auth } },
        });
        return {
          state,
          args: { configText, expectedFingerprint: state.peek().config.fingerprint() },
        };
      },
    ],
    [
      "scripts-not-opted-in",
      undefined,
      "script_dry_run",
      () => scripted({ environments: { alpha: { local: true } } }),
    ],
    [
      "script-refused",
      undefined,
      "script_dry_run",
      () => scripted({}, { scriptText: "USE shop_west" }),
    ],
    [
      "script-token-unknown",
      undefined,
      "script_commit",
      () => scripted({}, { token: "never-issued" }),
    ],
    ["script-token-reused", undefined, "script_commit", () => scripted({}, {}, { commits: 1 })],
    [
      "script-token-mismatch",
      undefined,
      "script_commit",
      () => scripted({}, { scriptText: "UPDATE orders SET n = 9;" }, { commits: 0 }),
    ],
    [
      "script-token-expired",
      undefined,
      "script_commit",
      () => scripted({ clock: createFakeClock() }, {}, { commits: 0, expire: true }),
    ],
  ];

  it("covers every refusal code", () => {
    assert.deepEqual(
      CASES.map(([code]) => code).sort(byCodeUnit),
      Object.keys(REFUSALS).sort(byCodeUnit),
    );
  });

  for (const [code, given, tool, made] of CASES) {
    for (const modern of [true, false]) {
      it(`ends the refusal text with its fields as one JSON line: ${code} from ${tool} (${modern ? PROTOCOL_VERSION : LEGACY_PROTOCOL_VERSION})`, async () => {
        const { state, args, clock } =
          typeof made === "function" ? await made() : { state: given, args: made };
        const server = createServer({ state, ...(clock === undefined ? {} : { clock }) });
        const { result } = await server.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: args, ...(modern ? { _meta: modernMeta } : {}) },
        });
        assert.equal(result.isError, true);
        const { message, ...fields } = result.structuredContent;
        assert.equal(fields.code, code);
        assert.equal(fields.next, REFUSALS[code]);
        const lines = result.content[0].text.split("\n");
        assert.equal(lines.length, 2);
        assert.equal(lines[0], message);
        assert.deepEqual(JSON.parse(lines[1]), fields);
      });
    }
  }

  it("names the resolved environment in the refusal text line", async () => {
    const server = createServer({ state: twoEnvironments(false) });
    const { result } = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "query", arguments: { sql: "DELETE FROM orders", environment: "beta" } },
    });
    assert.deepEqual(JSON.parse(result.content[0].text.split("\n")[1]), {
      code: "statement-refused",
      environment: "beta",
      next: REFUSALS["statement-refused"],
    });
  });
});
