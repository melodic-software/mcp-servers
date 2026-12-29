import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { connectRows } from "../../skills/setup/scripts/connect.mjs";
import { createFakeDriver } from "../../src/adapters/driver/fake.mjs";
import { DriverError } from "../../src/kernel/session/driver-error.mjs";

const SENTINEL = "sentinel-password-7f3a";
const auth = (prefix) => ({
  type: "sql-login",
  user: { env: `${prefix}_USER` },
  password: { env: `${prefix}_PASSWORD` },
});
const config = {
  schemaVersion: 1,
  environments: {
    broken: { server: "broken.example.test", databases: ["app"], auth: auth("BROKEN") },
    healthy: { server: "healthy.example.test", databases: ["app"], auth: auth("HEALTHY") },
  },
};
const env = {
  BROKEN_USER: "b",
  BROKEN_PASSWORD: SENTINEL,
  HEALTHY_USER: "h",
  HEALTHY_PASSWORD: "healthy-password-1",
};

const answer = (sql) => {
  if (sql.includes("@@SERVERNAME AS serverName")) return [["healthy-host", "h", 16]];
  if (sql.includes("HAS_DBACCESS")) return [["master"], ["app"], ["other"]];
  if (sql.includes("fn_my_permissions")) return [["SELECT"], ["CONNECT"]];
  if (sql.includes("sys.servers")) return [];
  return [[5]];
};

describe("connect mode reads through the session and goes on past a failure (S106)", () => {
  it("sends read batches only, never a transaction, and prints no password", async () => {
    const driver = createFakeDriver({
      answer,
      connectError: (_attempt, target) =>
        target.server === "broken.example.test"
          ? new DriverError(`login failed for ${SENTINEL}`, { kind: "auth", number: 18456 })
          : undefined,
    });
    const rows = await connectRows({ config, environments: ["broken", "healthy"], env, driver });
    const text = rows.map((row) => `${row.status} ${row.item}: ${row.detail}`).join("\n");
    assert.match(text, /^FAIL connect broken read: /m);
    assert.match(text, /^PASS connect healthy read: reached healthy-host as h/m);
    assert.match(text, /^PASS grants healthy read: checked app: no permission that changes data/m);
    assert.match(
      text,
      /^FAIL databases healthy read: other is reachable but outside the allow-list app/m,
    );
    assert.match(text, /^INFO databases healthy read system: reachable system databases: master/m);
    assert.ok(!text.includes(SENTINEL), text);
    const sent = driver.log.filter((entry) => entry.event === "request").map((entry) => entry.sql);
    assert.ok(sent.length > 0);
    for (const sql of sent) {
      assert.doesNotMatch(sql, /\bBEGIN\s+TRAN/i, sql);
      assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|MERGE|EXEC|CREATE|ALTER|DROP)\b/i, sql);
    }
  });
});

describe("connect mode reports an environment or a check it cannot finish", () => {
  it("names an environment that does not bind and goes on with the next one", async () => {
    const rows = await connectRows({
      config,
      environments: ["missing", "healthy"],
      env,
      driver: createFakeDriver({ answer }),
    });
    assert.deepEqual([rows[0].status, rows[0].item], ["FAIL", "connect missing"]);
    assert.deepEqual([rows[1].status, rows[1].item], ["PASS", "connect healthy read"]);
  });

  it("keeps the rows before a query that fails and names its error code", async () => {
    const rows = await connectRows({
      config,
      environments: ["healthy"],
      env,
      driver: createFakeDriver({
        answer: (sql) => {
          if (sql.includes("fn_my_permissions"))
            throw new DriverError("permission query refused", { kind: "server", number: 229 });
          return answer(sql);
        },
      }),
    });
    assert.deepEqual(
      rows.map(({ status, item }) => [status, item]),
      [
        ["PASS", "connect healthy read"],
        ["INFO", "databases healthy read system"],
        ["FAIL", "grants healthy read"],
      ],
    );
    assert.match(rows[2].detail, /permission query refused/);
  });
});

