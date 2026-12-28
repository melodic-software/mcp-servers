# @melodic-software/sql-server-mcp

Vendor-agnostic MCP server for SQL Server and Azure SQL Database: read-only by default under a
read-only database principal, with an opt-in write tier guarded by per-call human approval
([ADR 0002](../../docs/adr/0002-sql-server-read-tier-and-cross-harness-write-safety.md), [ADR 0003](../../docs/adr/0003-fail-closed-remote-writes-without-verified-harness-approval.md)).

This package ships the versioned config schema, its loader, the single-statement reject list, the
stdio MCP server with its ten fixed tools, the `tedious` executor, four SEP-2640 usage skills
(`choose-environment`, `query-safely`, `write-rows`, and `run-scripts`) served via
`@melodic-software/mcp-skills` as `skill://` resources, and multi-harness registration backed by
`@melodic-software/harness-registrar`.

## Which page to read

| To do this | Read |
| --- | --- |
| Install, register and call the server | this page |
| Write or change the config file, name a password, or learn when an edit takes effect | [reference/config.md](reference/config.md) |
| Turn on writes or scripts, or read their outcomes and audit files | [reference/writes-and-scripts.md](reference/writes-and-scripts.md) |
| Judge what keeps a registration read-only, and tune timeouts, pools and retries | [reference/read-only.md](reference/read-only.md) |
| Set up Azure SQL Database | [reference/azure-sql-database.md](reference/azure-sql-database.md) |
| See why each default limit was chosen | [reference/read-safety-measurement.md](reference/read-safety-measurement.md) |

## Install

Requires Node.js 24.0.0 or later. From this workspace:

```bash
npm install
npm run build
```

Run directly via the package bin or entrypoint:

```bash
node servers/sql-server/src/main.mjs --config <path> --environment <name>
```

## Setup and multi-harness registration

1. Create a read-only database principal on the server (for Azure SQL Database, see
   [reference/azure-sql-database.md](reference/azure-sql-database.md), which also covers a free
   database for a trial).
2. Write a config file outside your project directory (see [Config](reference/config.md)).
3. Validate the config offline or with `--connect`:

   ```bash
   node servers/sql-server/skills/setup/scripts/check-setup.mjs --help
   node servers/sql-server/skills/setup/scripts/check-setup.mjs check --config <path> [--environment <name>] [--state-dir <dir>] [--connect] [--effective] [--strict]
   ```

4. Register the server for your MCP harness (`claude-code`, `codex`, `antigravity`, or `json`)
   via `register.mjs` (which delegates to `@melodic-software/harness-registrar`):

   ```bash
   # Claude Code (native `claude mcp add` at user scope)
   node servers/sql-server/skills/setup/scripts/register.mjs register \
     --harness claude-code --config <path> --environment <name> --dry-run

   # Codex (native `codex mcp add`)
   node servers/sql-server/skills/setup/scripts/register.mjs register \
     --harness codex --config <path> --environment <name> --dry-run

   # Antigravity (toggleable local plugin, default --mode plugin; or --mode global)
   node servers/sql-server/skills/setup/scripts/register.mjs register \
     --harness antigravity --mode plugin --config <path> --environment <name> --dry-run

   # Generic mcpServers JSON for any other MCP client
   node servers/sql-server/skills/setup/scripts/register.mjs register \
     --harness json --config <path> --environment <name> --dry-run
   ```

### Secret manager wrappers

Wrap the server command with any secret manager or credential launcher via `--wrapper <cmd...>`:

```bash
node servers/sql-server/skills/setup/scripts/register.mjs register \
  --harness codex --config <path> --environment <name> \
  --wrapper "my-secret-launcher --profile db-ro --" --no-env-forward --dry-run
```

### Cross-harness write safety (ADR 0003)

- With the default launch, read-only registrations and writes limited to environments declaring
  `local: true` set `requiresInteractiveApproval: false` and work on all four harnesses.
