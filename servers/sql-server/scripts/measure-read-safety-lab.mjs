import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";

import { APP_NAME } from "../src/kernel/session/session.mjs";

export const DB = "measure";
export const ROWS = 200_000;
const LOCKED_ID = 150_000;
export const READER_USER = "measure_reader";
export const BASELINE_APP = "measure-baseline";
export const WRITER_APP = "measure-writer";
export const READER_AUTH = {
  type: "sql-login",
  user: { env: "MEASURE_SQL_USER" },
  password: { env: "MEASURE_SQL_PASSWORD" },
};

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const now = () => performance.now();
export const password = () => `Aa1!${randomBytes(18).toString("base64url")}`;

const role = (program) =>
  program === APP_NAME ? "agent" : program === WRITER_APP ? "writer" : program ? "other" : "system";
const blockerOf = (session, blocking, program) =>
  blocking < 0
    ? `unidentified (${blocking})`
    : blocking === session
      ? "same session"
      : role(program);
const waitClass = (type) => (type?.startsWith("LCK_") ? "lock" : "other");

async function tediousModule() {
  const module = await import("tedious");
  return module.default ?? module;
}

export async function trustingDriver() {
  const tedious = await tediousModule();
  class Connection extends tedious.Connection {
    constructor(config) {
      super({ ...config, options: { ...config.options, trustServerCertificate: true } });
    }
  }
  return { ...tedious, Connection };
}