describe("connect mode reports a read login that can change data", () => {
  for (const { readMode, status, reason } of [
    { status: "FAIL", reason: "; remove those grants from the principal" },
    {
      readMode: "filtered-admin",
      status: "WARN",
      reason: " (filtered-admin: the reject list, not the login, keeps reads read-only)",
    },
  ]) {
    it(`reports ${status} for UPDATE when readMode is ${readMode ?? "the default"}`, async () => {
      const rows = await connectRows({
        config: {
          schemaVersion: 1,
          environments: {
            healthy: { ...config.environments.healthy, ...(readMode ? { readMode } : {}) },
          },
        },
        environments: ["healthy"],
        env,
        driver: createFakeDriver({
          answer: (sql) =>
            sql.includes("fn_my_permissions") ? [["SELECT"], ["UPDATE"]] : answer(sql),
        }),
      });
      assert.deepEqual(
        rows.filter((row) => row.item === "grants healthy read"),
        [{ status, item: "grants healthy read", detail: `checked app: UPDATE${reason}` }],
      );
    });
  }
});

describe("connect mode checks the DMV permission script signatures need, by engine version (PLAN D26)", () => {
  const scripted = {
    schemaVersion: 1,
    environments: {
      lab: {
        server: "lab.example.test",
        databases: ["app"],
        auth: auth("LAB"),
        local: true,
        expect: { serverName: "lab-host" },
        write: { auth: auth("LABW"), mode: "approve" },
        scripts: { mode: "approve" },
      },
    },
  };
  const labEnv = {
    LAB_USER: "r",
    LAB_PASSWORD: "lab-password-1",
    LABW_USER: "w",
    LABW_PASSWORD: "lab-password-2",
  };
  for (const { major, grant, held, status } of [
    { major: 16, grant: "VIEW SERVER PERFORMANCE STATE", held: 1, status: "PASS" },
    { major: 16, grant: "VIEW SERVER PERFORMANCE STATE", held: 0, status: "FAIL" },
    { major: 15, grant: "VIEW SERVER STATE", held: 0, status: "FAIL" },
    { major: 15, grant: "VIEW SERVER STATE", held: 1, status: "PASS" },
  ]) {
    it(`asks for ${grant} on major version ${major} and reports ${status} when it is ${held ? "held" : "missing"}`, async () => {
      const driver = createFakeDriver({
        answer: (sql) => {
          if (sql.includes("@@SERVERNAME AS serverName")) return [["lab-host", "w", major]];
          if (sql.includes("HAS_PERMS_BY_NAME"))
            return [[sql.includes(`'${grant}'`) ? held : 1 - held]];
          return answer(sql);
        },
      });
      const rows = await connectRows({
        config: scripted,
        environments: ["lab"],
        env: labEnv,
        driver,
      });
      const dmv = rows.filter((row) => row.item === "dmv permission lab");
      assert.equal(dmv.length, 1, JSON.stringify(rows));
      assert.equal(dmv[0].status, status);
      assert.equal(
        dmv[0].detail,
        `${grant} is ${held ? "held" : "missing"}; script signatures need it`,
      );
    });
  }
});

describe("connect mode names the ways a read reaches a linked server and how to close them", () => {
  const remedy =
    "; drop each linked server that is not needed, or remove its default login mapping and any mapping for this login (sp_droplinkedsrvlogin)" +
    "; a login that can alter linked servers or logins still sees every linked server, so use one that cannot" +
    "; read.validate is not a fix: it does not stop a view or synonym";
  const linkedDetail = async (read) => {
    const rows = await connectRows({
      config: {
        schemaVersion: 1,
        environments: {
          lab: {
            server: "localhost",
            databases: ["app"],
            auth: auth("LAB"),
            local: true,
            expect: { serverName: "healthy-host" },
            ...(read === undefined ? {} : { read }),
          },
        },
      },
      environments: ["lab"],
      env: { LAB_USER: "r", LAB_PASSWORD: "lab-password-1" },
      driver: createFakeDriver({
        answer: (sql) => (sql.includes("sys.servers") ? [["remote-one"]] : answer(sql)),
      }),
    });
    const linked = rows.filter((row) => row.item === "linked servers lab");
    assert.equal(linked.length, 1, JSON.stringify(rows));
    assert.equal(linked[0].status, "WARN");
    return linked[0].detail;
  };

  for (const read of [undefined, { validate: true }]) {
    it(`names views and synonyms only when read is ${JSON.stringify(read)}`, async () => {
      assert.equal(
        await linkedDetail(read),
        `remote-one; a read can reach them through a view or synonym over a linked server${remedy}`,
      );
    });
  }

  it("adds four-part names and OPENQUERY when read.validate is false", async () => {
    assert.equal(
      await linkedDetail({ validate: false }),
      `remote-one; a read can reach them through a view or synonym over a linked server, and through four-part names or OPENQUERY because read.validate is false${remedy}`,
    );
  });
});
