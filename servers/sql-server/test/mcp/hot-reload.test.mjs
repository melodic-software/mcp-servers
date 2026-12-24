import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { systemClock } from "../../src/adapters/clock/system.mjs";
import { byCodeUnit } from "../support/by-code-unit.mjs";
import {
  base,
  dataOf,
  dropSales,
  edited,
  HELPER,
  READER,
  ROWS_PAST_THE_CAP,
  refusedAsWidening,
  reloadLines,
  SENTINEL,
  scratch,
  sha256,
  start,
  unchanged,
  WIDENING_KEYS,
  widen,
} from "./hot-reload-harness.mjs";

describe("hot reload", () => {
  it("an invalid file keeps reads on the last valid config with a note, refuses write with config-invalid, and still runs apply_config", async () => {
    const s = start();
    const fingerprint = dataOf(await s.call("describe_environments")).fingerprint;
    assert.equal(fingerprint, sha256(Buffer.from(JSON.stringify(base()))));
    s.source.set('{ "schemaVersion": 1, ');
    const read = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(read.isError, false);
    assert.equal(dataOf(read).rows.length, 3);
    assert.deepEqual(dataOf(read).configInvalid, {
      path: s.source.path,
      error: `cannot parse --config ${s.source.path}: it is not valid JSON`,
      generation: 1,
      fingerprint: sha256(Buffer.from('{ "schemaVersion": 1, ')),
    });
    const write = await s.call("write", {
      sql: "DELETE FROM t WHERE id = 1",
      expectedRows: 1,
      environment: "alpha",
      database: "app",
    });
    assert.equal(write.isError, true);
    assert.equal(write.structuredContent.code, "config-invalid");
    const applied = await s.call("apply_config", {
      configText: JSON.stringify(base()),
      expectedFingerprint: sha256(Buffer.from('{ "schemaVersion": 1, ')),
    });
    assert.equal(applied.isError, false, applied.content[0].text);
    assert.equal(dataOf(applied).written, true);
    const after = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(Object.hasOwn(dataOf(after), "configInvalid"), false);
    await s.stop();
  });

  it("holds an added database pattern and an added environment: describe_environments stays unchanged until restart and pendingWidening names them", async () => {
    const s = start();
    const before = await s.call("describe_environments");
    s.source.set(
      edited((c) => {
        c.environments.alpha.databases.push("shop_*");
        c.environments.gamma = {
          server: "gamma-db.example.test",
          databases: ["app"],
          auth: structuredClone(READER),
        };
      }),
    );
    const held = await s.call("describe_environments");
    assert.deepEqual(unchanged(held), unchanged(before));
    assert.deepEqual(dataOf(held).pendingWidening, [
      "/environments/alpha/databases",
      "/environments/gamma",
    ]);
    const refused = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "shop_west",
    });
    assert.equal(refused.structuredContent.code, "database-not-allowed");
    await s.stop();
  });

  it("holds a first valid config after an invalid start as widening, so every call still refuses until restart", async () => {
    const s = start({ config: '{ "schemaVersion": 1, ' });
    s.source.set(base());
    const result = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(result.structuredContent.code, "config-invalid");
    assert.deepEqual(result.structuredContent.pendingWidening, [""]);
    assert.equal(s.fake.connects(), 0);
    await s.stop();
  });

  it("S84: fetches a secret once per connection identity across reloads, and a held auth change fetches nothing", async () => {
    const s = start();
    const few = () => s.call("query", { sql: "SELECT n FROM few", environment: "alpha" });
    await few();
    assert.equal(s.counts.passwordReads, 1);
    for (let i = 0; i < 5; i += 1) {
      s.source.set(base());
      await few();
    }
    assert.equal(s.counts.passwordReads, 1, "unchanged reloads reuse the pooled connection");
    s.source.set(edited((c) => (c.environments.alpha.auth.user = { env: "ALPHA_USER_2" })));
    await few();
    assert.equal(s.counts.passwordReads, 1, "an auth change is held, so nothing is fetched");
    s.source.set(edited(dropSales));
    await few();
    await few();
    assert.equal(
      s.counts.passwordReads,
      2,
      "the applied narrowing changed the connection identity: one fresh fetch, then the new pool",
    );
    await s.stop();
  });

  it("keeps tools/list byte-identical across a narrowing reload, a held widening and an invalid file", async () => {
    const s = start();
    const first = JSON.stringify(await s.list());
    const seen = [];
    for (const next of [
      edited((c) => (c.environments.alpha.limits.rowCap = 2)),
      edited(widen),
      "{ broken",
    ]) {
      s.source.set(next);
      seen.push(dataOf(await s.call("describe_environments")));
      assert.equal(JSON.stringify(await s.list()), first);
    }
    assert.equal(seen[0].environments[0].limits.rowCap, 2, "the narrowing applied");
    assert.ok(seen[1].pendingWidening.length > 0, "the widening was held");
    assert.equal(seen[2].configInvalid.path, s.source.path, "the broken file was seen");
    await s.stop();
  });
});

