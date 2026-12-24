# What keeps a registration read-only

The read-only database principal you create is the guarantee. A registration on a login that can
write is not read-only, whatever the reject list does. A **guarantee** holds whatever SQL the agent
sends; a **heuristic** holds only until the agent's SQL undoes or evades it.

| Control | Label | In this release |
| --- | --- | --- |
| Read-only principal (a login or Entra identity with read grants only) | guarantee | You create it |
| Request timeout | guarantee | `src/kernel/session/session.mjs` |
| Per-call time budget over queue, credentials, connect and the request | guarantee | `src/kernel/session/pool-registry.mjs`, `src/kernel/session/session.mjs` |
| Streaming row cap and result-size bound with prompt cancel | guarantee | `src/kernel/session/session.mjs` |
| Server identity check (`expect`) in the first batch | guarantee | `src/kernel/session/session.mjs` |
| Transaction check after each call (`@@TRANCOUNT` above 0 discards the connection) | guarantee | `src/kernel/session/session.mjs` |
| Rollback guard before each call (`IF @@TRANCOUNT > 0 ROLLBACK`) | guarantee | `src/kernel/session/session.mjs` |
| Discard the connection after a timeout, cancel or error | guarantee | `src/kernel/session/session.mjs` |
| `SET XACT_ABORT ON` per call | heuristic | `src/kernel/session/session.mjs` |
| Pinned isolation (`READ COMMITTED`) per call | heuristic | `src/kernel/session/session.mjs` |
| `SET LOCK_TIMEOUT` and `SET DEADLOCK_PRIORITY` per call | heuristic | `src/kernel/session/session.mjs` |
| `OPTION (MAXDOP, MAX_GRANT_PERCENT)` appended to each query when configured | heuristic | `src/features/read/tools.mjs` |
| Single-statement reject list | heuristic | `src/features/read/statement.mjs` |

## The executor

Each call takes a connection from the process's pools and runs, in order:

1. One batch: `IF @@TRANCOUNT > 0 ROLLBACK`, `SET IMPLICIT_TRANSACTIONS OFF`, `SET XACT_ABORT ON`,
   `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`, `SET LOCK_TIMEOUT <lockTimeoutMs>` and
   `SET DEADLOCK_PRIORITY <deadlockPriority>`, a check that the session is signed in as its own
   login that refuses one that is not with `identity-drift`, and, when the environment sets
   `expect`, a check of `@@SERVERNAME` and `SERVERPROPERTY('EngineEdition')` that refuses a
   different server with `refused-identity` before the statement is sent. It runs as a plain
   batch, because SQL Server restores a `SET` made inside `sp_executesql` when that batch returns.
2. The statement, in autocommit: no transaction is opened around it. On `query`, when the
   environment sets `limits.maxDop` or `limits.maxGrantPercent`, the server appends
   `OPTION (MAXDOP n, MAX_GRANT_PERCENT = p)` on a line of its own, after any trailing semicolon
   or comment, once the reject list has accepted the statement.
3. `SELECT @@TRANCOUNT`. Above 0, the connection is closed, never reused.

Each call has one time budget, `limits.wallClockMs` (left out, `requestTimeoutMs` plus
`connection.connectTimeoutMs`), that starts when the call arrives and covers the wait for a
connection, resolving its credentials, the connect and the request. The request's own timer is the
smaller of `requestTimeoutMs` and the budget left, and cancels the running request when it fires.
A call that outruns its budget fails with `busy` (still waiting for a connection) or `timeout`,
naming the phase. A `write` takes `requestTimeoutMs`, `lockTimeoutMs` and `wallClockMs` from
`write.limits` where it sets them.
The row cap counts rows as they stream: the first row past `rowCap` cancels the request, and the
call returns the rows it kept with `truncated: true` and `truncatedBy: "rows"`. A `query` result
is also bounded in size: the row that would take its JSON text past `limits.maxResultChars`
cancels the request, and the call returns the rows before it with `truncatedBy: "chars"`. The
default bound is `MAX_RESULT_CHARS`, the size above which Claude Code saves a tool result to a
file; raise it for a consumer that wants wider results whole. After a timeout, a cancel, an
error or a truncated result, the connection is closed. The defaults for `requestTimeoutMs`,
`lockTimeoutMs` and `rowCap` come from a measurement against a local container with a concurrent
writer: [read-safety-measurement.md](read-safety-measurement.md) holds the
results, the chosen row of every default and how to rerun `scripts/measure-read-safety.mjs`, and
`describe_environments` returns the values in force.

