import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";

import { bindRegistration } from "#src/kernel/config/registration.mjs";
import { createTediousExecutor } from "#src/main.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function settleWithin(promise, ms) {
  const started = performance.now();
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), ms);
  });
  const outcome = promise.then(
    (value) => ({ settled: true, value, elapsed: performance.now() - started }),
    (error) => ({ settled: true, error, elapsed: performance.now() - started }),
  );
  return Promise.race([outcome, deadline]).finally(() => clearTimeout(timer));
}

function ownTedious() {
  const state = { connections: [], statements: [] };

  class Request extends EventEmitter {
    constructor(sql, callback) {
      super();
      this.sql = sql;
      this.callback = callback;
    }

    addParameter() {}
  }

  class Connection extends EventEmitter {
    constructor(config) {
      super();
      this.config = config;
      this.current = null;
      state.connections.push(this);
    }

    connect(callback) {
      setImmediate(() => callback(null));
    }

    execSqlBatch(request) {
      this.current = request;
      setImmediate(() => {
        if (/@@TRANCOUNT AS trancount/.test(request.sql)) {
          request.emit("columnMetadata", [{ colName: "trancount" }]);
          request.emit("row", [{ value: 0, metadata: { colName: "trancount" } }]);
        }
        this.current = null;
        request.callback(null, 0);
      });
    }

    execSql(request) {
      this.current = request;
      state.statements.push({ sql: request.sql, answer: () => this.answer(request) });
    }

    answer(request) {
      request.emit("columnMetadata", [{ colName: "n" }]);
      request.emit("row", [{ value: 1, metadata: { colName: "n" } }]);
      this.current = null;
      request.callback(null, 1);
    }

    cancel() {
      return false;
    }

    close() {
      setImmediate(() => this.emit("end"));
    }
  }

  return { module: { Connection, Request, TYPES: { NVarChar: "NVarChar" } }, state };
}

const ENV = { DEFECT_USER: "reader", DEFECT_PASSWORD: "not-a-real-password" };

function binding(entry) {
  const config = {
    schemaVersion: 1,
    environments: {
      alpha: {
        server: "localhost",
        port: 1433,
        databases: ["app", "reporting"],
        auth: {
          type: "sql-login",
          user: { env: "DEFECT_USER" },
          password: { env: "DEFECT_PASSWORD" },
        },
        ...entry,
      },
    },
  };
  return bindRegistration(config, "alpha");
}

describe("the queued-wait defect", () => {
  it("DEFECT-FIFO (b) queued calls get slots in arrival order when slots free one at a time", async () => {
    const fake = ownTedious();
    const executor = createTediousExecutor(
      binding({ limits: { requestTimeoutMs: 5_000, wallClockMs: 5_000, lockTimeoutMs: 100 } }),
      {
        driver: fake.module,
        env: ENV,
        maxConnections: 2,
      },
    );
    const calls = [
      executor.query({ database: "app", sql: "SELECT 1 AS n" }),
      executor.query({ database: "app", sql: "SELECT 2 AS n" }),
    ];
    const waitForStatements = async (count) => {
      const deadline = performance.now() + 2_000;
      while (fake.state.statements.length < count) {
        if (performance.now() > deadline)
          assert.fail(
            `only ${fake.state.statements.length} of ${count} statements reached the driver`,
          );
        await tick();
      }
    };
    await waitForStatements(2);
    for (const n of [3, 4, 5])
      calls.push(executor.query({ database: "reporting", sql: `SELECT ${n} AS n` }));
    await tick();
    for (let freed = 0; freed < 3; freed += 1) {
      fake.state.statements[freed].answer();
      await waitForStatements(3 + freed);
    }
    for (const statement of fake.state.statements.slice(3)) statement.answer();
    const outcome = await settleWithin(Promise.all(calls), 2_000);
    assert.ok(outcome.settled, "the five calls did not settle within 2000 ms");
    assert.deepEqual(
      fake.state.statements.slice(2).map((statement) => statement.sql),
      ["SELECT 3 AS n", "SELECT 4 AS n", "SELECT 5 AS n"],
    );
  });
});