- Remote `--write` always sets `requiresInteractiveApproval: true`. Without an explicit
  `--unsafe-allow-unverified-write` override, `codex`, `antigravity`, and `json` refuse registration
  (`UNVERIFIED_WRITE_HARNESS`). Claude Code requires `emitsUserInteractionMeta: true`
  (`UNVERIFIED_WRITE_SERVER` otherwise).
- With a custom `command` or `entryPath`, `createSqlServerDescriptor` leaves
  `requiresInteractiveApproval` undeclared for reads and local-only writes. It also leaves
  `emitsUserInteractionMeta` undeclared unless `approvalOptOut: true` sets it to `false`.
  You can explicitly attest either undeclared option after verifying the custom launch.
- Project scope (`--scope project`) is refused because `.mcp.json` lives inside the repository
  where agents can edit it.

`check` prints one PASS, FAIL, WARN, or INFO row for the registration and the Node.js runtime, the
config, any widening a running server holds, each environment, each credential (by variable or
helper command, never its value), and each unresolved pending audit record. It exits 1 when a row
fails, as it does for a config with a literal password, and changes nothing; `--strict` also fails
on a WARN. `--connect` signs in to each environment as each principal with read statements only,
and fails a read principal that can change data or any principal that can open a database outside
the allow-list.

`--effective` adds, after the rows, one line per environment, `EFFECTIVE  <env>: <json>`, holding
its settings after `defaults` are merged: server and port, databases and default database, `local`,
read mode and validation, `expect`, write mode and ceilings, script mode and limits, accepted
clients, audit text flags, every limit, and the connection settings. A secret reference is never
printed and `caFile` shows only as set or not.

A change to the config of a registered server goes through the `apply_config` tool: `diff` shows
it, `apply`, `add-environment`, `edit-environment`, and `remove-environment` print the tool's
arguments, and nothing is written until the approved call. `apply_config` applies only narrowing
changes; a widening change (a new environment, server, port, TLS setting, or secret reference) is
a hand edit of the config file and a restart, and setup prints that instead. With no registration
naming the config, those actions write it directly once rerun with `--yes`, keeping the replaced
text as `<config>.previous` for `rollback`.

## The server

One process serves one registration over stdio:

```bash
node servers/sql-server/src/main.mjs --config <path> --environment <name> [--environment <name> ...] [--write] [--no-approval] [--state-dir <absolute path>] [--project-dir <absolute path>]
```