describe("apply_config writes only narrowing changes", () => {
  it("refuses a changed server with config-widening, naming the key and rule and no value, and leaves the file unchanged", async () => {
    const s = start();
    const fingerprint = dataOf(await s.call("describe_environments")).fingerprint;
    const refused = await refusedAsWidening(
      s,
      edited((c) => (c.environments.alpha.server = "moved-db.example.test")),
      fingerprint,
      [["/environments/alpha/server", "endpoint-changed"]],
    );
    assert.equal(
      refused.content[0].text.includes("moved-db.example.test"),
      false,
      "the refusal names no value",
    );
    assert.equal(
      dataOf(await s.call("describe_environments")).fingerprint,
      fingerprint,
      "the config in force is unchanged",
    );
    await s.stop();
  });

  it("refuses a changed password env reference with config-widening and leaves the file unchanged", async () => {
    const s = start();
    const fingerprint = dataOf(await s.call("describe_environments")).fingerprint;
    await refusedAsWidening(
      s,
      edited((c) => (c.environments.alpha.auth.password.env = "ALPHA_WRITE_PASSWORD")),
      fingerprint,
      [["/environments/alpha/auth/password/env", "auth-changed"]],
    );
    assert.equal(
      dataOf(await s.call("describe_environments")).fingerprint,
      fingerprint,
      "the config in force is unchanged",
    );
    await s.stop();
  });

  it("applies a narrowing change that removes a database: the file holds it and the database refuses on the next call", async () => {
    const s = start();
    const fingerprint = dataOf(await s.call("describe_environments")).fingerprint;
    const next = edited(dropSales);
    const applied = await s.call("apply_config", {
      configText: JSON.stringify(next),
      expectedFingerprint: fingerprint,
    });
    assert.equal(applied.isError, false, applied.content[0].text);
    assert.deepEqual(
      dataOf(applied).narrowing.map(({ pointer }) => pointer),
      ["/environments/alpha/databases"],
    );
    assert.deepEqual(dataOf(applied).widening, []);
    assert.equal(s.source.text(), JSON.stringify(next));
    const refused = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "sales",
    });
    assert.equal(refused.structuredContent.code, "database-not-allowed");
    await s.stop();
  });
});

