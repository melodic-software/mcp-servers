# Writes and scripts

## Writes

The write tier is off by default. A registration opts in with `--write`, and its environment must
hold a `write` block naming a write principal: a second login or Entra identity, separate from
the read principal in `auth` (see [Config](config.md)). The read tools keep connecting as the read
principal. Without `--write`, `write` refuses every call before it connects. The setup skill's
registration command adds `--write` when an environment's `write` or `scripts` mode is not off,
and forwards the write principal's variables along with the read principal's. An `entra-default`
write identity needs no `--env` entry: its `clientId` comes from the config.

- **Approval on every call.** `write` carries `_meta["anthropic/requiresUserInteraction"]: true`, so
  Claude Code shows its permission prompt on every call in every permission mode, and no allow rule skips
  it. In `dontAsk` mode Claude Code denies the call, and a `--permission-prompt-tool` cannot approve it.
  `script_dry_run`, `script_commit` and `apply_config` carry the same flag; the six tools that reach no
  write stay unflagged. The one exception is a valid `--no-approval` (see [The server](../README.md#the-server)):
  every allowed environment that takes writes declares `local: true`, so the flag is dropped from `write`,
  `script_dry_run` and `script_commit` (never from `apply_config`), and a write to an environment whose
  config in force no longer declares `local: true` is refused (`write-not-opted-in`). Removing `local:
  true` from an environment narrows, so it applies on the next call: from then on the environment takes no
  write without approval, its reads go through the reject list, and its login is sent with TLS, since the
  file can hold none of those without `local`. Setting `local: true` widens and waits for the next start.
  A write without approval is also refused (outcome `refused`) while the server has any linked server,
  since a four-part name, a synonym or a remote query could carry it off the local server; the check reads
  `sys.servers` as the write login, which sees every linked server unless its public login mapping was
  removed. The flag only asks the client to prompt: a client may ignore it, leaving only `--write` and the
  write principal's grants, and an SDK or IDE handler that approves every request also approves writes,
  scripts and config changes. Take remote writes only where a person answers the prompt.
- **The server bounds the rows.** The server adds `TOP (expectedRows + 1)` right after the
  statement's `INSERT`, `UPDATE`, `DELETE` or `MERGE`, so a statement whose predicate matches more
  rows touches at most one more than `expectedRows` before it rolls back. A `TOP` the statement
  carries itself is refused, since it could change that bound; a `TOP` inside a subquery or the
  source `SELECT` of an `INSERT` stays. This applies to every `write` block, with or without
  `write.mode`. A `MERGE` counts the rows of all its actions together. Rows a trigger or a cascading
  foreign key changes are neither bounded nor counted.
- **COMMIT on its own round trip.** The write batch runs the statement in a transaction, reads
  `ROWCOUNT_BIG()`, rolls back when it differs from `expectedRows`, and returns the count; `COMMIT`
  follows as a separate round trip that sends nothing when the batch rolled back. Both follow the
  same per-call guards as a read and precede the same `@@TRANCOUNT` check. No transaction stays
  open while the prompt waits. The batch first refuses (outcome `refused`) while the database holds
  any enabled `INSTEAD OF` trigger for the statement's action (any action for `MERGE`): such a
  trigger runs in place of the statement, so neither the bound nor the count would describe what
  changed.
- **Outcomes.** A `write` that commits returns `outcome: committed` and `rowCount`. Every other
  outcome is the error's code: `refused-identity`, `busy` or `failed-before-send` when the write
  batch was never sent; `refused` when one of the batch's checks stopped it before the statement
  ran; `rolled-back-count-mismatch` naming both counts; and `unknown` for anything else after the
  batch was sent (a server error in the batch, since a trigger can commit before the error ends it,
  a killed session, a timeout, a lost connection, a verdict cut by `rowCap`, any failure in the
  `COMMIT` round trip). After `unknown`, read the table before trying again. A write is never sent twice.
- **The write reject list.** It accepts one `INSERT`, `UPDATE`, `DELETE` or `MERGE`, optionally
  led by `WITH`, and refuses every other statement kind, a second statement (a `SELECT` after
  `INSERT ... VALUES` included), transaction control, `SELECT ... INTO`, `OUTPUT`, `OPENROWSET`,
  `OPENQUERY` and `OPENDATASOURCE`. It lexes the statement once more in strict mode before adding
  the bound, which refuses text the first pass accepted only loosely. Like the read list it is a
  heuristic; the write principal's grants bound what a write can change. `expectedRows` is at most
  2147483647.
- **Audit.** With a top-level `audit.dir`, each write appends a pending line, synced to disk before
  the write is sent, and an outcome line after, to an owner-only JSON-lines file in the `sql-server`
  folder the server makes in that directory (one file per process and day). The folder is made
  owner-only before any file is opened in it: mode 0700, refused on POSIX when another user owns it
  or it is open to others, and on Windows open to the user and SYSTEM only, as the last-known-good
  cache is; each file is mode 0600 and, on Windows, owner-only too. The configured directory itself
  is never changed. A line holds the
  environment, database, tool, statement kind, expected and actual rows, the expect identity, the
  outcome and the SHA-256 digest of the statement's shape with every literal replaced by a
  placeholder. The digest identifies the statement's shape, not its values, and it is not
  anonymization: names and structure stay. The statement text is kept only where the environment
  sets `audit.keepText: true`, and it can hold row values. A write to an environment without
  `local: true` is refused (`audit-unavailable`) while no audit directory is set, while the
  directory is missing or inside the project, or when the pending line cannot be written and
  synced; nothing is sent then. When only the outcome line fails, the result carries the true
  outcome and `auditFailed: true`, and the pending line stays. At start, the server writes one
  stderr line (`event=audit-unresolved`, the environment, id and time) for each pending line no
  outcome closes, from any process writing to the directory. For every `UPDATE`, `DELETE` and
  `MERGE` when an audit directory is configured (`INSERT` modifies no pre-existing rows), the server
  captures the affected target rows before the write via a server-added `OUTPUT ... INTO` into a
  typed batch-scoped table variable (describing the target columns beforehand so enabled `AFTER`
  triggers, `IDENTITY`, computed and `rowversion` columns all succeed; caller-written `OUTPUT` stays
  refused). Before sending `COMMIT`, the server redacts the captured rows (non-null cells in
  password-named columns become `[redacted]`, and every other string cell runs through the full
  registered-value and password-pattern redactor) and writes and syncs one owner-only JSON file
  under `<audit.dir>/sql-server/before-images/before-<UTC date>-<pendingId>.json`, linked from the
  write's `outcome` audit line via `beforeImage` and `beforeImageRows`. Because before-images hold
  full pre-write row values (which may include sensitive business data or PII outside password
  columns and credential patterns), files are kept owner-only and bounded by retention. Persistence is
  commit-coupled: if the before-image cannot be written and synced, the server rolls the transaction
  back instead of committing and fails with `audit-unavailable` (or `unknown` if the rollback itself
  fails); a write that rolls back on row-count mismatch writes no before-image. Before-image files
  older than `audit.beforeImageRetentionDays` (default `BEFORE_IMAGE_RETENTION_DAYS`, 30 days) are
  pruned at server start and at most once per UTC day after a write commits; audit JSONL files
  themselves are not pruned.
- **Stats.** With a top-level `stats.dir`, each tool call appends one line, best effort and never
  waited on, to an owner-only JSON-lines file in a `sql-server` folder there, made as the audit
  folder is: the tool, environment, client name, outcome,
  duration, row count and truncation, never SQL text. A failed line is dropped with one stderr line.
- **Larger writes.** `write.maxRows` refuses a `write` expecting more rows before it connects.
  Above `write.confirmAbove`, a `write` needs the `previewToken` that `preview_write` returns when
  given the same `sql` and `expectedRows`: the token is held in memory, good once, for that
  environment, database, statement and count, until `write.previewTokenLifetimeMs`.
  `preview_write` is a read-class tool by design: it runs as the read principal and carries no
  approval flag, so its token approves nothing. The token only binds what a later `write` must
  match, and that `write` carries the approval. A write refused before it is sent, for a missing
  audit directory or an audit line that cannot be written, leaves the token unspent.
- **Accepted clients.** `acceptedClients` refuses a `write` from a client whose self-reported
  name (`clientInfo.name`, sent per request on 2026-07-28 and at `initialize` on 2025-11-25) it
  does not list, or that reports none. Any client can report any name, so this is a heuristic,
  never a control.
- **Preview first.** The row-count check counts only the target table's rows, not the rows a
  trigger or a cascading foreign key changes. Call `preview_write` on the target table before
  `write`. It runs as the read principal and lists only what that principal can see, so a trigger
  or foreign key on a table it cannot see is missing from the preview.

## Scripts

`script_dry_run { scriptText, environment?, database? }` runs a T-SQL deployment script and rolls
it back; `script_commit { scriptText, token, environment?, database? }` runs it again and commits only
when it did the same thing. Both are write-class tools: they need `--write`, a write block whose mode
is not `off`, `scripts.mode: "approve"` and `expect` on the environment, and they run as the write
login. Both carry the approval flag and `destructiveHint`; a valid `--no-approval` drops the flag on
both, as on `write`, and a script that runs without approval is refused while the server has a
linked server.

**A dry run is not free.** It runs every statement for real inside a transaction it always rolls
back: it takes and holds locks while it runs, fires triggers, and consumes identity and sequence
values, which stay consumed. It cannot undo anything outside the transaction.

**How a run goes.** The server splits the script on `GO` lines and checks every batch before it
connects (the static rules below). It then reads the definitions of every trigger in the database
and every server-level trigger (with its subscribed events from `sys.server_trigger_events`),
disabled ones included, of every procedure the script calls by
name, and of every procedure those call, at any depth. It refuses the script if any holds its own
`COMMIT`, `ROLLBACK`, `BEGIN TRAN` or `SAVE TRAN`, dynamic SQL (`EXEC (...)` or `EXEC @name`), or a
call to a procedure named with a database part, and when a name it reaches is a synonym, a CLR or
extended procedure, or no module in the database at all (a missing, system or temporary name)
unless the script creates that procedure. For a server-level trigger whose definition cannot be read
(such as an encrypted platform trigger on AWS RDS SQL Server), the check fails closed unless every
subscribed event is an atomic event (no `event_group_type` and no broad group such as `DDL_EVENTS`,
`DDL_DATABASE_LEVEL_EVENTS` or `LOGON`) in the closed set of modeled server, security, audit and
extended-event DDL events and no submitted batch or reachable module body can fire any of them. A call the script itself makes to a procedure named with
a database part is refused before connecting, since the check reads the target database only. It opens two
transaction levels plus one for each `COMMIT` word in the script, so no `COMMIT` the script runs,
whichever `BEGIN TRAN` an `IF`, an error or a `RETURN` skipped, can commit the runner's outermost
transaction, and sends each batch as its own request. Before the
first batch and after each one, a probe request sets `XACT_ABORT ON`, `IMPLICIT_TRANSACTIONS OFF`
and the script lock timeout again, and reads `@@TRANCOUNT` and this session's log record count per
database from `sys.dm_tran_session_transactions` and `sys.dm_tran_database_transactions`. A batch
that leaves `@@TRANCOUNT` below the runner's levels ends the run. The connection is discarded when
the call ends, so no transaction stays open while a person decides whether to commit.

**What the module check does not read.** It never reads a user-defined function the script calls.
A function can call an extended procedure, whose effect no rollback undoes, and after the script's
own `ROLLBACK` a statement allowed there (`ROLLBACK; PRINT dbo.f()`) runs such a function outside
any transaction. That needs a function that already calls an extended procedure and `EXECUTE` on
that procedure, which already lets the login do the same through any `write` or `script_commit`.
It also never reads objects that already exist in the target database and reach another one: a view
or synonym over another database's table, or a trigger or procedure that writes one. A write through
them can fire triggers in that other database, which the check does not read either. The static
rule covers the script's own text only.

**Outcomes.** A refusal before the first batch is sent changes nothing (`script-refused`,
`scripts-not-opted-in`, a token code, or `refused` for the module check and the linked-server
guard). Once any batch is sent, every failure is `unknown`, a dry run's included: read the database
before running the script again. A dry run that finishes returns `rolled-back` and a token; a commit
returns `committed`, or `rolled-back-signature-mismatch` with both signatures. On Azure SQL
Database, the first dry run of a schema change has logged more records than the commit after it, so
the commit rolled back with `rolled-back-signature-mismatch`; run a fresh `script_dry_run` right
before `script_commit`.

**The token.** It binds SHA-256 of the exact script, the environment, the database, the server
`expect` names, the write login and the environment's config in force. It is good once, consumed
when presented whatever the result, held in memory only (a restart voids it), and expires after a
fixed lifetime. A reload that changes only another environment leaves it good.

**The signature.** Per batch: the log records each database gained (tempdb left out), whether the
batch finished without an error, and the column names and row count of each result set. A commit
matches only when every record count and shape equals the dry run's; log bytes are reported as
advisory and never decide. A dry run returns these counts and shapes, never rows. The signature
cannot see a change of values that writes the same number of log records, nor anything outside the
transaction log. The container suite checks a dry run and its commit match for a trigger, a cascade,
a minimally logged `SELECT ... INTO` and a result set beside a write. One exclusion: an update that
writes a large `nvarchar(max)` value can log a different number of records each time, so its
commit rolls back with `rolled-back-signature-mismatch`; run such a change with `write` instead.

**Permission.** Reading the transaction views needs `VIEW SERVER PERFORMANCE STATE` (SQL Server 2022
and later) or `VIEW SERVER STATE` (SQL Server 2019) for the write login. Without it the probe fails
before the first batch, so the run ends `failed-before-send`. Either is a server-level grant: it also
lets the write login read every session's requests and SQL text on the server
(`sys.dm_exec_requests`, `sys.dm_exec_sql_text`), and a script can carry what it reads out in an
error message or in the row counts and log records a dry run returns. Grant it only where the write
login may see the other applications' queries on that server. The module check needs `VIEW
DEFINITION` on the database and, except on Azure SQL Database, which has no server-level triggers,
`VIEW ANY DEFINITION` on the server, which lets the write login read the definitions of modules in
every database: without them, when a database trigger or called procedure is encrypted so its
definition cannot be read, or when an unreadable server-level trigger has unmodeled events or could
fire on the script or a reachable module, the script is refused before it runs.

**Static rules.** Refused before anything is sent: a byte order mark or text with no UTF-8 form, a
Unicode bidirectional control character anywhere (it can make the text an approver reads differ
from the text that runs), a script over `scripts.maxBytes`, `GO` with a count, sqlcmd commands and `$(variables)`, text the
strict lexer cannot read, four-part names, `OPENROWSET`, `OPENQUERY` and `OPENDATASOURCE`, the
external REST procedure, `EXECUTE` of a system or extended procedure or of a name in a variable, a
synonym for one, a call to a procedure named with a database part (`db.dbo.p` or `db..p`, the
target database's own name included), a write or DDL on an object named with a database part (the
object `INSERT`, `UPDATE`, `DELETE`, `MERGE`, any `INTO`, `TRUNCATE TABLE`, `BULK INSERT`, `CREATE`,
`ALTER` or `DROP` of a `TABLE`, `EXTERNAL TABLE`, `SEQUENCE` or `QUEUE`, `UPDATE STATISTICS`,
`RECEIVE ... FROM` or `DBCC CHECKIDENT` names, or an `INDEX`, `STATISTICS` or `TRIGGER` statement
names after `ON`, in each item of a `DROP INDEX` list and in `FULLTEXT INDEX` too), a sequence value
drawn from one (`NEXT VALUE FOR`, which no rollback returns), a write through a stand-in for one (a
common table expression over one or over another such expression, and for `UPDATE` or `DELETE` the
alias of one, of such an expression or of a derived table over either, or the exposed name of one
written with no alias, in the target's own query scope; a subquery, derived table or common table
expression body is its own scope, and a statement ends at a semicolon, a top-level `INSERT`,
`UPDATE`, `DELETE` or `MERGE` that starts one, or a top-level `SELECT`, `DECLARE`, `PRINT`, `IF`,
`EXEC`, `RETURN` or `RAISERROR` after an `UPDATE` or `DELETE`), a synonym, view or inline
table-valued function over one (a view inside `CREATE SCHEMA` included; any table source of three
or more parts counts, the target database's own name and a method called on a column in a `FROM`
or `APPLY` entry included),
statements that cannot run in a transaction (`BACKUP`, `RESTORE`, `RECONFIGURE`,
database DDL), `USE`, dynamic SQL, `WHILE` and `GOTO`, `BEGIN DISTRIBUTED TRANSACTION`, a `COMMIT`
beyond the script's `BEGIN TRAN` count, transaction control in a module body, `SET
IMPLICIT_TRANSACTIONS ON` and `SET ANSI_DEFAULTS ON`, `EXECUTE AS LOGIN` or `USER` and `SETUSER`
outside a module body, `SHUTDOWN`, `KILL`, `BULK INSERT`, external data sources, tables and file
formats, and DBCC commands outside a read-and-check list, with the `CLEAR` or `REPAIR_` options, or
`CHECKIDENT` of a variable.

In a batch, after its first `COMMIT` or `ROLLBACK` outside a module body, a statement may only be
`RAISERROR`, `THROW`, `PRINT`, `COMMIT` or `ROLLBACK` until the batch ends. Around those the server
reads `BEGIN` and `END` (bare, or with `TRY` or `CATCH`), `ELSE`, and `IF` with a condition that
holds no statement, so `BEGIN TRY ... COMMIT END TRY BEGIN CATCH IF @@TRANCOUNT > 0 ROLLBACK; THROW
END CATCH` passes. `END CONVERSATION`, `BEGIN DIALOG`, `BEGIN TRAN` and any other statement there are
refused, and no expression there may draw `NEXT VALUE FOR`. A later batch takes any statement the
other rules allow: no `COMMIT` can end the runner's outermost level, so a later batch runs inside
the runner's transaction, and a batch that leaves `@@TRANCOUNT` below the runner's levels, as a
`ROLLBACK` does, ends the run before the next batch is sent.

**Config.** Per environment: `scripts { mode, maxBytes, limits { batchTimeoutMs, totalMs,
lockTimeoutMs } }` and `audit.scripts.keepText`, which keeps each script's whole text in its audit
line, credential literals such as a `CREATE LOGIN ... PASSWORD` included. A remote script environment needs `audit.dir`:
each run writes a pending line before the first batch and an outcome after, and a commit's line
names its dry run's. `describe_environments` reports each environment's script mode, and, when it
is on, the size cap and limits in force.
