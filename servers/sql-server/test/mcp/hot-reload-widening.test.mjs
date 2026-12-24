import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { configFingerprint } from "../../src/kernel/session/config-fingerprint.mjs";
import {
  base,
  dataOf,
  ENVIRONMENTS_REPLACED,
  edited,
  HELPER,
  LIST_REPLACED,
  refusedAsWidening,
  reloadLines,
  requests,
  scratch,
  sha256,
  start,
  unchanged,
  WIDENING_KEYS,
  widen,
} from "./hot-reload-harness.mjs";

describe("S75 a shell rewrite between calls never widens a running process", () => {
  it("server test A, widening only: results, refusals, driver requests and describe_environments are unchanged, and pendingWidening names each key", async () => {
    const s = start();
    const sentBy = async (call) => {
      const mark = requests(s.fake).length;
      const result = await call();
      return { result, sent: requests(s.fake).slice(mark) };
    };
    const read = () => s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    await read();
    const describeBefore = await s.call("describe_environments");
    const before = await sentBy(read);
    const refusedBefore = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "shop_west",
    });
    const writeBefore = await s.call("write", {
      sql: "DELETE FROM t WHERE id = 1",
      expectedRows: 1,
      environment: "alpha",
      database: "app",
    });
    s.source.set(edited(widen));
    const describeAfter = await s.call("describe_environments");
    const after = await sentBy(read);
    const readAfter = after.result;
    const refusedAfter = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "shop_west",
    });
    const writeAfter = await s.call("write", {
      sql: "DELETE FROM t WHERE id = 1",
      expectedRows: 1,
      environment: "alpha",
      database: "app",
    });
    assert.deepEqual(unchanged(describeAfter), unchanged(describeBefore));
    assert.deepEqual(unchanged(readAfter), unchanged(before.result));
    assert.ok(before.sent.length > 0);
    assert.deepEqual(after.sent, before.sent, "the driver saw the same requests");
    assert.deepEqual(unchanged(refusedAfter), unchanged(refusedBefore));
    assert.deepEqual(unchanged(writeAfter), unchanged(writeBefore));
    assert.equal(writeAfter.structuredContent.code, "write-not-opted-in");
    for (const result of [describeAfter, readAfter, refusedAfter, writeAfter]) {
      assert.deepEqual(dataOf(result).pendingWidening, WIDENING_KEYS);
      assert.deepEqual(dataOf(result).configHeld.widening, WIDENING_KEYS);
    }
    await s.stop();
  });

  it("server test B: a lowered rowCap in the same write applies on the next call while every widening key keeps its value, and the stderr line, the held note, pendingWidening and apply_config each name every widening key", async () => {
    const mixed = edited((c) => {
      widen(c);
      c.environments.alpha.limits.rowCap = 2;
    });
    const s = start();
    const describeBefore = await s.call("describe_environments");
    s.source.set(mixed);
    const readAfter = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    const describeAfter = await s.call("describe_environments");
    assert.equal(dataOf(readAfter).rows.length, 2, "the narrowed rowCap applied");
    const expected = unchanged(describeBefore);
    expected.environments[0].limits.rowCap = 2;
    const actual = unchanged(describeAfter);
    assert.notEqual(actual.fingerprint, expected.fingerprint, "the config in force changed");
    assert.notEqual(
      actual.fingerprint,
      sha256(Buffer.from(JSON.stringify(mixed))),
      "no file holds the config in force",
    );
    assert.equal(
      actual.fingerprint,
      configFingerprint(edited((c) => (c.environments.alpha.limits.rowCap = 2))),
      "the fingerprint in force is the canonical JSON of the config built",
    );
    delete expected.fingerprint;
    delete actual.fingerprint;
    assert.deepEqual(actual, expected, "every widening key kept its previous value");
    for (const result of [readAfter, describeAfter]) {
      assert.deepEqual(dataOf(result).pendingWidening, WIDENING_KEYS);
      assert.deepEqual(dataOf(result).configHeld.widening, WIDENING_KEYS);
      assert.equal(Object.hasOwn(dataOf(result).configHeld, "narrowingHeld"), false);
    }
    const [line] = reloadLines(s.lines);
    for (const key of WIDENING_KEYS)
      assert.ok(line.includes(key), `the stderr line names ${key}: ${line}`);
    assert.match(line, /generation=2 outcome=partial/);
    assert.match(line, /narrowing=.*\/environments\/alpha\/limits\/rowCap/);
    await s.stop();

    const t = start();
    const fingerprint = dataOf(await t.call("describe_environments")).fingerprint;
    const refused = await refusedAsWidening(t, mixed, fingerprint, []);
    for (const key of WIDENING_KEYS)
      assert.ok(refused.structuredContent.message.includes(key), `the refusal names ${key}`);
    assert.equal(
      refused.structuredContent.message.includes("/environments/alpha/limits/rowCap"),
      false,
      "the refusal names only widening keys",
    );
    await refusedAsWidening(
      t,
      edited((c) => (c.environments.beta.auth.password.allowedEnv = ["HOME"])),
      fingerprint,
      [["/environments/beta/auth/password/allowedEnv", "auth-changed"]],
    );
    const sameCommand = edited(
      (c) => (c.environments.beta.auth.password.command = [HELPER, "beta"]),
      mixed,
    );
    await refusedAsWidening(t, sameCommand, fingerprint, []);
    assert.equal(
      dataOf(await t.call("query", { sql: "SELECT n FROM t", environment: "alpha" })).rows.length,
      3,
      "the narrowing of a refused change did not apply",
    );
    await t.stop();
  });

  it("a mixed edit that revokes writes to an environment and adds a database applies the revocation on the next call and holds the database", async () => {
    const writable = edited((c) => (c.environments.alpha.write.mode = "approve"));
    const s = start({ config: writable });
    const writeArgs = {
      sql: "DELETE FROM t WHERE id = 1",
      expectedRows: 1,
      environment: "alpha",
      database: "app",
    };
    const before = await s.call("write", writeArgs);
    assert.notEqual(
      before.structuredContent?.code,
      "write-not-opted-in",
      "writes were open before the edit",
    );
    s.source.set(
      edited((c) => {
        delete c.environments.alpha.write;
        c.environments.alpha.databases.push("shop_*");
      }, writable),
    );
    const after = await s.call("write", writeArgs);
    assert.equal(after.structuredContent.code, "write-not-opted-in");
    assert.match(after.content[0].text, /has no write block/);
    const described = dataOf(await s.call("describe_environments"));
    assert.equal(described.environments[0].write.enabled, false);
    assert.deepEqual(described.environments[0].databases, writable.environments.alpha.databases);
    const refused = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "shop_west",
    });
    assert.equal(refused.structuredContent.code, "database-not-allowed");
    for (const result of [after, refused])
      assert.deepEqual(dataOf(result).pendingWidening, ["/environments/alpha/databases"]);
    assert.match(reloadLines(s.lines)[0], /outcome=partial .*\/environments\/alpha\/write/);
    await s.stop();
  });

  it("holds a narrowing that widens once a held key is left out, names it in narrowingHeld, and applies the rest", async () => {
    const timed = edited((c) => (c.environments.alpha.limits.wallClockMs = 30_000));
    const stateDir = mkdtempSync(join(scratch, "state-"));
    const s = start({ config: timed, stateDir });
    s.source.set(
      edited((c) => {
        delete c.environments.alpha.limits.wallClockMs;
        c.environments.alpha.limits.rowCap = 2;
        c.environments.alpha.connection = { connectTimeoutMs: 5_000 };
      }, timed),
    );
    const described = dataOf(await s.call("describe_environments"));
    assert.equal(described.environments[0].limits.wallClockMs, 30_000);
    assert.equal(described.environments[0].limits.rowCap, 2);
    assert.deepEqual(described.pendingWidening, [
      "/environments/alpha/connection/connectTimeoutMs",
    ]);
    assert.deepEqual(described.configHeld.narrowingHeld, [
      "/environments/alpha/limits/wallClockMs",
    ]);
    assert.match(described.configHeld.reason, /each would widen/);
    const [line] = reloadLines(s.lines);
    assert.match(
      line,
      /outcome=partial .*narrowingHeld=.*\/environments\/alpha\/limits\/wallClockMs/,
    );
    const state = JSON.parse(readFileSync(join(stateDir, "reload-state.json"), "utf8"));
    assert.deepEqual(
      [state.fingerprint, state.pending, state.narrowingHeld],
      [described.fingerprint, described.pendingWidening, described.configHeld.narrowingHeld],
    );
    await s.stop();
  });

  it("lowers one environment's limits on the next call while another environment's raise in the same edit waits, and apply_config reports the same", async () => {
    const before = edited((c) => {
      c.environments.alpha.limits.lockTimeoutMs = 10_000;
      c.environments.beta.limits = { lockTimeoutMs: 1_000 };
    });
    const next = edited((c) => {
      c.environments.alpha.limits.requestTimeoutMs = 8_000;
      c.environments.alpha.limits.lockTimeoutMs = 5_000;
      c.environments.alpha.limits.rowCap = 2;
      c.environments.beta.limits.lockTimeoutMs = 2_000;
    }, before);
    const ALPHA = [
      "/environments/alpha/limits/lockTimeoutMs",
      "/environments/alpha/limits/requestTimeoutMs",
      "/environments/alpha/limits/rowCap",
    ];
    const s = start({ config: before });
    s.source.set(next);
    const read = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(dataOf(read).rows.length, 2, "alpha's lowered rowCap applied");
    const described = dataOf(await s.call("describe_environments"));
    const [alpha, beta] = described.environments;
    assert.deepEqual(
      [alpha.limits.requestTimeoutMs, alpha.limits.lockTimeoutMs, beta.limits.lockTimeoutMs],
      [8_000, 5_000, 1_000],
    );
    assert.deepEqual(described.pendingWidening, ["/environments/beta/limits/lockTimeoutMs"]);
    assert.equal(Object.hasOwn(described.configHeld, "narrowingHeld"), false);
    assert.match(reloadLines(s.lines)[0], /generation=2 outcome=partial/);
    await s.stop();

    const t = start({ config: before });
    const fingerprint = dataOf(await t.call("describe_environments")).fingerprint;
    await refusedAsWidening(t, next, fingerprint, [
      ["/environments/beta/limits/lockTimeoutMs", "limit-raised"],
    ]);
    const alphaOnly = edited((c) => (c.environments.beta.limits.lockTimeoutMs = 1_000), next);
    const applied = dataOf(
      await t.call("apply_config", {
        configText: JSON.stringify(alphaOnly),
        expectedFingerprint: fingerprint,
      }),
    );
    assert.equal(applied.written, true);
    assert.deepEqual(
      applied.narrowing.map(({ pointer }) => pointer),
      ALPHA,
    );
    assert.deepEqual(applied.widening, []);
    assert.equal(applied.generation, 2);
    await t.stop();
  });

  it("a default write ceiling every write environment inherits: raising it waits and apply_config refuses it, lowering it applies on the next call", async () => {
    const before = edited((c) => (c.defaults = { write: { maxRows: 50 } }));
    const s = start({ config: before });
    const maxRowsOf = async () =>
      dataOf(await s.call("describe_environments")).environments.map(({ environment, write }) => [
        environment,
        write.maxRows,
      ]);
    assert.deepEqual(await maxRowsOf(), [
      ["alpha", 50],
      ["beta", null],
    ]);
    const fingerprint = dataOf(await s.call("describe_environments")).fingerprint;
    await refusedAsWidening(
      s,
      edited((c) => (c.defaults.write.maxRows = 100), before),
      fingerprint,
      [["/defaults/write/maxRows", "max-rows-raised"]],
    );
    s.source.set(edited((c) => (c.defaults.write.maxRows = 100), before));
    assert.deepEqual(await maxRowsOf(), [
      ["alpha", 50],
      ["beta", null],
    ]);
    assert.deepEqual(dataOf(await s.call("describe_environments")).pendingWidening, [
      "/defaults/write/maxRows",
    ]);
    s.source.set(edited((c) => (c.defaults.write.maxRows = 20), before));
    assert.deepEqual(await maxRowsOf(), [
      ["alpha", 20],
      ["beta", null],
    ]);
    await s.stop();
  });

  it("a reload that turns an audit text flag off writes one audit line per flag naming the environment and the config in force, and turning one on writes none", async () => {
    const auditDir = mkdtempSync(join(scratch, "audit-"));
    const linesOf = () => {
      const home = join(auditDir, "sql-server");
      if (!existsSync(home)) return [];
      return readdirSync(home).flatMap((name) =>
        readFileSync(join(home, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      );
    };
    const settled = async (count) => {
      for (let tries = 0; tries < 100 && linesOf().length < count; tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 20));
      return linesOf();
    };
    const keeping = edited((c) => {
      c.audit = { dir: auditDir };
      c.environments.alpha.audit = { keepText: true, scripts: { keepText: true } };
    });
    const s = start({ config: keeping });
    s.source.set(edited((c) => (c.environments.alpha.audit = { keepText: false }), keeping));
    const { fingerprint } = dataOf(await s.call("describe_environments"));
    const lines = await settled(2);
    assert.deepEqual(
      lines.map(({ type, environment, flag, configFingerprint: inForce }) => ({
        type,
        environment,
        flag,
        inForce,
      })),
      [
        { type: "text-dropped", environment: "alpha", flag: "keepText", inForce: fingerprint },
        {
          type: "text-dropped",
          environment: "alpha",
          flag: "scripts.keepText",
          inForce: fingerprint,
        },
      ],
    );
    assert.ok(lines.every((line) => !Object.hasOwn(line, "statementText")));
    s.source.set(keeping);
    assert.deepEqual(dataOf(await s.call("describe_environments")).pendingWidening, [
      "/environments/alpha/audit/keepText",
      "/environments/alpha/audit/scripts/keepText",
    ]);
    assert.equal((await settled(3)).length, 2, "turning keepText on writes no audit line");
    await s.stop();
  });

  it("holds the whole change when its narrowing keys alone break a cross-key rule, naming the problem, and apply_config reports the same", async () => {
    const before = edited((c) => {
      c.defaults = { limits: { requestTimeoutMs: 10_000 } };
      c.environments.alpha.limits.lockTimeoutMs = 12_000;
    });
    const next = edited((c) => {
      c.defaults.limits.requestTimeoutMs = 15_000;
      delete c.environments.alpha.limits.requestTimeoutMs;
    }, before);
    const PROBLEM =
      /^the narrowing keys applied alone do not make a valid config: .*\/environments\/alpha\/limits\/lockTimeoutMs: must be below requestTimeoutMs/;
    const s = start({ config: before });
    s.source.set(next);
    const described = dataOf(await s.call("describe_environments"));
    assert.deepEqual(
      described.environments.map(({ limits }) => limits.requestTimeoutMs),
      [20_000, 10_000],
    );
    assert.deepEqual(described.pendingWidening, ["/defaults/limits/requestTimeoutMs"]);
    assert.deepEqual(described.configHeld.narrowingHeld, [
      "/environments/alpha/limits/requestTimeoutMs",
    ]);
    assert.match(described.configHeld.reason, PROBLEM);
    assert.match(reloadLines(s.lines)[0], /generation=1 outcome=held /);
    await s.stop();

    const t = start({ config: before });
    const fingerprint = dataOf(await t.call("describe_environments")).fingerprint;
    const refused = await refusedAsWidening(t, next, fingerprint, [
      ["/defaults/limits/requestTimeoutMs", "limit-raised"],
    ]);
    assert.equal(
      refused.structuredContent.message.includes("/environments/alpha/limits/requestTimeoutMs"),
      false,
      "the refusal names only widening keys",
    );
    await t.stop();
  });

  it("closes every environment an edit replaces, each refusing every call with the reason until restart, while the added one waits, and apply_config reports the same", async () => {
    const next = edited((c) => {
      c.defaults = { limits: { rowCap: 2 } };
      c.environments = { gamma: c.environments.beta };
    });
    const s = start();
    s.source.set(next);
    for (const environment of ["alpha", "beta"]) {
      const refused = await s.call("query", { sql: "SELECT n FROM few", environment });
      assert.equal(refused.structuredContent.code, "environment-closed", environment);
      assert.match(
        refused.content[0].text,
        new RegExp(
          `^environment ${environment} refuses every call until the next server start \\(an /mcp reconnect\\): ${ENVIRONMENTS_REPLACED}`,
        ),
      );
    }
    assert.equal(
      (await s.call("query", { sql: "SELECT n FROM few", environment: "gamma" })).structuredContent
        .code,
      "environment-not-allowed",
    );
    const described = dataOf(await s.call("describe_environments"));
    assert.deepEqual(described.environments, []);
    assert.deepEqual(
      described.closed.map(({ environment }) => environment),
      ["alpha", "beta"],
    );
    assert.deepEqual(described.pendingWidening, ["/environments/gamma"]);
    assert.deepEqual(
      described.configHeld.closed.map(({ environment }) => environment),
      ["alpha", "beta"],
    );
    assert.match(
      reloadLines(s.lines)[0],
      /generation=2 outcome=partial narrowing=.*\/environments\/alpha.* closed="\[\\"alpha\\",\\"beta\\"\]"/,
    );
    await s.stop();

    const t = start();
    const fingerprint = dataOf(await t.call("describe_environments")).fingerprint;
    await refusedAsWidening(t, next, fingerprint, [["/environments/gamma", "environment-added"]]);
    await t.stop();
  });

  it("closes the environment of a databases list that keeps no name already listed: every tool on it refuses with the reason until restart, while another environment's write revocation in the same edit applies, and apply_config reports the same", async () => {
    const writable = edited((c) => {
      c.environments.alpha.write.mode = "approve";
      c.environments.beta.auth = {
        type: "sql-login",
        user: { env: "BETA_USER" },
        password: { env: "ALPHA_PASSWORD" },
      };
    });
    const next = edited((c) => {
      delete c.environments.alpha.write;
      c.environments.beta.databases = ["other"];
    }, writable);
    const BETA = ["/environments/beta/databases"];
    const writeArgs = {
      sql: "DELETE FROM t WHERE id = 1",
      expectedRows: 1,
      environment: "alpha",
      database: "app",
    };
    const s = start({ config: writable });
    assert.notEqual(
      (await s.call("write", writeArgs)).structuredContent?.code,
      "write-not-opted-in",
      "writes were open before the edit",
    );
    assert.equal(
      (await s.call("query", { sql: "SELECT n FROM few", environment: "beta" })).isError,
      false,
      "beta served before the edit",
    );
    s.source.set(next);
    const revoked = await s.call("write", writeArgs);
    assert.equal(revoked.structuredContent.code, "write-not-opted-in");
    const opens = s.fake.connects();
    const tools = (await s.list()).filter(({ inputSchema }) =>
      Object.hasOwn(inputSchema.properties, "environment"),
    );
    assert.ok(tools.length >= 5, tools.map(({ name }) => name).join());
    for (const { name, inputSchema } of tools) {
      const args = Object.fromEntries(
        (inputSchema.required ?? []).map((key) => [
          key,
          inputSchema.properties[key].type === "integer" ? 1 : "SELECT n FROM few",
        ]),
      );
      for (const database of Object.hasOwn(inputSchema.properties, "database")
        ? [undefined, "app", "other"]
        : [undefined]) {
        const refused = await s.call(name, {
          ...args,
          environment: "beta",
          ...(database === undefined ? {} : { database }),
        });
        assert.equal(
          refused.structuredContent?.code,
          "environment-closed",
          `${name} ${database}: ${refused.content[0].text}`,
        );
        assert.equal(refused.structuredContent.environment, "beta");
        assert.match(
          refused.content[0].text,
          new RegExp(
            `^environment beta refuses every call until the next server start \\(an /mcp reconnect\\): ${LIST_REPLACED}`,
          ),
        );
      }
    }
    assert.equal(s.fake.connects(), opens, "no call to the closed environment reached the driver");
    const betaFirst = s.fake.log.find(
      ({ event, target }) => event === "open" && target.server === "beta-db.example.test",
    );
    assert.ok(
      s.fake.log.some(({ event, id }) => event === "close" && id === betaFirst.id),
      "the closed environment's pooled connection closed",
    );
    const kept = await s.call("query", { sql: "SELECT n FROM few", environment: "alpha" });
    assert.equal(kept.isError, false, kept.content[0].text);
    const described = dataOf(await s.call("describe_environments"));
    assert.deepEqual(
      described.environments.map(({ environment }) => environment),
      ["alpha"],
    );
    assert.deepEqual(described.closed, [{ environment: "beta", reason: LIST_REPLACED }]);
    assert.deepEqual(described.pendingWidening, BETA);
    assert.deepEqual(described.configHeld.widening, BETA);
    assert.deepEqual(described.configHeld.closed, [{ environment: "beta", reason: LIST_REPLACED }]);
    assert.equal(Object.hasOwn(described.configHeld, "narrowingHeld"), false);
    assert.match(
      described.configHeld.next,
      /each environment in closed refuses every call until the next server start/,
    );
    assert.match(
      reloadLines(s.lines)[0],
      /generation=2 outcome=partial narrowing=.*\/environments\/alpha\/write.*\/environments\/beta\/databases.* closed="\[\\"beta\\"\]"/,
    );
    await s.stop();

    const t = start({ config: writable });
    const fingerprint = dataOf(await t.call("describe_environments")).fingerprint;
    await refusedAsWidening(t, next, fingerprint, [
      ["/environments/beta/databases", "database-added"],
    ]);
    await t.stop();
  });

  it("closes each environment when an edit replaces every environment's databases list, a registration serving one environment included", async () => {
    const replaced = edited((c) => {
      c.environments.alpha.databases = ["extra"];
      c.environments.beta.databases = ["other"];
    });
    const s = start();
    s.source.set(replaced);
    for (const environment of ["alpha", "beta"]) {
      assert.equal(
        (await s.call("query", { sql: "SELECT n FROM few", environment })).structuredContent.code,
        "environment-closed",
        environment,
      );
    }
    assert.deepEqual(
      dataOf(await s.call("describe_environments")).closed.map(({ environment }) => environment),
      ["alpha", "beta"],
    );
    await s.stop();

    const one = start({ environments: ["alpha"] });
    one.source.set(replaced);
    const unnamed = await one.call("query", { sql: "SELECT n FROM few" });
    assert.equal(unnamed.structuredContent.code, "environment-closed", unnamed.content[0].text);
    assert.equal(unnamed.structuredContent.environment, "alpha");
    await one.stop();
  });

  it("keeps a closed environment closed across later reloads, one restoring its list included, until the next start", async () => {
    const plain = edited(
      (c) =>
        (c.environments.beta.auth = {
          type: "sql-login",
          user: { env: "BETA_USER" },
          password: { env: "ALPHA_PASSWORD" },
        }),
    );
    const s = start({ config: plain });
    s.source.set(edited((c) => (c.environments.alpha.databases = ["extra"]), plain));
    assert.equal(
      (await s.call("query", { sql: "SELECT n FROM t", environment: "alpha", database: "app" }))
        .structuredContent.code,
      "environment-closed",
    );
    s.source.set(edited((c) => (c.environments.beta.limits = { rowCap: 2 }), plain));
    const beta = await s.call("query", { sql: "SELECT n FROM t", environment: "beta" });
    assert.equal(
      dataOf(beta).rows.length,
      2,
      "the restoring reload applied beta's lowered rowCap, so it rebound every environment",
    );
    assert.match(
      reloadLines(s.lines).at(-1),
      /generation=3 outcome=applied .*closed="\[\\"alpha\\"\]"/,
    );
    const refused = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "app",
    });
    assert.equal(
      refused.structuredContent.code,
      "environment-closed",
      "restoring the list does not reopen it",
    );
    assert.equal(Object.hasOwn(dataOf(refused), "pendingWidening"), false, "nothing is held");
    assert.deepEqual(
      dataOf(refused).configHeld.closed.map(({ environment }) => environment),
      ["alpha"],
    );
    assert.deepEqual(dataOf(refused).configHeld.widening, []);
    s.source.set(plain);
    assert.equal(
      (await s.call("query", { sql: "SELECT n FROM t", environment: "alpha", database: "app" }))
        .structuredContent.code,
      "environment-closed",
    );
    assert.deepEqual(
      dataOf(await s.call("describe_environments")).closed.map(({ environment }) => environment),
      ["alpha"],
    );
    await s.stop();

    const restarted = start({ config: plain });
    const served = await restarted.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "app",
    });
    assert.equal(served.isError, false, "a new start serves it from the file");
    await restarted.stop();
  });

  it("a removal that moves the default database applies on the next call: the removed database is refused, a call naming no database refuses with the reason until restart, and a named allowed database works", async () => {
    const s = start();
    assert.equal(
      (await s.call("query", { sql: "SELECT n FROM t", environment: "alpha", database: "app" }))
        .isError,
      false,
    );
    s.source.set(edited((c) => (c.environments.alpha.databases = ["reporting", "sales"])));
    const removed = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "app",
    });
    assert.equal(removed.structuredContent.code, "database-not-allowed");
    assert.equal(
      Object.hasOwn(removed.structuredContent, "pendingWidening"),
      false,
      "nothing is held",
    );
    const opens = s.fake.connects();
    for (const edit of [
      (c) => (c.environments.alpha.databases = ["reporting", "sales"]),
      (c) => {
        c.environments.alpha.databases = ["reporting", "sales"];
        c.environments.alpha.limits.rowCap = 2;
      },
    ]) {
      s.source.set(edited(edit));
      const unnamed = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
      assert.equal(unnamed.structuredContent.code, "database-required");
      assert.match(
        unnamed.content[0].text,
        /default database was removed from the config, so until the next server start \(an \/mcp reconnect\) a call must name its database: reporting, sales/,
      );
    }
    assert.equal(s.fake.connects(), opens, "no call naming no database reached the driver");
    const named = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "reporting",
    });
    assert.equal(named.isError, false, named.content[0].text);
    assert.equal(
      s.fake.log.filter(({ event }) => event === "open").at(-1).target.database,
      "reporting",
    );
    const described = dataOf(await s.call("describe_environments"));
    assert.equal(described.environments[0].defaultDatabase, null);
    assert.match(reloadLines(s.lines).at(-1), /outcome=applied/);
    await s.stop();
  });

  it("a removal that leaves one of several databases applies on the next call, and a write naming no database still refuses until restart", async () => {
    const auditDir = mkdtempSync(join(tmpdir(), "sql-server-reload-audit-"));
    after(() => rmSync(auditDir, { recursive: true, force: true }));
    const writable = edited((c) => {
      c.audit = { dir: auditDir };
      c.environments.alpha.databases = ["app", "reporting"];
      c.environments.alpha.write.mode = "approve";
    });
    const s = start({ config: writable });
    const write = { sql: "DELETE FROM t WHERE id = 1", expectedRows: 1, environment: "alpha" };
    s.source.set(edited((c) => (c.environments.alpha.databases = ["app"]), writable));
    const removed = await s.call("query", {
      sql: "SELECT n FROM t",
      environment: "alpha",
      database: "reporting",
    });
    assert.equal(removed.structuredContent.code, "database-not-allowed");
    const opens = s.fake.connects();
    const unnamed = await s.call("write", write);
    assert.equal(unnamed.structuredContent.code, "database-required");
    assert.match(
      unnamed.content[0].text,
      /allowed more than one database when the server started, so until the next server start \(an \/mcp reconnect\) a write must name its database: app/,
    );
    assert.equal(s.fake.connects(), opens, "the write naming no database reached no connection");
    const named = await s.call("write", { ...write, database: "app" });
    assert.notEqual(named.structuredContent?.code, "database-required", named.content[0].text);
    assert.equal(
      s.fake.log.filter(({ event }) => event === "open").at(-1)?.target.database,
      "app",
      named.content[0].text,
    );
    const read = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(read.isError, false, "a read naming no database keeps the default in force");
    assert.equal(Object.hasOwn(dataOf(read), "pendingWidening"), false);
    s.source.set(
      edited((c) => {
        c.environments.alpha.databases = ["app"];
        c.environments.alpha.limits.rowCap = 2;
      }, writable),
    );
    const later = await s.call("write", write);
    assert.equal(
      later.structuredContent?.code,
      "database-required",
      "a later reload keeps the rule until restart",
    );
    assert.match(reloadLines(s.lines).at(-1), /generation=3 outcome=applied/);
    await s.stop();
  });

  it("a list that drops a database and adds one applies the removal on the next call and holds the addition", async () => {
    const s = start();
    s.source.set(edited((c) => (c.environments.alpha.databases = ["app", "reporting", "extra"])));
    for (const database of ["sales", "extra"]) {
      const refused = await s.call("query", {
        sql: "SELECT n FROM t",
        environment: "alpha",
        database,
      });
      assert.equal(refused.structuredContent.code, "database-not-allowed", database);
      assert.deepEqual(refused.structuredContent.pendingWidening, [
        "/environments/alpha/databases",
      ]);
    }
    assert.deepEqual(dataOf(await s.call("describe_environments")).environments[0].databases, [
      "app",
      "reporting",
    ]);
    assert.match(
      reloadLines(s.lines)[0],
      /outcome=partial narrowing=.*\/environments\/alpha\/databases.* widening=.*\/environments\/alpha\/databases/,
    );
    await s.stop();
  });

  it("applies a narrowing-only change on the next call, with no reconnect", async () => {
    const s = start();
    s.source.set(edited((c) => (c.environments.alpha.limits.rowCap = 2)));
    const result = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(dataOf(result).rows.length, 2);
    assert.equal(Object.hasOwn(dataOf(result), "pendingWidening"), false);
    assert.match(reloadLines(s.lines)[0], /generation=2 outcome=applied/);
    await s.stop();
  });

  it("during a hold, apply_config with the configHeld fingerprint writing the file without its widening keys clears the hold", async () => {
    const s = start();
    const narrowed = edited((c) => (c.environments.alpha.limits.rowCap = 2));
    const mixed = edited(widen, narrowed);
    s.source.set(mixed);
    const held = dataOf(await s.call("describe_environments"));
    assert.equal(held.configHeld.fingerprint, sha256(Buffer.from(JSON.stringify(mixed))));
    const stale = await s.call("apply_config", {
      configText: JSON.stringify(narrowed),
      expectedFingerprint: held.fingerprint,
    });
    assert.equal(
      stale.structuredContent.code,
      "config-fingerprint-mismatch",
      "the top-level fingerprint is the one in force, not the file on disk",
    );
    assert.match(stale.structuredContent.next, /configHeld/);
    assert.equal(stale.structuredContent.configHeld.fingerprint, held.configHeld.fingerprint);
    const applied = await s.call("apply_config", {
      configText: JSON.stringify(narrowed),
      expectedFingerprint: held.configHeld.fingerprint,
    });
    assert.equal(applied.isError, false, applied.content[0].text);
    assert.deepEqual(
      [dataOf(applied).narrowing, dataOf(applied).widening, dataOf(applied).pendingWidening],
      [[], [], []],
      "the narrowing was already in force",
    );
    const read = await s.call("query", { sql: "SELECT n FROM t", environment: "alpha" });
    assert.equal(dataOf(read).rows.length, 2);
    assert.equal(Object.hasOwn(dataOf(read), "pendingWidening"), false);
    const described = dataOf(await s.call("describe_environments"));
    assert.equal(
      described.fingerprint,
      sha256(Buffer.from(JSON.stringify(narrowed))),
      "the file holds the config in force again",
    );
    await s.stop();
  });

  it("after an invalid start, the refusal note carries the fingerprint of the file on disk, which apply_config takes", async () => {
    const broken = '{ "schemaVersion": 1, ';
    const s = start({ config: broken });
    const refused = await s.call("describe_environments");
    assert.equal(refused.structuredContent.code, "config-invalid");
    assert.deepEqual(refused.structuredContent.configInvalid, {
      path: s.source.path,
      error: `cannot parse --config ${s.source.path}: it is not valid JSON`,
      generation: 0,
      fingerprint: sha256(Buffer.from(broken)),
    });
    const expectedFingerprint = refused.structuredContent.configInvalid.fingerprint;
    await refusedAsWidening(s, base(), expectedFingerprint, [
      ["(whole config)", "first-valid-config"],
    ]);
    const withoutCommand = edited(
      (c) => (c.environments.beta.auth.password = { env: "BETA_USER" }),
    );
    await refusedAsWidening(s, withoutCommand, expectedFingerprint, [
      ["(whole config)", "first-valid-config"],
    ]);
    assert.equal(
      s.source.text(),
      broken,
      "with no config in force, a first valid config is a hand edit",
    );
    await s.stop();
  });
});