One process holds one pool for each environment and principal it serves, created on first use.
A pool holds at most `connection.poolMax` connections (default `POOL_MAX`), each opened to one
database of the allow-list; when every connection is in use, calls wait in arrival order, each
until its own budget ends, and `limits.maxQueue` caps how many may wait. A connection closes
after `connection.idleTimeoutMs` idle (default `IDLE_TIMEOUT_MS`), and one older than
`connection.maxLifetimeMs` (default `MAX_LIFETIME_MS`) closes when it is next checked out or
returned; no timer ever opens one. A connection returns to its pool only after a clean call. The
config's top-level `limits` adds two optional caps across environments, off when unset:
`limits.maxPools`, the most pools holding connections at once, and `limits.maxInFlightPerHost`,
the most calls in flight to one server and port. An environment's own `limits.maxInFlight`
replaces `limits.maxInFlightPerHost` for that environment's calls, higher or lower, so a
constrained server (one reached through a tunnel, say) keeps a lower cap than the rest; a call
past it waits like any queued call while other environments still run. A read whose connect fails with a transient
error retries once on a new connection after `retry.baseDelayMs` (with up to 20% added), inside
its budget; a write never retries. After `breaker.failureThreshold` connect failures in a row an
environment's breaker fails its calls at once with `unreachable` for `breaker.breakMs`, then lets
one call try, doubling the break up to `breaker.maxBreakMs` while that call fails. A sign-in one
database refuses (4060 cannot open database, 40613 database unavailable) reports
`database-unavailable` and leaves the breaker alone,
so a dropped database does not hold off reads of the others. `breaker.enabled: false` turns an
environment's breaker off, so every call tries its connect however many failed before. Every session
carries the application name `sql-server-plugin (agent session)`, or `connection.appName`, so a
server's session list shows which sessions an agent opened. `sql-login` resolves the user and
password through their [secret references](config.md#secret-references) when a connection opens.
`entra-default` passes a `DefaultAzureCredential` (with `clientId` as its managed identity client
id and `tenantId` as its tenant, when given) to `tedious`'s `token-credential` authentication: one
credential per identity for the process, shared by every environment with that identity and built
again after a failed build. Pools are keyed by environment and principal, so two roles signing in
as one login share a pool. When the server refuses a sign-in (error 18456), a principal with a
`command` reference drops its remembered values and fetches them again, at most once per
environment and role in each login-failure window; a read then retries its connect once with them, inside its budget
and its one retry. A write never retries, but the next call uses the values fetched again.

stderr gets one line per event: a connection discarded and why, a retry, a breaker opening, a
cancel, a timeout and an unexpected error. A line about a statement names it by a 16-hex-digit
hash, never by its text; no line holds row values, a credential or a message from the driver or
the server. A fault no handler expects is logged once by class and stack frames, and the process
exits non-zero.

The executor loads `tedious` and `@azure/identity`, the dependencies in `package.json`, on the
first call, so the server starts without them and a call made before they are installed fails
with a tool error saying so. The workspace lockfile pins their dependency tree.

## The reject list

`checkStatement(sql)` accepts one `SELECT`, optionally led by `WITH`, and refuses every other
statement kind. Inside the query it refuses `INTO`, a user `OPTION (...)`, `OPENROWSET`,
`OPENQUERY`, `OPENDATASOURCE` and the lock hints `HOLDLOCK`, `SERIALIZABLE`, `REPEATABLEREAD`,
`UPDLOCK`, `XLOCK`, `PAGLOCK`, `TABLOCK` and `TABLOCKX`. It also refuses the character-conversion
calls `CHAR(...)`, `NCHAR(...)` and `ASCII(...)` (a `CHAR(10)` type after `AS` or as the first
argument of `CONVERT` or `TRY_CONVERT` stays accepted), the `HOST_NAME()` and `USER_NAME()` calls
(`SUSER_NAME()` and `SUSER_SNAME()` stay accepted), and every `@@` global other than
`@@SERVERNAME`, `@@VERSION` and `@@SPID`. It refuses a word that starts a second statement after a
complete `SELECT`, a reserved keyword no `SELECT` uses, `NEXT VALUE FOR`, a four-part (linked
server) name, the table-valued functions that read files or shares (`fn_get_audit_file`,
`fn_trace_gettable`, `fn_xe_file_target_read_file`, `dm_os_enumerate_filesystem` and the like), a
string holding a UNC path, a number joined to a word (`1.e0EXEC`), a parenthesized query after a
complete term, a brace (an ODBC escape), a lone colon (a label), a bare `$` or `\`, a control
character or a lone carriage return outside a string, any non-ASCII character outside a string
literal or a comment, and a delimited name holding anything but printable ASCII. Names that
compile text or reach a file, a share or another host (`sp_executesql`, `sp_describe_...`,
`sp_OA...`, `fn_xe_...`, `fn_trace_...`, `dm_exec_describe_first_result_set...` and the like) and
any `xp_` name are refused by prefix. A bracketed or quoted name of a refused
function, lock hint or `OPEN...` function is refused like the bare word. It reads tokens, so a keyword inside a
comment, a string literal or a bracketed or quoted identifier does not count. A column named like
a refused word must be bracketed, as in `[TABLOCK]`.

What the list lets through, because it is a heuristic:

- **Linked servers.** A four-part name such as `SELECT * FROM linkedsrv.db.dbo.t` reaches outside
  the registered server just as `OPENQUERY` does, and the list does not refuse it: on tokens it
  cannot be told apart from a `db.schema.table.column` reference. The remote read runs under the
  linked server's login mapping, which can be more privileged than your read-only principal, so
  that principal bounds it only when no linked server maps it to a remote login.
- **Unreserved statement starters.** The list stops a second statement only at a reserved keyword.
  A statement led by an unreserved word, such as `RECEIVE` (a Service Broker dequeue, a destructive
  read) or `ENABLE TRIGGER`, passes when it follows a complete `SELECT` with no semicolon, as in
  `SELECT 1 AS a RECEIVE TOP(1) * FROM q`. The read-only principal, which holds no `RECEIVE` or
  `ALTER` permission, is what refuses it.

## Limits of the guarantees

- **Other databases on the server.** The allow-list refuses a `database` argument outside it, but
  a three-part name such as `other.dbo.t` is stopped only by what `other` lets the principal do.
  Check the principal's access in every database on the server, system databases included.
- **Lock hold before the row cap fires.** The server process reads the rows itself and cancels the
  request at the row past `rowCap`; the client receives one finished result and cannot pause the
  stream. The request timeout ends a read that runs longer.
- **Load per registration.** Each registration runs one process per client session. Each
  environment and principal it uses holds up to its `connection.poolMax` connections (default
  `POOL_MAX`), so a session's connection count is at most the sum over the environments it
  reaches, and an environment it never calls opens none. Idle connections close after
  `connection.idleTimeoutMs` and old ones after `connection.maxLifetimeMs`. The optional
  top-level `limits.maxPools` and `limits.maxInFlightPerHost` cap the total across environments,
  and an environment's `limits.maxInFlight` caps its own calls in place of the per-host cap.
  The measurement's topology tables record, per process count and per environment count in one
  process, which sessions waited on which.
- **Locking reads on SQL Server.** `READ_COMMITTED_SNAPSHOT` is off by default on SQL Server, so a
  `READ COMMITTED` read takes shared locks, releasing each row lock before it reads the next row.
  The guarantee is bounded blocking, not none: the lock timeout ends the read's own lock waits,
  and the request timeout, plus the time the server takes to act on the cancel, ends the read and
  any wait it causes another session. It rests on the executor running each read in autocommit
  with `XACT_ABORT ON` and implicit transactions off, since a cancel does not end an explicit
  transaction; the measurement's forced timeouts and its `XACT_ABORT` rows show a cancelled read
  leaving no transaction open. A read can still escalate to a table lock: escalation starts at 5,000 locks taken
  by one statement on one table reference, and a read-committed bookmark lookup that uses
  `PREFETCH` can run part of a query at repeatable read
  ([locking guide](https://learn.microsoft.com/en-us/sql/relational-databases/sql-server-transaction-locking-and-row-versioning-guide),
  [lock escalation](https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/performance/resolve-blocking-problems-caused-lock-escalation)).
  Azure SQL Database turns `READ_COMMITTED_SNAPSHOT` on by default and reads row versions instead,
  so reads take no row or page locks. A team that wants that on SQL Server turns the option on for
  the database itself: the row versions live in `tempdb` (or the database, under accelerated
  database recovery), each row can grow by up to 14 bytes, and the `ALTER DATABASE` needs no other
  open connection in the database.
- **Entra tokens.** Whether a connection that stays busy past its token's expiry keeps working is
  not verified.
- **Not covered.** Windows integrated and Kerberos authentication. Azure SQL Managed Instance and
  other SQL Server hosts reachable over TCP are expected to work with the same two auth types, but
  are not tested.
