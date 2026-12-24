# Config

One JSON file, validated by [`schemas/config.v1.schema.json`](../schemas/config.v1.schema.json)
(JSON Schema draft 2020-12). A registration names it with `--config <path>`; the loader refuses a
path inside the project directory, a `schemaVersion` other than `1`, an unknown property, a
`password` holding a value instead of a reference, a connection string property, and any value
that looks like a password key-value pair or a connection string. Credentials are named by
reference, an environment variable or a helper command (see [Secret references](#secret-references)):

```json
{
  "schemaVersion": 1,
  "environments": {
    "local": {
      "server": "localhost",
      "port": 1433,
      "databases": ["app"],
      "auth": { "type": "sql-login", "user": { "env": "SQL_READER_USER" }, "password": { "env": "SQL_READER_PASSWORD" } }
    }
  }
}
```

`auth.type` is `sql-login` or `entra-default` (an optional `clientId` and `tenantId`). Each environment's
`limits` takes `requestTimeoutMs`, `lockTimeoutMs` (when set, below `requestTimeoutMs`; unset, it
is 5000 or half of `requestTimeoutMs`, whichever is smaller), `rowCap`,
`wallClockMs` (at least `requestTimeoutMs`), `deadlockPriority`, `maxDop`, `maxGrantPercent`,
`maxQueue`, `maxInFlight`, `maxResultChars` and `maxStatementChars`. `defaults` takes the same limits, at its top level or under
`limits`, plus `readMode`, `read`, `connection`, `retry` and `breaker`; an environment's own value
wins. `defaults` also takes the write and script settings an environment would otherwise repeat:
`write.maxRows`, `write.confirmAbove`, `write.limits`, `acceptedClients` and `audit.keepText` reach each
environment that has its own `write` block, and `scripts.maxBytes`, `scripts.limits` and
`audit.scripts.keepText` each one that has its own `scripts` block. No default turns a tier on:
`defaults` refuses `write.mode`, `write.auth`, `write.previewTokenLifetimeMs` and `scripts.mode`,
and an environment without the block takes none of them. Values neither sets take the chosen row of
[read-safety-measurement.md](read-safety-measurement.md#chosen-defaults). An
environment may
add `"write": { "auth": { ... } }`, the write principal a `--write` registration's `write` tool
connects as, in the same two shapes; under `read-only-principal` the server refuses one that names
the read principal, while `filtered-admin` and `impersonated-reader` may share one. A `sql-login` principal is its `user` reference (the
variable an env reference names, or a command reference's exact argv), so a write block whose user
reference equals the read one's is refused whatever its password reference names; an
`entra-default` principal is its `clientId` and `tenantId`, compared case-blind, so two blocks
with neither are one principal. For this rule two `entra-default` blocks are one login unless both
name a `clientId` and they differ, or both name a tenant and they differ: an unset tenant can
resolve to either, and a `clientId` selects only a managed or workload identity, so elsewhere
`DefaultAzureCredential` falls through to the same developer credential whatever `clientId` says.
Distinct `clientId`s count as distinct logins only where a managed or workload identity serves
them; on a developer machine two such blocks pass the rule and still sign in as one login. The
rule compares references, not the logins they yield: two references that resolve to one login
(two variables holding one user name, two helpers printing it) are not detected.

The rest of an environment's keys are optional:

| Key | Meaning |
| --- | --- |
| `databases` | Names or patterns: `*` matches any run of characters and `?` one, over the whole name, case-sensitive and byte for byte. A pattern holds only ASCII and at least one literal character. Control and format characters (zero-width and bidi characters included), line and paragraph separators, and brackets, quotes and semicolons, fullwidth forms included, are refused, in the config and in a call. |
| `defaultDatabase` | Where a read that names no database runs; it must match an item of `databases`. Without it, the first item is the default when it is a name. |
| `readMode` | `read-only-principal` (the default): `auth` has read grants only. `filtered-admin`: `auth` has more, so the reject list is the read control and the environment **is not read-only**. `impersonated-reader`: `auth` has more, and each read runs as the database user `read.reader` (`EXECUTE AS USER`, reverted with a cookie only the server process holds, then the session reset), so the server holds the read to that user's grants. |
| `read.reader` | Under `impersonated-reader`, the database user reads run as; required there, never `dbo`. |
| `local` | `true` declares the database is on this machine: `localhost`, an address in `127.0.0.0/8` or `::1`, read as written with no lookup. It needs `expect`, and it is what allows `read.validate: false`, `connection.encrypt: optional` and writes from a `--no-approval` registration. |
| `read.validate` | `false` sends reads without the reject list; only with `local: true`. |
| `connection.encrypt` | `mandatory` (the default) encrypts after the prelogin; `strict` uses TDS 8.0 (SQL Server 2022 and later, Azure SQL), and an older server fails the connect with `tls`; `optional` sends the login without TLS, only with `local: true`. |
| `connection.trustServerCertificate` | `true` accepts the server's certificate unchecked; only when `server` is a loopback host (`localhost`, `127.0.0.0/8` or `::1`, such as the local end of a tunnel), with or without `local: true`, and not with `encrypt: strict`. |
| `connection.caFile` | An absolute path to a PEM file whose certificates replace the default trusted CAs for this environment, read at each connect; the route for a private CA on a remote host. An unreadable file fails the call naming the key, not the path. |
| `connection.hostNameInCertificate` | The name the server certificate must carry when it differs from `server`; it changes the TLS name check, not where the connection goes. |
| `connection.connectTimeoutMs` | Each connect attempt's limit (default `CONNECT_TIMEOUT_MS`). |
| `connection.appName` | The application name sessions report to the server. |
| `connection.poolMax`, `connection.idleTimeoutMs`, `connection.maxLifetimeMs` | The pool's size, idle close and lifetime (see [The executor](read-only.md#the-executor)). |
| `limits.deadlockPriority` | `LOW` (the default), `NORMAL`, `HIGH` or -10 to 10, set on each call. |
| `limits.maxDop`, `limits.maxGrantPercent` | Appended to each `query` as `OPTION (MAXDOP n, MAX_GRANT_PERCENT = p)`; unset by default. `maxDop` is 1 or more, `maxGrantPercent` above 0 and at most 100. A shared or production server should set both. |
| `limits.maxQueue` | The most calls that may wait for one pool's connection; unset, waits are bounded only by the budget. |
| `limits.maxInFlight` | The most calls in flight at once to this environment, across its principals; when set it replaces the top-level `limits.maxInFlightPerHost` for this environment's calls. A call past it waits, then fails `busy` when its budget ends. Unset by default. |
| `limits.maxResultChars` | The size bound of a `query` result's JSON text (default `MAX_RESULT_CHARS`). |
| `limits.maxStatementChars` | The most characters one `query` statement may hold; a longer one is refused with `statement-too-long` before any connection. Unset by default, so statements are not capped. |
| `retry` | `{ "maxRetries": 0 or 1, "baseDelayMs", "maxDelayMs" }`: the read connect retry. |
| `breaker` | `{ "enabled", "failureThreshold", "breakMs", "maxBreakMs" }`: the environment's breaker; `enabled: false` turns it off. |
| `expect` | `{ "serverName": ..., "engineEdition": ... }`, the identity the server must report, checked in each call's first batch: `serverName` (`@@SERVERNAME`), `engineEdition` (`SERVERPROPERTY('EngineEdition')`), or both, at least one; each one given is checked, and every rule that requires `expect` accepts either, except that a `local: true` environment that takes writes or scripts needs `serverName`. |
| `write.mode` | `off` refuses every write to the environment, even on a `--write` registration. `approve` requires `expect`. Either value, under `read-only-principal`, requires a write principal separate from `auth`. A `write` block without `mode` keeps the behavior it had before `mode` existed. |
| `write.maxRows` | The most rows one write may expect to affect: a `write` whose `expectedRows` is larger is refused before connecting. At most `expectedRows`'s own ceiling. |
| `write.confirmAbove` | A `write` expecting more rows than this needs a `previewToken` from `preview_write`. |
| `write.previewTokenLifetimeMs` | How long a preview token stays good (default `PREVIEW_TOKEN_LIFETIME_MS`). |
| `write.limits` | `requestTimeoutMs`, `lockTimeoutMs` and `wallClockMs` for each `write`, which runs as the write principal; `preview_write` is a read and keeps the read limits. Each left out takes the environment's read limit, and the same rules hold across them as under `limits`. A script run also connects as the write principal, so its wait for a connection is bounded by the write `wallClockMs` and its session starts under the write `lockTimeoutMs`; its batches then run under `scripts.limits`. |
| `acceptedClients` | The client names a `write` is taken from, as each client reports its own name: a heuristic, never a control. |
| `audit.keepText` | `true` keeps each write's statement text in its audit line beside the digest; the text can hold row values. Off by default. |
| `allowedProjectRoots` | This environment's project fence; it replaces the top-level list for this environment (see [Project fence](#project-fence)). |
| `scripts`, `audit.scripts.keepText` | The script tier's mode, size cap and limits, and whether a script's text is kept in its audit line (see [Scripts](writes-and-scripts.md#scripts)). |

The config's top level may hold `limits` with `maxPools` and `maxInFlightPerHost`, the caps across
environments (an environment's `limits.maxInFlight` replaces the latter for its calls) described under [The executor](read-only.md#the-executor); `audit` with `dir`, the absolute path of
an existing directory outside the project where writes and their before-images are recorded, required for a write to an
environment without `local: true`, and optional `beforeImageRetentionDays` (default `BEFORE_IMAGE_RETENTION_DAYS`, 30 days), how many days before-image files stay before pruning; `stats` with `dir`, where one line per tool call goes (see
[Writes](writes-and-scripts.md#writes)); and `allowedProjectRoots`, the project fence below.

## Project fence

`allowedProjectRoots` lists absolute directories, at the top level and per environment (an
environment's list replaces the top-level one; with neither, no fence). Roots resolve through links,
junctions and short names once per config load or applied reload; one that does not resolve is kept
as its text (setup's `check` and `status` name it) and matches once created. Before connecting, each
call resolves the project directory (`--project-dir`, else the working directory) and refuses with
`project-not-allowed` unless it lies inside a root, naming the project and root counts, never a root.
`describe_environments` omits a fenced environment. `apply_config` is refused while any environment
of the config in force fences the project, served or not, or, with none in force, any of the new
config's would. On reload, adding the key or dropping a root applies on the next call; adding a root
or removing the key waits for the next start, as does a list that both adds and drops. The fence
guards against running from the wrong project; it is not a security boundary against an agent that
can rewrite the project's parent directory or links on the path.

`describe_environments` reports each environment's `expect`, `write.mode`, `write.maxRows`, every
limit in force and its connection settings (`caFile` only as set or not). A credential variable that is unset, empty
or still holds its own `${NAME}` reference is refused before any login, naming the variable. A
config saved with a byte order mark or CRLF line ends loads the same as one without.

## Secret references

A `sql-login` `user` or `password` is a reference, never a value:

- `{ "env": "NAME" }` reads the server's environment variable `NAME`.
- `{ "command": ["/abs/path/helper", "arg", ...] }` runs a helper program and reads the value from
  its stdout. Optional keys: `timeoutMs` (default `SECRET_COMMAND_TIMEOUT_MS`), `maxStdoutBytes`
  (default `SECRET_COMMAND_MAX_STDOUT_BYTES`), `allowedEnv`, server environment variables the
  helper receives, and `cacheLastKnownGood` with an optional `maxAgeMs` (see
  [The last-known-good cache](#the-last-known-good-cache)).

Credentials resolve lazily, on the first connection that needs them, and a resolved value is kept
in memory for the process. One helper per reference runs at a time, and concurrent calls share
it; a call whose own budget runs out stops waiting without ending the shared fetch.

The helper runs with no shell. The loader refuses a first element that is not an absolute path,
an argv element that looks like a password pair or a connection string, and a password-named flag
carrying a value, whether after `=` or `:` or as the next element: arguments name where the value
lives, never the value. A password-named flag starts with `-`, `--` or `/` and its name ends in
`password`, `passwd`, `pwd` or `passphrase` after any prefix (`--db-password`, `--dbPassword`,
`/TargetPassword`, `-SqlPassword`), or in `pass` alone or after a `-` or `_` (`--sa-pass`), so
`--bypass` and `--compass` pass. The next element counts as its value only when one follows and
does not start with `-` (nor, after a `/` flag, with `/`), so `--no-password --host h` passes and
a value starting with `-` is not caught. A short `-p` or `-P` with `=` or `:` attached (`-p=x`) is
refused for any helper. A bare short flag counts only for a client known to take the password
there, named by argv[0]'s base name in any case with `.exe`, `.cmd`, `.sh` or `.bat` removed:
`sqlcmd`, `bcp` and `osql` take `-P` with the value attached or as the next element; the MySQL and
MariaDB clients (`mysql`, `mysqldump`, `mysqladmin`, `mysqlsh`, `mysqlimport`, `mysqlcheck`,
`mariadb`, `mariadb-dump`, `mariadb-admin`) take `-p` with the value attached only (`-pX`), since a
bare `-p` prompts, as does their bare `--password`, so the next element after either is not its
value. So `-p 1433` passes for any other helper. A value shaped `env:NAME` or `file:PATH` names a
location and passes. The check reads flag names in the configured argv only: a wrapper command
(`sh -c '...'`, `cmd /c ...`, `env ...`) is not scanned, and a value passed another way is not
caught. argv is visible to other local users (in a process list), so keep secrets out of it: name
an `env:` or `file:` location, or use a helper that reads its own store. On Windows a `.bat` or
`.cmd` target, or any target holding a `:` past its drive or share root (an NTFS stream such as
`x.cmd::$DATA`), is refused before anything runs: point the reference at an executable, or at a
script run by an absolute `node` or `pwsh` path. The helper's stdin is closed, so it must never
prompt; it runs in a new directory only the server's user can reach (mode 0700 on POSIX), made
under the system temporary directory on first use and removed when the server stops, outside the
project. Before each helper starts the server checks the directory again (a directory, not a link,
and on POSIX owned by the server's user with mode 0700) and, when it is gone or fails a check,
makes a fresh one; its environment holds only the path, profile and system-root variables plus the
names `allowedEnv` lists, never the server's other credential variables.

### Secret command exit-code contract

| Helper does | Server result |
| --- | --- |
| exit 0, the value on stdout | the value, with one trailing `\n` or `\r\n` removed; empty output, a further line break or output over `maxStdoutBytes` is a hard failure |
| exit 75 (`EX_TEMPFAIL` in sysexits) | a soft failure: a temporary one, after which the cache may serve |
| any other exit code, or death by a signal | a hard failure: the cache is never read |
| runs past `timeoutMs` | the helper's whole process tree is ended, and the call fails softly; when the kill cannot reach the tree, the failure is hard, as it is on Windows when the helper has exited and a descendant still holds its output open (its process id may already name another process, so no kill is sent) |

stderr is discarded by the operating system and never shown, logged or stored, so a helper may
write diagnostics there. A failure names the reference's config pointer, an error code (for
example `secret-command-exit`, `secret-command-timeout` or `secret-command-batch`), the exit code
or signal and whether it timed out; it never holds an argv element or any helper output.

Every resolved password is registered with one redactor that every output passes through before
it is written: each tool result, error and JSON-RPC message on stdout, and each stderr line. It
removes the value in its raw, JSON-escaped, URL, base64 and other encoded forms everywhere. The
unregistered backstop described below, which also removes the value of any password in
connection-string, JSON, command-line or URL text, applies to everything except query results: a
tool's success result (query rows and columns, `list_objects`, `describe_object` and every other
success result) loses only registered values, so a cell holding `password: open the link`,
`pwd: /tmp` or `Server=x;Password=y` comes back unchanged. Refusals, errors (driver error text
included), stderr lines and other protocol messages take the backstop too. A value under four characters
is removed only where a whole message or a whole JSON string equals it, since as a substring it
would rewrite ordinary text everywhere; at its first sign-in the server writes one stderr warning per principal
naming the password's config pointer, saying it is shorter than 4 characters and masked only where
it appears on its own (never the value). Use a longer password. The unregistered backstop errs
toward redaction, since over-matching costs only readability while a miss leaks a password. A
password key is `password`, `passwd`, `pwd` or `passphrase` in any case, not followed by a letter
or digit, and preceded by the start, any character that is not a letter or digit (`--password`,
`--db-password`, `_password`, `SA_PASSWORD`), a camelCase boundary (`dbPassword`, `AdminPwd`,
`DBPassword`) or, written all in capitals, a capital letter (`PGPASSWORD`, `ADMINPWD`);
`passwordHint`, `mypwd` and `compassword` are not keys (`COMPASSWORD` and `MYPWD` are), and a key
with no separator ("reset your password today") is left alone. A `key=value` pair is rewritten
anywhere, and a JSON member whose key ends in a password key (`{"dbPassword":"x"}`) has its string
value rewritten. A key followed by a quote and a colon (`"password": x`, `'password': 'x'`, an
escaped `{\"password\":\"x\"}`) loses its quoted value or its bare scalar (a number becomes the
quoted marker); an object or array value stays. A `key: value` pair loses its whole value up to
`;` or the line end where the key ends the line's first word; anywhere else it loses a quoted value
(`"a b c"`, `'a b c'` or an escaped `\"a b c\"`, quotes kept) or the next run of characters other
than whitespace, `;`, `"` and `\`, whatever follows. A dash flag ending in a password key followed
by blanks (`--password x`, `--db-password x`, `-pwd x`) loses a value that does not start with
`-`. Later on the same line as `sqlcmd`, `bcp` or `osql`, `-P x` and `-Px` lose `x`; later on the
same line as a MySQL or MariaDB client's name, `-pX` loses `X`. A URL loses its password up to the last
`@` before the next `/` or blank: a raw `@` in the password is covered, but a password with an unescaped
`/` or blank (`mssql://sa:a/b@host`) stays readable. Prose in an error or a stderr line can match too:
"your password: open the link" becomes "your password: [redacted] the link", and `pwd: /tmp` loses
`/tmp`. A login name is never registered, so a `SUSER_SNAME()` result stays readable. The backstop is a
heuristic: it misses XML elements (`<password>x</password>`), YAML block scalars and any other shape not
listed here. A registered value is always removed, whatever its shape.

Residual risks: a descendant that leaves the helper's process tree (on POSIX one that calls
`setsid` or `setpgid`; on Windows one that breaks away from the job or is orphaned before the kill
walks the tree) escapes the timeout kill. The helper runs as the server's user, with everything
that user can reach, and anyone who can edit the config chooses what runs.

### The last-known-good cache

Off by default. A `command` reference with `"cacheLastKnownGood": true` keeps each value it
fetches in a file in `last-known-good` under the state directory
([`--state-dir` or its default](../README.md#the-server)), and after a soft failure (exit 75 or the helper's timeout) serves
that value instead of failing. A
hard failure never reads the cache, and neither does a timeout whose kill could not reach the
helper's tree. With `maxAgeMs` set, a value written longer ago than that is not served; unset, any
age serves. A value served from the cache is not kept in memory, so the next connection runs the
helper again. When the server refuses a sign-in, the server process never serves that entry again
until a fresh value replaces it, even a read already under way, and the entry is deleted, so a
later soft failure cannot serve the refused value; when the delete fails, stderr carries one
`last-known-good-not-deleted` event naming the entry's file name (a hash) only. When neither
`--state-dir` nor a default state directory resolves to an absolute path, the cache is off and
stderr says so once.

Each file is named by a hash of the environment's server (case-blind) and port, the principal, the
reference's argv, the field (`user` or `password`), the reference's `allowedEnv` names and a
SHA-256 of the values the helper receives for them, so a config edit that points the reference
at another server, port, login or helper, or a change to a listed variable's value, misses the old
file. No listed value is written to disk. Each file holds the value as plain
text, so only its owner may reach it. On POSIX the directory is mode 0700 and each file 0600; an
existing directory the user owns that is wider than 0700 is narrowed to it, and one another user
owns is refused. On Windows the directory is protected once per server process with its inherited
and explicit entries removed and an access list granting only the current user and SYSTEM, and
each file gets the same list of its own; any directory or file another principal owns (an
elevated server's new files belong to Administrators) is given to the current user and checked
again. Every write goes to a temporary file in that directory and is then renamed over the old
one, so two writers leave one whole file. Every read checks the file's protection again (on
Windows: protected, no inherited entry, only allow entries for the current user and SYSTEM, owned
by the current user). The directory is checked on every read on POSIX and once per server process
on Windows. A file that fails the check, is torn or cannot be read counts as a miss, never as an
error that shows its content.

Residual risks: another process running as the same user, and an administrator, can read the
cache.

## Config reload

The server notices a change to its config file on the next call, with no reconnect: each call
compares the file's modification time, change time and size with the last read (a read close to
the file's modification time is repeated, so two writes in one clock tick are both seen), and a
directory watch with a poll fallback marks the file changed between calls. Only bytes with a new
fingerprint are parsed and checked again, with the same real-path, outside-the-project,
literal-secret, schema and cross-key checks as at start. Each call runs on the config in force when
it starts and finishes on it.

A valid change is compared with the config in force, key by key. Narrowing keys apply on the next
call; widening keys, including any key the server does not classify as narrowing, wait for the next
server start (an `/mcp` reconnect or a new session), each named. So an edit that revokes writes to
one environment and adds a database to another revokes the writes at once and holds the database.
The config put in force is the config in force with each narrowing key taken from the file, checked
against the config in force before it applies, and it is never wider than the config in force. For
databases and limits it is never wider than the file either:

- A `databases` edit that drops names applies on the next call, even when it moves the default
  database or leaves one name where there were several; one that also adds names applies the
  removal and holds the addition. Adding a name or a pattern waits, and so does a reorder alone that
  moves the default.
- A removal that would leave nothing to serve closes its environment: a `databases` list that keeps
  no name of the one in force (a renamed single database, say, or `["app"]` replaced by `["app*"]`,
  since the server never infers that a pattern covers a name), or an edit that keeps no environment
  in force (every environment replaced). From the next call until the next start, every tool call
  to a closed environment, reads included, refuses with `environment-closed`, naming the reason and
  that a restart resolves it; other environments are unaffected, and the added names or
  environments wait like any addition. A later edit never reopens a closed environment, even one
  that restores its old list; only the next start does.
- Where a call that names no database runs never moves before the next start. When the edit removes
  the default database in force, a call in that environment that names no database refuses with
  `database-required`, naming the reason, until the next start; a call that names an allowed
  database runs. When the environment allowed more than one database at start, a write still names
  its database.
- A limit is judged on each environment the key feeds, so lowering it in one environment applies
  while raising it in another in the same edit waits. A limit key that raises some environment
  against the file still applies when, with the held keys kept, it raises none: a lowered default
  whose only raise comes from another environment's removed override, which waits.
- The write and script settings `defaults` can carry are judged the same way, on what each
  environment that takes them gets after the merge: a raised `maxRows`, `confirmAbove`,
  `scripts.maxBytes` or script limit, an added client in `acceptedClients` or a removed list, and
  `keepText` turned on each widen; the opposite narrows. A default change reaches only the
  environments with that tier's block that do not set the key themselves, and a default lowered
  in the same edit that removes an environment's own lower value applies while that removal waits.
  When an applied change turns an environment's `audit.keepText` or `audit.scripts.keepText` off,
  the audit directory gets one `text-dropped` line naming the environment, the flag and the
  fingerprint of the config now in force, never statement text; with no audit directory, or one
  that cannot record, a stderr line (`event=audit-text-dropped-not-recorded`) says so.
- Leaving a local-only relaxation narrows: `local: true` removed, `read.validate: false` turned
  back on, and `connection.encrypt: optional` replaced, each judged on what the environment gets
  after the defaults merge. Entering one widens, and so does any other `encrypt` change.

Two cases stay wider than the file until the next start. A `wallClockMs` an environment derives
from `requestTimeoutMs` plus `connectTimeoutMs` stays above the file's while a key it derives from
waits: a lowered `connectTimeoutMs`, whose direction is not classified, or a removed defaults
`wallClockMs` that raises another environment. And when the narrowing keys alone would not make a
valid config, the whole change waits. A narrowing key that would widen access without a widening
key held beside it waits with it. A first valid config after a start on an invalid one waits whole.
While a key is held, every tool result carries `pendingWidening`, the pointer of each widening key,
and a `configHeld` note naming them and, under `narrowingHeld` with a `reason`, any narrowing key
held with them. While an environment is closed, `configHeld` also names it under `closed` with its
reason, `describe_environments` lists it under `closed` instead of among the environments it
serves, the `apply_config` result names it under `closed`, and the closing pointer applies with the
rule `environment-closed`. A reload never adds an environment the launch line does not name.

A config file that turns invalid after a valid start keeps the config in force for reads: every
result carries a `configInvalid` note with the file, its first problem, the generation in force and
the fingerprint of the file on disk, and `write` refuses with `config-invalid` until the file is fixed. Each reload attempt writes one
stderr line naming the generation, the outcome (`applied`, `partial` when narrowing keys applied
and others are held, `held`, `invalid` or `unchanged`), the keys or the reason, and under `closed`
each environment closed until the next start, never a value.
`describe_environments` reports the fingerprint of the config in force: the file's while the file
is in force, and, while only part of a change applied, `configFingerprint` of that config, which no
file holds. When a change removes an environment, its calls refuse at
once; when it changes an environment's server, port, databases, principal or TLS settings, that
environment's open connections take no new call and close when their calls end, and its remembered
secrets are dropped.

With a state directory ([`--state-dir` or its default](../README.md#the-server)), the held keys and closed
environments are also written to `reload-state.json` there (the fingerprint in force, the widening
pointers as `pending`, empty when only an environment is closed, any held narrowing pointers as
`narrowingHeld`, each closed environment's name under `closed`, and since when), owner-only on POSIX
(on Windows it takes the state directory's permissions), so another process can report it. Each
reload attempt rewrites the file, keeping it while any environment is closed even with nothing
pending, and removes it when nothing is held or closed; a start does not touch it, so after a
restart it still describes the previous process until the first reload attempt.

Known issue: because a start leaves the file alone, it can outlive the restart that applied what it
lists, and setup's check then reports a widening as still held, or an environment as still closed,
when it is already in force or open again. The file is for reporting only: the server never reads
it, so it changes nothing the server allows. Registrations that share a data directory also share
the file. Keying it per registration is a follow-up.

`apply_config` is setup's path for writing the config. It takes the whole new file as
`configText` and the fingerprint of the file the change was made from: the `configHeld` or
`configInvalid` note's fingerprint while a result carries one (the file on disk then differs from the
config in force), otherwise the one `describe_environments` reports; `fileFingerprint` in
`src/kernel/session/config-fingerprint.mjs` computes it from the file's bytes. It writes nothing
unless the text parses and passes every check, no key of it widens the config in force
(`config-widening`; with no config in force every config widens), and the file's fingerprint
still matches; then it
writes a temporary file beside the config and renames it over, and the next call reloads it under
the rules above. The rename keeps the file's POSIX mode; on Windows the new file takes its
directory's inherited permissions, so a permission set on the file alone is lost. It reaches no database, runs while the
file on disk is invalid so a bad file can be fixed through it while a config is in force, and carries the approval flag on every
registration, `--no-approval` included.