describe("S76 a reload never mixes configs and never leaks", () => {
  it("(1) a call blocked across a narrowing reload finishes on its start generation", async () => {
    const s = start({
      driver: {
        answer: (sql, { batch }) =>
          batch ? undefined : /AS hold/.test(sql) ? "hang" : ROWS_PAST_THE_CAP,
      },
    });
    const held = s.call("query", { sql: "SELECT 1 AS hold", environment: "alpha" });
    for (let i = 0; i < 100 && s.fake.sends() < 1; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    s.source.set(edited((c) => (c.environments.alpha.limits.requestTimeoutMs = 10_000)));
    await s.call("describe_environments");
    let settled = false;
    held.then(() => {
      settled = true;
    });
    s.clock.advance(10_000);
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      settled,
      false,
      "the narrowed request timeout does not reach a call already running",
    );
    s.clock.advance(10_000);
    const result = await held;
    assert.equal(result.structuredContent.code, "timeout");
    assert.match(result.structuredContent.message, /20000 ms request timeout/);
    const next = s.call("query", { sql: "SELECT 2 AS hold", environment: "alpha" });
    for (let i = 0; i < 100; i += 1) await new Promise((resolve) => setImmediate(resolve));
    s.clock.advance(10_000);
    const late = await next;
    assert.equal(late.structuredContent.code, "timeout");
    assert.match(
      late.structuredContent.message,
      /10000 ms request timeout/,
      "a call that starts after the reload runs on the narrowed timeout",
    );
    await s.stop();
  });

  it("(2) after a narrowing change to the connection identity the next call opens a new connection, and the old one closes", async () => {
    const s = start();
    const few = () => s.call("query", { sql: "SELECT n FROM few", environment: "alpha" });
    await few();
    await few();
    const [first] = s.fake.log.filter(({ event }) => event === "open");
    assert.equal(s.fake.connects(), 1, "the second call reused the pooled connection");
    assert.equal(
      s.fake.log.some(({ event, id }) => event === "close" && id === first.id),
      false,
    );
    s.source.set(edited(dropSales));
    await few();
    const opens = s.fake.log.filter(({ event }) => event === "open");
    assert.equal(opens.length, 2);
    assert.notEqual(opens[1].id, first.id);
    assert.ok(
      s.fake.log.some(({ event, id }) => event === "close" && id === first.id),
      "the retired connection closed",
    );
    await s.stop();
  });

  it("(2) on a partial reload, the environment whose identity narrowed retires its pool and secret, and the one whose identity change is held keeps both", async () => {
    const config = edited(
      (c) => (c.environments.beta.auth.password = { env: "ALPHA_WRITE_PASSWORD" }),
    );
    const s = start({ config });
    const few = async (environment) => {
      const result = await s.call("query", { sql: "SELECT n FROM few", environment });
      assert.equal(result.isError, false, result.content[0].text);
    };
    const opensTo = (server) =>
      s.fake.log.filter(({ event, target }) => event === "open" && target.server === server);
    const closed = (connection) =>
      s.fake.log.some(({ event, id }) => event === "close" && id === connection.id);
    await few("alpha");
    await few("beta");
    const [alphaFirst] = opensTo("alpha-db.example.test");
    const [betaFirst] = opensTo("beta-db.example.test");
    assert.equal(s.counts.passwordReads, 2);
    s.source.set(
      edited((c) => {
        dropSales(c);
        c.environments.beta.server = "beta-replica.example.test";
      }, config),
    );
    await few("alpha");
    await few("beta");
    assert.match(
      reloadLines(s.lines)[0],
      /generation=2 outcome=partial narrowing=.*\/environments\/alpha\/databases.* widening=.*\/environments\/beta\/server/,
    );
    assert.ok(closed(alphaFirst), "alpha's retired connection closed");
    assert.equal(opensTo("alpha-db.example.test").length, 2, "alpha opened a new connection");
    assert.equal(closed(betaFirst), false, "beta's connection stays open");
    assert.deepEqual(
      [opensTo("beta-db.example.test").length, opensTo("beta-replica.example.test").length],
      [1, 0],
      "beta reused its pooled connection to the server in force",
    );
    assert.equal(
      s.counts.passwordReads,
      3,
      "alpha fetched its secret again and beta's stayed remembered",
    );
    assert.deepEqual(dataOf(await s.call("describe_environments")).pendingWidening, [
      "/environments/beta/server",
    ]);
    await s.stop();
  });

  it("(3) a reload opens no connection and fetches no secret", async () => {
    const s = start();
    await s.call("query", { sql: "SELECT n FROM few", environment: "alpha" });
    const [connects, reads] = [s.fake.connects(), s.counts.passwordReads];
    const seen = [];
    for (const next of [
      edited((c) => (c.environments.alpha.limits.rowCap = 2)),
      edited(widen),
      "{ broken",
      base(),
    ]) {
      s.source.set(next);
      seen.push(dataOf(await s.call("describe_environments")));
    }
    assert.deepEqual([s.fake.connects(), s.counts.passwordReads], [connects, reads]);
    assert.equal(seen[0].environments[0].limits.rowCap, 2, "the first reload applied");
    assert.ok(seen[1].pendingWidening.length > 0, "the second was held");
    assert.equal(seen[2].configInvalid.path, s.source.path, "the third was invalid");
    await s.stop();
  });

  it("(4) 100 calls on unchanged content read and parse the file once", async () => {
    const s = start();
    for (let i = 0; i < 100; i += 1) await s.call("describe_environments");
    assert.equal(s.source.counts.reads, 1);
    assert.equal(s.source.counts.stats, 101);
    await s.stop();
  });

  it("(5) 100 applied narrowings of the connection identity leave open connections, timers, helper processes, executors and watchers at their baseline", async () => {
    const pids = join(mkdtempSync(join(scratch, "helper-")), "pids.txt");
    writeFileSync(pids, "");
    const databases = [
      "app",
      ...Array.from({ length: 101 }, (_, i) => `db${String(i).padStart(3, "0")}`),
    ];
    const first = edited((c) => {
      c.environments.alpha.databases = databases;
      c.environments.alpha.auth.password = {
        command: [
          process.execPath,
          "-e",
          "require('fs').appendFileSync(process.argv[1], process.pid + '\\n');process.stdout.write(process.env.ALPHA_PASSWORD)",
          pids,
        ],
        allowedEnv: ["ALPHA_PASSWORD"],
      };
    });
    const s = start({ config: first, extraEnv: process.env });
    const few = async () => {
      const result = await s.call("query", { sql: "SELECT n FROM few", environment: "alpha" });
      assert.equal(result.isError, false, result.content[0].text);
    };
    const helpers = () =>
      process.getActiveResourcesInfo().filter((kind) => kind === "ProcessWrap").length;
    const measure = () => ({
      open: s.fake.state.open,
      timers: s.clock.pending(),
      helpers: helpers(),
      executors: s.executors(),
      watchers: s.source.watchers(),
    });
    await few();
    const baseline = measure();
    assert.deepEqual([baseline.open, baseline.executors], [1, 3]);
    const connects = s.fake.connects();
    for (let i = 1; i <= 100; i += 1) {
      s.source.set(
        edited(
          (c) => (c.environments.alpha.databases = databases.slice(0, databases.length - i)),
          first,
        ),
      );
      await few();
    }
    const reloads = reloadLines(s.lines);
    assert.deepEqual(
      reloads.filter((line) => !line.includes("outcome=applied")),
      [],
      "every change applied",
    );
    assert.equal(reloads.length, 100);
    assert.match(reloads.at(-1), /generation=101 outcome=applied/);
    assert.equal(
      s.fake.connects() - connects,
      100,
      "each applied change opened one new connection",
    );
    const spawned = readFileSync(pids, "utf8").trim().split("\n").map(Number);
    assert.equal(
      spawned.length,
      101,
      "each applied change dropped the remembered password, so it was fetched again",
    );
    assert.deepEqual(measure(), baseline);
    await s.stop();
    assert.equal(s.source.watchers(), 0, "the watcher stops with the server");
  });

  it("a narrowing reload that drops an allowed environment refuses its next call before any connection", async () => {
    const s = start();
    s.source.set(edited((c) => delete c.environments.beta));
    const result = await s.call("query", { sql: "SELECT n FROM t", environment: "beta" });
    assert.equal(result.structuredContent.code, "environment-not-allowed");
    assert.equal(s.fake.connects(), 0);
    await s.stop();
  });
});

