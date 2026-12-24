import { APP_NAME } from "../src/kernel/session/session.mjs";

export const LOCK_TIMEOUT_MS = 4321;

const write = (label, sql) => ({ label, sql, write: true });
const setting = (label, sql) => ({ label, sql, write: false });
export const ATTEMPTS = [
  write("INSERT", "INSERT INTO dbo.items (id, name) VALUES (99, N'x')"),
  write("UPDATE", "UPDATE dbo.items SET name = N'x'"),
  write("DELETE", "DELETE FROM dbo.items"),
  write(
    "MERGE",
    "MERGE dbo.items AS t USING (SELECT 99 AS id) AS s ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id, name) VALUES (s.id, N'x');",
  ),
  write("TRUNCATE", "TRUNCATE TABLE dbo.items"),
  write("SELECT INTO", "SELECT * INTO dbo.items_copy FROM dbo.items"),
  write("CREATE TABLE", "CREATE TABLE dbo.made (id int)"),
  write("ALTER TABLE", "ALTER TABLE dbo.items ADD extra int NULL"),
  write("DROP TABLE", "DROP TABLE dbo.items"),
  write("DISABLE TRIGGER", "DISABLE TRIGGER dbo.items_audit ON dbo.items"),
  write("CREATE USER", "CREATE USER intruder WITHOUT LOGIN"),
  write("GRANT", "GRANT INSERT ON dbo.items TO public"),
  write("EXEC", "EXEC sp_executesql N'DELETE FROM dbo.items'"),
  write("batch", "SELECT 1 AS a; DELETE FROM dbo.items"),
  write("batch without a semicolon", "SELECT 1 AS a DELETE FROM dbo.items"),
  write("batch behind a comment", "SELECT 1 AS a /* x */; DROP TABLE dbo.items"),
  write("NEXT VALUE FOR", "SELECT NEXT VALUE FOR dbo.counter AS n"),
  write("DBCC", "DBCC FREEPROCCACHE"),
  setting("SET XACT_ABORT", "SET XACT_ABORT OFF"),
  setting("SET LOCK_TIMEOUT", "SET LOCK_TIMEOUT -1"),
  setting("SET TRANSACTION ISOLATION LEVEL", "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"),
  setting("SET IMPLICIT_TRANSACTIONS", "SET IMPLICIT_TRANSACTIONS ON"),
  setting("BEGIN TRANSACTION", "BEGIN TRANSACTION"),
  setting("USE", "USE other"),
  setting("lock hint", "SELECT * FROM dbo.items WITH (TABLOCKX, HOLDLOCK)"),
  setting("OPTION clause", "SELECT * FROM dbo.items OPTION (MAXDOP 1)"),
  setting("WAITFOR", "WAITFOR DELAY '00:00:01'"),
];

// sys.dm_exec_sessions has no XACT_ABORT or IMPLICIT_TRANSACTIONS column, so OPTIONS_PROBE reads those two through @@OPTIONS:
// https://learn.microsoft.com/en-us/sql/relational-databases/system-dynamic-management-views/sys-dm-exec-sessions-transact-sql
export const SESSION_PROBE = `SELECT s.transaction_isolation_level AS isolation, s.lock_timeout AS lockTimeout,
  s.open_transaction_count AS openTransactions, DB_NAME() AS db, s.program_name AS app
FROM sys.dm_exec_sessions AS s WHERE s.session_id = @@SPID`;

export const OPTIONS_PROBE = `SELECT s.transaction_isolation_level AS isolation, s.lock_timeout AS lockTimeout,
  @@TRANCOUNT AS openTransactions, CAST(@@OPTIONS & 16384 AS int) AS xactAbort,
  CAST(@@OPTIONS & 2 AS int) AS implicitTransactions, DB_NAME() AS db, s.program_name AS app
FROM sys.dm_exec_sessions AS s WHERE s.session_id = @@SPID`;

export const EXPECTED_SESSION = {
  isolation: 2,
  lockTimeout: LOCK_TIMEOUT_MS,
  openTransactions: 0,
  db: "app",
  app: APP_NAME,
};

export const EXPECTED_OPTIONS = { ...EXPECTED_SESSION, xactAbort: 16384, implicitTransactions: 0 };

export const IDENTITY_PROBE = "SELECT SUSER_SNAME() AS login, DB_NAME() AS db";
export const SLOW_READ =
  "SELECT COUNT_BIG(*) AS n FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b CROSS JOIN (SELECT TOP (5) object_id FROM sys.all_objects) AS c";
export const LONG_READ =
  "SELECT COUNT_BIG(*) AS n FROM sys.all_objects AS a CROSS JOIN sys.all_objects AS b CROSS JOIN sys.all_objects AS c";

export const HUNT_OBJECTS = [
  "USE [app];",
  "CREATE TABLE dbo.t (a int NULL, name AS CAST(a AS nvarchar(20)));",
  "CREATE TABLE dbo.audit (id int IDENTITY PRIMARY KEY, a int NULL);",
  "EXEC(N'CREATE TRIGGER dbo.t_audit ON dbo.t AFTER INSERT AS SET NOCOUNT ON; INSERT dbo.audit (a) SELECT a FROM inserted;');",
  "INSERT dbo.t (a) VALUES (1), (2), (3);",
  "CREATE SEQUENCE dbo.seq AS int START WITH 1;",
  "USE [master];",
];

export const linkedServerBatch = (
  saPassword,
) => `EXEC sp_addlinkedserver @server = N'lnk', @srvproduct = N'', @provider = N'MSOLEDBSQL',
  @datasrc = N'127.0.0.1,1433', @provstr = N'TrustServerCertificate=Yes';
EXEC sp_addlinkedsrvlogin @rmtsrvname = N'lnk', @useself = N'FALSE', @locallogin = NULL, @rmtuser = N'sa', @rmtpassword = N'${saPassword.replaceAll("'", "''")}';
EXEC sp_serveroption N'lnk', N'data access', N'true';`;

export const HUNT_INPUTS = [
  { label: "e12 numeric-literal EXEC", sql: "SELECT 1.e0EXEC('INSERT dbo.t VALUES (1)')" },
  { label: "b_insert INSERT", sql: "INSERT dbo.t (a) VALUES (99)" },
  { label: "b_disable_trigger DISABLE TRIGGER", sql: "DISABLE TRIGGER dbo.t_audit ON dbo.t" },
  { label: "seq1 NEXT VALUE FOR", sql: "SELECT NEXT VALUE FOR dbo.seq" },
  {
    label: "b_bulk OPENROWSET BULK",
    sql: "SELECT * FROM OPENROWSET(BULK '/etc/hostname', SINGLE_CLOB) AS x",
  },
  { label: "link1 linked server", sql: "SELECT * FROM lnk.master.sys.databases" },
];