The `--environment` values are the registration's allow-list: each names an environment of the
config, one server and its database allow-list. `--state-dir` names the directory that holds the
[last-known-good cache](reference/config.md#the-last-known-good-cache) and the [reload state](reference/config.md#config-reload); when
omitted, the server uses `$XDG_STATE_HOME/sql-server-mcp` (`~/.local/state/sql-server-mcp` on
POSIX) or `%LOCALAPPDATA%\sql-server-mcp` on Windows. `--project-dir` sets the project root for
the outside-the-project config check and `allowedProjectRoots` (defaulting to `process.cwd()`).
`--no-approval` removes the approval flag from `write`, `script_dry_run`, and `script_commit` only
when the registration passes `--write` and every allowed environment that takes writes declares
`local: true` in the config in force at start; otherwise the flag stays, and one stderr line names
each reason. It never removes the flag from `apply_config`. Every registration exposes the same
ten tools, whatever its allow-list and whether or not it passes `--write`, `--no-approval`, or
`--state-dir`, and `tools/list` returns the same list every time, a config reload included; only a
valid `--no-approval` changes the `_meta` of `write`, `script_dry_run`, and `script_commit`. The
`tools` capability declares `listChanged` false.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `describe_environments` | none | Each allowed environment's database names and patterns, default database, read mode, `local`, whether reads go through the reject list, write and script modes, and the limits in force, with the write limits under `write.limits` when the environment takes writes; and the `fingerprint` of the config in force |
| `query` | `sql` (one `SELECT`, optionally led by `WITH`), `environment`, `database` | The rows |
| `list_databases` | `environment` | `databases`: the names on the environment's server its allow-list admits, sorted; `complete`, false with a `reason` when the server may hold more: the row cap stopped the list; off Azure SQL Database, the login holds none of `ALTER ANY DATABASE`, `VIEW ANY DATABASE` or `CREATE DATABASE` in `master`; on Azure SQL Database, where it reads `master`, the login cannot sign in to `master`. A list read from `master` on Azure SQL Database counts as complete: there `sys.databases` holds every database on the server ([Remarks](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-databases-transact-sql#remarks)), and the `public` role's default `VIEW ANY DATABASE` shows them to every login ([Permissions](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-databases-transact-sql#permissions)). The server does not check that permission there, so a login without it, or an offline database a low-privileged login cannot see, still reads as complete. It runs in the default database, so an environment without one refuses it |
| `list_objects` | `environment`, `database`, `schema`, `schemas` (1 to 50 names, plus `schema` when given; duplicates dropped) | Schemas, tables and views, in the named schemas when either is given |
| `describe_object` | `name`, `schema`, `environment`, `database` | Columns, keys and indexes |
| `preview_write` | `name`, `schema`, `environment`, `database`, and `sql` with `expectedRows` | The triggers on a table, the foreign keys that cascade from it, and the triggers on each table a cascade reaches; given `sql` and `expectedRows`, a `previewToken` when `write.confirmAbove` asks for one |
| `write` | `sql` (one `INSERT`, `UPDATE`, `DELETE` or `MERGE`, optionally led by `WITH`), `expectedRows`, `environment`, `database`, `previewToken` | `outcome` `committed` and the row count; refused without `--write` |
| `script_dry_run` | `scriptText`, `environment`, `database` | `outcome` `rolled-back`, a `token`, and per batch the log records and result-set shapes, never rows (see [Scripts](reference/writes-and-scripts.md#scripts)) |
| `script_commit` | `scriptText`, `token`, `environment`, `database` | `outcome` `committed` when the run matches the dry run the `token` came from (see [Scripts](reference/writes-and-scripts.md#scripts)) |
| `apply_config` | `configText`, `expectedFingerprint` | Writes `configText` over the config file when the file's fingerprint is still `expectedFingerprint`; refuses a change that widens the config in force (`config-widening`); returns by pointer the narrowing keys that apply on the next call, any environment the change closes until the next server start, and the new fingerprint |

`environment` is optional on a registration that serves one environment. On one that serves more,
every tool refuses a call that leaves it out, naming the allowed set, so what a person approves
names where it runs. `database` is optional for reads, which run in the environment's default
database; `write` must name it when the environment allows more than one database (a pattern
counts as more than one). An environment or database outside the allow-list is refused before
any connection opens, and a call cannot name a server. The one connection to a database the
allow-list need not name is `list_databases` on Azure SQL Database, which reads `sys.databases` in
`master` with fixed SQL that takes no caller input. Under `impersonated-reader` that read runs as
`read.reader` too, so the call fails when that user does not exist in `master`. A refusal or a failed call comes back as a
tool error (`isError: true`) whose text is the reason, then one JSON line holding a stable `code`
from the table below, the `environment` when one was resolved, the `phase` for `busy`,
`database-unavailable`, `timeout` and `unreachable`, and a `next` step. `structuredContent` holds the same fields and the reason as
`message`. A `write` that does not commit carries its outcome as the code (see [Writes](reference/writes-and-scripts.md#writes)),
and `auditFailed: true` when the audit sink could not record that outcome.

### Outcome and refusal codes

| Code | Next step |
| --- | --- |
| `audit-unavailable` | set audit.dir to an existing directory outside the project that this user can write, or fix the cause the message names; nothing was sent |
| `auth-failed` | check that the login the config names exists, is enabled and that its secret reference yields its current password; for entra-default, sign in again with the credential source it uses |
| `busy` | every connection the environment allows was in use for the whole time budget; retry, or raise connection.poolMax or limits.wallClockMs |
| `client-not-accepted` | the environment's acceptedClients does not list this client's name; use a listed client, or change acceptedClients |
| `committed` | nothing to do: the write committed |
| `config-fingerprint-mismatch` | the config file changed since its fingerprint was read; take the current fingerprint from a result's configHeld or configInvalid note when it carries one, else from describe_environments, rebuild the change on the current file, and apply it again |
| `config-invalid` | fix the config file the message names; the fix's narrowing keys apply on the next call and its widening keys wait for the next server start, and a first valid config after an invalid start waits whole |
| `config-widening` | apply_config writes only changes that narrow the config in force; a person makes a widening change in the config file by hand and restarts the server (an /mcp reconnect), and when the widening named is a hand edit already in the file and waiting for that restart, restarting first lets the narrowing change apply |
| `database-not-allowed` | use a database the environment allows; describe_environments lists its names and patterns |
| `database-required` | name the database in the database argument; describe_environments lists what the environment allows |
| `database-unavailable` | the database does not exist, is unavailable, or cannot be opened by this login; check list_databases, or wait and retry if the database is temporarily unavailable |
| `environment-closed` | a config change closed this environment, so it refuses every call until the next server start; an /mcp reconnect serves it from the config file again, and other environments are unaffected |
| `environment-not-allowed` | use an environment from the allow-list; reaching another takes a registration a person makes |
| `environment-required` | name one of the allowed environments in the environment argument; describe_environments lists them |
| `expected-rows-above-max` | split the write so each call expects no more rows than the environment's write.maxRows |
| `failed-before-send` | nothing reached the database; fix the cause the message names and retry |
| `identity-drift` | the connection runs as a login other than the one it signed in with, so it was discarded and nothing was sent; retry, and if it repeats, report the message and the server log |
| `internal` | the server hit an unexpected error; retry once, then report the message and the server log |
| `invalid-arguments` | match the tool's input schema |
| `lock-timeout` | another session held a lock past limits.lockTimeoutMs; retry later or read less |
| `policy-error` | the policy check failed, so the call was refused; report the message |
| `preview-token-expired` | the preview token is past its lifetime; run preview_write again |
| `preview-token-mismatch` | a preview token is good once, for the environment, database, sql and expectedRows it was issued for; run preview_write again for this write |
| `preview-token-required` | run preview_write with the same environment, database, sql and expectedRows, and pass the previewToken it returns; the environment's write.confirmAbove asks for one above it |
| `project-not-allowed` | start the session from a project directory inside one of the environment's allowedProjectRoots; changing that list is a config change a person makes |
| `refused` | the call was refused before its statement ran and changed nothing; read the message for the rule |
| `refused-identity` | the server is not the one the environment's expect block names; check the config's server and expect |
| `result-too-wide` | select fewer or shorter-named columns, or raise limits.maxResultChars |
| `rolled-back` | the write rolled back and changed nothing; read the message, then retry |
| `rolled-back-count-mismatch` | the write affected a different row count than expected and rolled back; check the WHERE clause |
| `rolled-back-signature-mismatch` | the script changed something its approval did not cover and rolled back; preview it again |
| `script-refused` | rewrite the script so the rule the message names accepts it; nothing was sent |
| `script-token-expired` | the script token is past its lifetime; run script_dry_run again |
| `script-token-mismatch` | a script token is good only for the script, environment, database, server, login and config of its dry run; run script_dry_run again |
| `script-token-reused` | a script token is good once; run script_dry_run again |
| `script-token-unknown` | run script_dry_run for this script and pass the token it returns |
| `scripts-not-opted-in` | run scripts on an environment that sets scripts.mode approve, from a registration started with --write |
| `server-error` | the server answered with an error; read the message, fix the statement or the name it gives, and retry |
| `statement-refused` | rewrite the statement so the reject list accepts it |
| `statement-too-long` | shorten the statement to the environment's limits.maxStatementChars or less; describe_environments gives the cap in force |
| `timeout` | the call ran past its time budget in the phase it names; retry, or raise the limit for that phase |
| `tls` | the TLS handshake failed; check connection.encrypt, connection.caFile, connection.hostNameInCertificate and the server certificate |
| `unknown` | whether the write committed is not known; read the table before trying again |
| `unreachable` | the server could not be reached; check that it is up and the server and port in the config, or wait for the breaker to retry |
| `write-not-opted-in` | run the write from a registration started with --write on an environment whose write block names a write login |

`phase` names where a call stopped: `queue` (waiting for a connection), `secret` (resolving the
credentials), `connect`, `execute`, or `breaker` (the environment's breaker held the call off). A
`command` secret helper that runs past its timeout ends the call with `timeout` in the `secret`
phase; any other helper failure is `auth-failed` there, and its message names the reference's
config pointer and the provider's error code (see [Secret references](reference/config.md#secret-references)).
No call returns `rolled-back` as an error: a dry run's normal result is `rolled-back`, and a write whose batch the server answers with an error
reports `unknown`, since a trigger can commit before the error.

### Cancellation

A client cancels a `tools/call` with `notifications/cancelled` naming the request's `id`; no `_meta`
is needed, and a cancel for an unknown or finished request is ignored. A cancelled call's response
is never written. A queued call leaves the queue; a running read or catalog read has its request
cancelled at once and its connection closed. A `write` whose batch was already sent is not
interrupted: it runs to its own end, and one stderr line records the cancel. When stdin closes, the
calls still in flight get a short grace to answer and are then cancelled, so the process exits
promptly. The server never sends `notifications/cancelled` itself.

A config that is missing, cannot be parsed or breaks a rule when the server starts does not stop
it: the server starts with no environment, keeps the same `tools/list`, and refuses every call
with `config-invalid`, naming the file and the first problem in a `configInvalid` note that also
carries the file's fingerprint when it could be read. A bad launch line (a missing
`--config` or `--environment`, an unknown argument) exits 2.

### Protocol revisions, annotations and skills

The server answers the stateless 2026-07-28 MCP protocol (`server/discover` and per-request
`_meta`) and the `initialize`-based 2025-11-25 protocol, with the same `tools/list` in both. A
successful call returns its result as JSON text only, with no `structuredContent`. Annotations mark
the six tools that reach no write `readOnlyHint` and `write`, `script_dry_run`, `script_commit`
and `apply_config` `destructiveHint`; they are hints a client may ignore, and the approval flag on
those four stays the control. `query`, `list_objects` and
`describe_object` declare `anthropic/maxResultSizeChars` at the default `limits.maxResultChars`
(50000), which exempts them from `MAX_MCP_OUTPUT_TOKENS`, so a `query` result within that default
bound stays inline; `list_objects` and `describe_object` have no character bound of their own.

The server also serves its instruction-only skills as `skill://<name>/<path>` resources
through `resources/list` and `resources/read` in both revisions, and through `skills/list` and
`skills/get` under the MCP Skills Extension, which it declares in 2026-07-28 discovery. A skill
directory is served when it holds only Markdown files and its `SKILL.md` frontmatter stays in the
served subset. The setup skill is excluded by name, because it runs scripts on the person's
machine, so it is never served or reported. Any other directory that breaks a rule is skipped with
one stderr line naming it and the rule. Over MCP a served skill is named
`<registration>:<skill>`, and each registration serves its own copy, so the
skills name each other by bare skill name. On 2026-07-28, `server/discover`, `tools/list`,
`resources/list`, `resources/templates/list`, `resources/read`, `skills/list` and `skills/get`
results carry fixed `ttlMs` and `cacheScope` cache hints, the same on every registration;
2025-11-25 results carry none.

## Tests

The server, its setup scripts, and its tests need Node.js 24.0.0 or later (`engines` in
`package.json`); CI runs the tests on the version the repository's `.node-version` pins, on Linux.
The unit tests need no database or live SQL Server: the executor's tests drive
it through a fake `tedious` connection.

```bash
npm test --workspace=@melodic-software/sql-server-mcp
```

The source keeps one layout, which `scripts/check-boundaries.mjs` checks as part of the tests:
`src/main.mjs` is the only module that picks adapters (`src/adapters/<port>/<kind>.mjs`) and
combines the feature slices (`src/features/read`, `write`, `scripts`, `discovery` and `config`, each
owning its tools and any SQL and statement rules they need); a slice imports only itself and `src/kernel` (config, policy, session and
the port definitions); the kernel imports no slice; and the config, policy and statement modules
reach no Node.js built-in, package or adapter.

### Integration test

`integration/read-path.mjs` runs the server against a real SQL Server. It needs Docker, `openssl`
and this workspace installed and built (see [Install](#install)). From the repository root:

```bash
node servers/sql-server/integration/read-path.mjs
```

The script starts a `mcr.microsoft.com/mssql/server:2022-latest` container (Developer edition)
on a random local port, with a self-signed certificate for `localhost` that only this run trusts.
It creates five databases, `app`, `other`, `beta`, `bounds` and `scripts`, a read-only login that can read `app` and
`beta` but not `other`, and a write login that can read and write `app`. It starts the server on a
registration confined to `app`, first without `--write` and then with it, then on one serving
two environments, `local` (`app`) and `beta`, from a config whose environments name the variables
that hold each login. Each password is generated for the run and reaches the MCP
server only through environment variables; `beta`'s password reaches it through a `command`
secret reference whose helper reads that variable, echoes it to its own stderr and prints it. It
then verifies the server's read-only, write-safety, isolation, TLS, pooling, cancellation, reload,
and script-execution guarantees, printing one line per check:

| Check | What passes |
| --- | --- |
| `S1/S2` — Read-only enforcement & session hygiene | Every write, DDL and session-state statement sent through `query` is refused, in each of two rounds. A statement the reject list lets through, such as `SELECT NEXT VALUE FOR` on a sequence, must meet a permission refusal. Each write is also sent straight to the server as the read-only login, past the reject list, and must meet a permission refusal there. After each attempt, a probe call shows the isolation level and lock timeout in force and no open transaction in its own session, and no plugin session holds a transaction. On the container, a fourth registration serves a `local` environment on `127.0.0.1` whose reads skip the reject list: each session-state statement is sent to the server there, and the next call must still run with `XACT_ABORT ON`, implicit transactions off, the pinned isolation and lock timeout, and `@@TRANCOUNT` 0. The database, read as `sa`, is unchanged at the end. |
| `S4` — Write opt-in, approval metadata & row bounds | `write`, `script_dry_run`, `script_commit` and `apply_config` carry `_meta["anthropic/requiresUserInteraction"]: true` and the other tools do not. Without `--write`, the server refuses `write` for the missing opt-in even though the write login's variables are set, and the database stays unchanged. With `--write`, `query` still runs as the read-only login. A `write` that affects `expectedRows` rows commits. A `write` whose predicate matches 3 rows when `expectedRows` is 1 stops at the server's bound of 2, rolls back with `rolled-back-count-mismatch` and leaves the table unchanged. After either write, no plugin session holds a transaction. |
| `S98` — Write audit logging | The run's config names an audit directory. Each of the two writes sent left one pending line closed by its outcome line (`committed`, `rolled-back-count-mismatch`); every line parses, and each pending line holds a SHA-256 digest and no statement text. |
| `S88/S99` — Trigger, cascade, MERGE & write edge cases | In a fourth database, through its own `--write` registration: an `UPDATE` on a table whose AFTER trigger writes two rows per row, a `DELETE` whose foreign key cascades, and a `MERGE` that updates one row and inserts one each commit with a count equal to the rows their target changed, read as `sa`; the same shapes with a wrong `expectedRows` roll back and leave the tables unchanged; an `INSERT ... VALUES` commits with the bound placed after `INSERT`; an `INSERT` while an `INSTEAD OF INSERT` trigger is enabled is refused with nothing inserted; and a write whose session `sa` kills while its trigger waits returns `unknown`, records `unknown` in the audit, and leaves the row unchanged; a write from the same environment's `--write --no-approval` registration while the linked server `lnk` exists is refused and changes nothing. Local container only. |
| `S5` — Database allow-list isolation | Each tool refuses `database: "other"` before connecting. A three-part name into `other` is refused because the login cannot access that database. `list_objects` shows only `app`. |
| `S6` — Credential redaction | No password appears in this package's files, in the config, registration and audit files the run wrote, or in the output of either server. |
| `S7` — Static `tools/list` contract | `tools/list` returns the same list after every tool call of the run, with and without `--write`, serving one environment or two. The `tools` capability declares `listChanged` false. |
| `B1/S140` — Multi-environment allow-list isolation | Serving two environments, the server refuses an environment outside its allow-list, a database outside the named environment's list and a call that names no environment, each with its refusal code, and the server's own session list and login counter, read as `sa`, show no new connection. Two consecutive reads, one in each environment, then succeed from the same process, and `describe_environments` lists both. Local container only. |
| `S82` — Custom CA & TLS enforcement | A server process started without `NODE_EXTRA_CA_CERTS` reads through an environment whose `connection.caFile` names the run's generated certificate, and its call to an environment with neither `caFile` nor `trustServerCertificate` fails with `tls`. Local container only. |
| `S91` — Concurrent multi-environment isolation | Concurrent calls alternating two environments on two logins and two databases each see the called environment's login and database. Local container only. |
| `S92` — Connection pool cap & idle reclamation | During concurrent calls the server's session list holds at most `poolMax` plugin sessions per environment, and none once `idleTimeoutMs` has passed. Local container only. |
| `S96` — In-flight request cancellation | A long read cancelled with `notifications/cancelled` leaves the server, no plugin session holds a transaction, and no response is written for it. Local container only. |
| `D29` — Impersonated-reader privilege containment | On a local `impersonated-reader` environment whose login is sysadmin, each write-class input sent without the reject list (a numeric-literal `EXEC`, `INSERT`, `DISABLE TRIGGER`, `NEXT VALUE FOR`, `OPENROWSET(BULK ...)` and a linked-server read) meets a permission refusal and nothing persists. Local container only. |
| `S77` — Live config reload & widening hold | One running server applies an in-place rewrite and a rename-over rewrite of its config on the next call, each lowering `rowCap`, and holds a rewrite that raises it again until restart. |
| `S100` — Cross-environment script token isolation | A token from a dry run on one environment is refused with `script-token-mismatch` when a commit names another, and the database stays unchanged. Local container only. |
| `S101` — Script static safety & dry-run rollback | Scripts that change state after a `COMMIT` or `ROLLBACK`, reach transaction control through a module or call into another database are refused before they run. Each accepted script ends `rolled-back` or `unknown` as expected. The database is unchanged after every dry run. Local container only. |
| `S102` — Script batch, total & lock timeouts | A batch past `batchTimeoutMs`, a run past `totalMs` and an `UPDATE` blocked past `lockTimeoutMs` each end `unknown`, the first two within the bound plus a measured slack, and no plugin session holds a transaction. Local container only. |
| `P10 sanity` — Dry-run to commit drift detection | A row added between a dry run and its commit makes the commit roll back with `rolled-back-signature-mismatch` and both signatures, under `SET NOCOUNT` `OFF` and `ON`. Local container only. |
| `D26` — Complex script commit & large-value drift | A dry run then its commit, with no change between, ends `committed` for a trigger, a cascade, a minimally logged `SELECT ... INTO`, a result set beside a write and a two-batch script; a large `nvarchar(max)` update ends `rolled-back-signature-mismatch`. Local container only. |

It exits 0 when every check passes, 1 when a check or the setup fails, and 2 when it is given an
argument it does not take. Without a reachable Docker daemon it prints `SKIP: docker not available`
and exits 0. It removes the container and its temporary files when it ends.

To run the same checks against Azure SQL Database, create an empty database named `app` on a
logical server with SQL authentication enabled, make the account `az login` signed in as the
server's Microsoft Entra admin, allow your IP through the server's firewall, and pass the server:

```bash
node servers/sql-server/integration/read-path.mjs --azure-server <server>.database.windows.net
```

The script then needs no Docker and no password of yours: it connects to `app` with an Azure CLI
token and creates the read-only and write users there as contained users, each with a password
generated for the run. Azure SQL Database refuses every cross-database name, so three-part names in the `S5` database
allow-list isolation check are refused by the platform rather than by the login, and no second
database is needed.
The users and tables stay in `app`; run it once per new database and delete the database after.