describe("S77 a change is seen on the next call", () => {
  async function rowCapIs(s, rowCap) {
    assert.equal(
      dataOf(await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" })).rows.length,
      rowCap,
    );
  }

  it("applies an in-place rewrite and a rename-over rewrite (new ctime only), each on the next call", async () => {
    const s = start();
    s.source.set(edited((c) => (c.environments.alpha.limits.rowCap = 2)));
    await rowCapIs(s, 2);
    const { mtimeMs } = s.source.stat();
    s.source.set(
      edited((c) => (c.environments.alpha.limits.rowCap = 1)),
      { mtimeMs, ctimeMs: mtimeMs + 5 },
    );
    await rowCapIs(s, 1);
    await s.stop();
  });

  it("applies two rewrites with equal markers inside one mtime tick, the second by the same-tick re-read", async () => {
    const s = start();
    const markers = { mtimeMs: s.clock.now(), ctimeMs: s.clock.now() };
    s.source.set(
      edited((c) => (c.environments.alpha.limits.rowCap = 2)),
      markers,
    );
    await rowCapIs(s, 2);
    s.source.set(
      edited((c) => (c.environments.alpha.limits.rowCap = 1)),
      markers,
    );
    await rowCapIs(s, 1);
    await s.stop();
  });

  it("keeps the last valid generation on a torn read and retries on the next call", async () => {
    const s = start();
    const whole = JSON.stringify(edited((c) => (c.environments.alpha.limits.rowCap = 2)));
    s.source.set(whole.slice(0, whole.length - 7));
    await rowCapIs(s, 3);
    s.source.set(whole);
    await rowCapIs(s, 2);
    await s.stop();
  });

  it("on a real file in a temporary directory: in-place, rename-over and same-tick rewrites, and a torn write", async () => {
    const dir = mkdtempSync(join(scratch, "file-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify(base()));
    const s = start({ source: { path }, clock: systemClock });
    const withLock = (lockTimeoutMs) =>
      JSON.stringify(edited((c) => (c.environments.alpha.limits.lockTimeoutMs = lockTimeoutMs)));
    const lockIs = async (value) =>
      assert.equal(
        dataOf(await s.call("describe_environments")).environments[0].limits.lockTimeoutMs,
        value,
      );
    writeFileSync(path, withLock(900));
    await lockIs(900);
    writeFileSync(join(dir, "next.json"), withLock(800));
    renameSync(join(dir, "next.json"), path);
    await lockIs(800);
    writeFileSync(path, withLock(700));
    await lockIs(700);
    writeFileSync(path, withLock(600));
    await lockIs(600);
    writeFileSync(path, withLock(500).slice(0, 20));
    await lockIs(600);
    assert.match(reloadLines(s.lines).at(-1), /outcome=invalid/);
    await s.stop();
  });
});

describe("S79 reload observability", () => {
  it("(1)-(4) one stderr line per reload attempt, a note on every read while invalid, generation N+1 after the fix, and no secret anywhere", async () => {
    const s = start();
    await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    s.source.set(edited((c) => (c.environments.alpha.limits.rowCap = 2)));
    await s.call("describe_environments");
    s.source.set(edited((c) => (c.environments.alpha.limits.rowCap = "two")));
    const invalidResults = [
      await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" }),
      await s.call("list_objects", { environment: "alpha" }),
      await s.call("describe_object", { environment: "alpha", name: "t" }),
      await s.call("preview_write", { environment: "alpha", name: "t" }),
      await s.call("describe_environments"),
      await s.call("write", {
        sql: "DELETE FROM t WHERE id = 1",
        expectedRows: 1,
        environment: "alpha",
        database: "app",
      }),
      await s.call("apply_config", {
        configText: JSON.stringify(edited((c) => (c.environments.alpha.limits.rowCap = 1))),
        expectedFingerprint: `sha256:${"0".repeat(64)}`,
      }),
    ];
    assert.equal(invalidResults[5].structuredContent.code, "config-invalid");
    assert.equal(invalidResults[6].structuredContent.code, "config-fingerprint-mismatch");
    for (const result of invalidResults) {
      const note = dataOf(result).configInvalid;
      assert.equal(note.path, s.source.path);
      assert.match(note.error, /\/environments\/alpha\/limits\/rowCap/);
      assert.equal(note.generation, 2);
    }
    s.source.set(edited((c) => (c.environments.alpha.limits.rowCap = 1)));
    await s.call("describe_environments");
    const reloads = reloadLines(s.lines);
    assert.equal(reloads.length, 3, reloads.join("\n"));
    assert.match(reloads[0], /generation=2 outcome=applied/);
    assert.match(reloads[1], /generation=2 outcome=invalid/);
    assert.match(reloads[2], /generation=3 outcome=applied/);
    await s.stop();
    assert.equal(
      s.lines.some((line) => line.includes(SENTINEL)),
      false,
    );
    assert.equal(s.text.out.includes(SENTINEL), false);
  });

  it("G3: writes the held widening and each closed environment to reload-state.json in the data directory, and removes it only when nothing is held or closed", async () => {
    const stateDir = mkdtempSync(join(scratch, "state-"));
    const statePath = join(stateDir, "reload-state.json");
    const s = start({ stateDir });
    const fingerprint = dataOf(await s.call("describe_environments")).fingerprint;
    s.source.set(edited(widen));
    await s.call("describe_environments");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(Object.keys(state).sort(byCodeUnit), ["fingerprint", "pending", "since"]);
    assert.equal(state.fingerprint, fingerprint);
    assert.deepEqual(state.pending, WIDENING_KEYS);
    assert.equal(readFileSync(statePath, "utf8").includes(HELPER), false);
    s.source.set(base());
    await s.call("describe_environments");
    assert.equal(existsSync(statePath), false);

    s.source.set(edited((c) => (c.environments.alpha.databases = ["extra"])));
    await s.call("describe_environments");
    const closing = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(
      [closing.pending, closing.closed],
      [["/environments/alpha/databases"], ["alpha"]],
    );
    s.source.set(base());
    assert.equal(
      dataOf(await s.call("describe_environments")).configHeld.widening.length,
      0,
      "nothing is held",
    );
    const closedOnly = JSON.parse(readFileSync(statePath, "utf8"));
    assert.deepEqual(Object.keys(closedOnly).sort(byCodeUnit), [
      "closed",
      "fingerprint",
      "pending",
      "since",
    ]);
    assert.deepEqual([closedOnly.pending, closedOnly.closed], [[], ["alpha"]]);
    await s.stop();
  });
});