export function docker(args, env = process.env) {
  return execFileSync("docker", args, {
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

export class Lab {
  static async open({ port, sa, reader }) {
    const lab = new Lab(await tediousModule(), port, sa, reader);
    const deadline = Date.now() + 180_000;
    for (;;) {
      try {
        lab.admin = await lab.connect({ appName: "measure-admin" });
        break;
      } catch (error) {
        if (Date.now() > deadline)
          throw new Error(`SQL Server did not accept a login within 180 s: ${error.message}`);
        await sleep(2_000);
      }
    }
    return lab;
  }

  constructor(tedious, port, sa, reader) {
    Object.assign(this, { tedious, port, sa, reader });
  }

  connect({ appName, database = "master", user = "sa", pass = this.sa } = {}) {
    const connection = new this.tedious.Connection({
      server: "127.0.0.1",
      authentication: { type: "default", options: { userName: user, password: pass } },
      options: {
        port: this.port,
        database,
        appName,
        encrypt: true,
        trustServerCertificate: true,
        requestTimeout: 0,
        rowCollectionOnRequestCompletion: false,
        useColumnNames: false,
      },
    });
    return new Promise((done, fail) =>
      connection.connect((error) => (error ? fail(error) : done(connection))),
    );
  }

  connectReader() {
    return this.connect({
      appName: BASELINE_APP,
      database: DB,
      user: READER_USER,
      pass: this.reader,
    });
  }

  run(connection, sql) {
    return new Promise((done, fail) => {
      const rows = [];
      const request = new this.tedious.Request(sql, (error) => (error ? fail(error) : done(rows)));
      request.on("row", (columns) => rows.push(columns.map((column) => column.value)));
      connection.execSqlBatch(request);
    });
  }

  sql(sql) {
    return this.run(this.admin, sql);
  }

  async openTransactions(program) {
    let count;
    for (let i = 0; i < 20; i += 1) {
      [[count]] = await this.sql(`SELECT COUNT(*) FROM sys.dm_tran_session_transactions AS t
        JOIN sys.dm_exec_sessions AS s ON s.session_id = t.session_id WHERE s.program_name = N'${program}';`);
      if (count === 0) break;
      await sleep(100);
    }
    return count;
  }

  async holdRowLock(id = LOCKED_ID) {
    const writer = await this.connect({ appName: WRITER_APP, database: DB });
    await this.run(
      writer,
      `BEGIN TRAN; UPDATE dbo.items SET payload = REPLICATE(N'y', 100) WHERE id = ${id};`,
    );
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      await this.run(writer, "ROLLBACK;");
      writer.close();
    };
  }

  sampler(programs, intervalMs = 100) {
    const list = programs.map((program) => `N'${program}'`).join(", ");
    const samples = [];
    const pairs = new Map();
    let stop = false;
    const done = (async () => {
      const connection = await this.connect({ appName: "measure-sampler" });
      while (!stop) {
        const [[sessions, lockWaits, tableLocks]] = await this.run(
          connection,
          `SELECT
          (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE program_name = N'${APP_NAME}'),
          (SELECT COUNT(*) FROM sys.dm_exec_requests AS r JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id
             WHERE s.program_name IN (${list}) AND r.wait_type LIKE N'LCK%'),
          (SELECT COUNT(*) FROM sys.dm_tran_locks AS l JOIN sys.dm_exec_sessions AS s ON s.session_id = l.request_session_id
             WHERE s.program_name = N'${APP_NAME}' AND l.resource_type = N'OBJECT' AND l.request_mode IN (N'S', N'X')
               AND l.request_status = N'GRANT' AND l.resource_database_id = DB_ID(N'${DB}'));`,
        );
        const waits = await this.run(
          connection,
          `SELECT ws.program_name, w.session_id, w.blocking_session_id,
            bs.program_name, w.wait_type, w.wait_duration_ms,
            CASE WHEN EXISTS (SELECT 1 FROM sys.dm_os_waiting_tasks AS b
              WHERE b.session_id = w.blocking_session_id AND b.blocking_session_id > 0
                AND b.blocking_session_id <> b.session_id) THEN 1 ELSE 0 END
          FROM sys.dm_os_waiting_tasks AS w
          JOIN sys.dm_exec_sessions AS ws ON ws.session_id = w.session_id
          LEFT JOIN sys.dm_exec_sessions AS bs ON bs.session_id = w.blocking_session_id
          WHERE ws.program_name IN (${list}) AND w.blocking_session_id IS NOT NULL AND w.blocking_session_id <> 0;`,
        );
        const seen = new Map();
        for (const [
          waiterProgram,
          session,
          blocking,
          blockerProgram,
          waitType,
          waitMs,
          blockerWaiting,
        ] of waits) {
          const key = [
            role(waiterProgram),
            blockerOf(session, blocking, blockerProgram),
            waitClass(waitType),
            blockerWaiting ? "yes" : "no",
          ].join("|");
          seen.set(key, (seen.get(key) ?? 0) + 1);
          const pair = pairs.get(key) ?? { peak: 0, longestMs: 0, types: new Set() };
          pair.longestMs = Math.max(pair.longestMs, Number(waitMs));
          pair.types.add(waitType);
          pairs.set(key, pair);
        }
        for (const [key, count] of seen) pairs.get(key).peak = Math.max(pairs.get(key).peak, count);
        samples.push({ sessions, lockWaits, tableLocks });
        await sleep(intervalMs);
      }
      connection.close();
    })().catch((error) => error);
    return async () => {
      stop = true;
      const failure = await done;
      if (failure) throw failure;
      return {
        sessions: Math.max(0, ...samples.map((s) => s.sessions)),
        lockWaits: samples.filter((s) => s.lockWaits > 0).length,
        tableLocks: Math.max(0, ...samples.map((s) => s.tableLocks)),
        pairs: [...pairs].map(([key, pair]) => {
          const [waiter, blocker, wait, blockerWaiting] = key.split("|");
          return {
            waiter,
            blocker,
            wait,
            blockerWaiting,
            peak: pair.peak,
            longestMs: pair.longestMs,
            types: [...pair.types].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
          };
        }),
      };
    };
  }

  close() {
    this.admin.close();
  }
}

export function registration(lab, limits) {
  return {
    environment: "local",
    server: "127.0.0.1",
    port: lab.port,
    databases: [DB],
    auth: READER_AUTH,
    limits,
  };
}

export async function setup(lab) {
  await lab.sql(`CREATE DATABASE ${DB};`);
  await lab.sql(
    `CREATE LOGIN ${READER_USER} WITH PASSWORD = N'${lab.reader}', CHECK_POLICY = OFF;`,
  );
  await lab.sql(`USE ${DB};
    CREATE TABLE dbo.items (id int NOT NULL PRIMARY KEY, payload nvarchar(400) NOT NULL);
    WITH n AS (SELECT TOP (${ROWS}) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) AS id FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b)
    INSERT dbo.items (id, payload) SELECT id, REPLICATE(N'x', 100) FROM n;
    CREATE USER ${READER_USER} FOR LOGIN ${READER_USER};
    ALTER ROLE db_datareader ADD MEMBER ${READER_USER};
    USE master;`);
  const [[version]] = await lab.sql(
    "SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) + N' ' + CAST(SERVERPROPERTY('Edition') AS nvarchar(128));",
  );
  const [[rcsi, adr, optimized]] =
    await lab.sql(`SELECT is_read_committed_snapshot_on, is_accelerated_database_recovery_on,
    CAST(DATABASEPROPERTYEX(N'${DB}', 'IsOptimizedLockingOn') AS int) FROM sys.databases WHERE name = N'${DB}';`);
  return { version, rcsi: Number(rcsi), adr: Number(adr), optimized: Number(optimized ?? 0) };
}
