import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { systemClock } from "#src/adapters/clock/system.mjs";
import { tediousDriver } from "#src/adapters/driver/tedious.mjs";
import { createEntraDefaultIdentity } from "#src/adapters/identity/entra-default.mjs";
import { createSqlLoginIdentity } from "#src/adapters/identity/sql-login.mjs";
import { createCommandSecretProvider } from "#src/adapters/secret/command.mjs";
import { createEnvSecretProvider } from "#src/adapters/secret/env.mjs";
import {
  SECRET_COMMAND_MAX_STDOUT_BYTES,
  SECRET_COMMAND_TIMEOUT_MS,
} from "#src/kernel/config/defaults.mjs";
import { bindRegistration } from "#src/kernel/config/registration.mjs";
import { compileAllowList } from "#src/kernel/policy/patterns.mjs";
import { createRedactor } from "#src/kernel/policy/redactor.mjs";
import { createPoolRegistry } from "#src/kernel/session/pool-registry.mjs";
import { createSession } from "#src/kernel/session/session.mjs";

const CHANGING =
  /^(INSERT|UPDATE|DELETE|EXECUTE|CONTROL|IMPERSONATE|TAKE OWNERSHIP|ALTER|CREATE)\b/;
const SYSTEM_DATABASES = new Set(["master", "model", "msdb", "tempdb"]);

const IDENTITY =
  "SELECT @@SERVERNAME AS serverName, SUSER_SNAME() AS loginName, CAST(SERVERPROPERTY('ProductMajorVersion') AS int) AS major;";
const REACHABLE =
  "SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name;";
const LINKED = "SELECT name FROM sys.servers WHERE is_linked = 1 ORDER BY name;";
const GRANTS = [
  "SELECT permission_name FROM fn_my_permissions(NULL, 'DATABASE')",
  "UNION SELECT p.permission_name FROM sys.schemas AS s CROSS APPLY fn_my_permissions(QUOTENAME(s.name), 'SCHEMA') AS p WHERE s.schema_id < 16384 AND s.name NOT IN (N'sys', N'INFORMATION_SCHEMA')",
  "UNION SELECT p.permission_name FROM sys.objects AS o CROSS APPLY fn_my_permissions(QUOTENAME(SCHEMA_NAME(o.schema_id)) + '.' + QUOTENAME(o.name), 'OBJECT') AS p WHERE o.is_ms_shipped = 0;",
].join("\n");
const dmvGrant = (major) => (major >= 16 ? "VIEW SERVER PERFORMANCE STATE" : "VIEW SERVER STATE");

function connectSecrets(env, helperDir) {
  const byEnv = createEnvSecretProvider(env);
  const commands = new Map();
  const commandFor = (ref) => {
    const settings = {
      timeoutMs: ref.timeoutMs ?? SECRET_COMMAND_TIMEOUT_MS,
      maxStdoutBytes: ref.maxStdoutBytes ?? SECRET_COMMAND_MAX_STDOUT_BYTES,
      allowedEnv: [...(ref.allowedEnv ?? [])],
    };
    const id = JSON.stringify(settings);
    if (!commands.has(id))
      commands.set(
        id,
        createCommandSecretProvider({ ...settings, env, cwd: helperDir, clock: systemClock }),
      );
    return commands.get(id);
  };
  const providerFor = (ref) => (Array.isArray(ref?.command) ? commandFor(ref) : byEnv);
  return {
    resolve: (ref, options) => providerFor(ref).resolve(ref, { ...options, cacheKey: undefined }),
    describe: (ref) => providerFor(ref).describe(ref),
    invalidate: (key) => {
      for (const provider of commands.values()) provider.invalidate(key);
    },
    close: () => Promise.all([...commands.values()].map((provider) => provider.close())),
  };
}

const linkedServerDetail = (servers, { validate }) => {
  const direct = validate
    ? ""
    : ", and through four-part names or OPENQUERY because read.validate is false";
  return [
    `${servers.join(", ")}; a read can reach them through a view or synonym over a linked server${direct}`,
    "drop each linked server that is not needed, or remove its default login mapping and any mapping for this login (sp_droplinkedsrvlogin)",
    "a login that can alter linked servers or logins still sees every linked server, so use one that cannot",
    "read.validate is not a fix: it does not stop a view or synonym",
  ].join("; ");
};

const rowsOf = (result) => result?.rows ?? [];

const errorText = (error) => `${error.code ?? "error"}: ${error.message}`;

const writeBindingOf = (binding) => ({ ...binding, auth: binding.write.auth });

async function identityOf({ binding, label, row, run }) {
  try {
    const [who] = await run(IDENTITY);
    row(
      "PASS",
      `connect ${label}`,
      `reached ${who?.[0]} as ${who?.[1]}${binding.expect ? ", expect matches" : ""}`,
    );
    return { major: who?.[2] };
  } catch (error) {
    row("FAIL", `connect ${label}`, errorText(error));
    return undefined;
  }
}

async function checkGrants({ binding, label, row, run }, database) {
  const changing = (await run(GRANTS, database))
    .map(([permission]) => permission)
    .filter((permission) => CHANGING.test(permission));
  const item = `grants ${label}`;
  const checked = `checked ${database}`;
  if (changing.length === 0) {
    row("PASS", item, `${checked}: no permission that changes data`);
  } else if (binding.readMode === "filtered-admin") {
    row(
      "WARN",
      item,
      `${checked}: ${changing.join(", ")} (filtered-admin: the reject list, not the login, keeps reads read-only)`,
    );
  } else {
    row("FAIL", item, `${checked}: ${changing.join(", ")}; remove those grants from the principal`);
  }
}

async function checkDatabases(principal) {
  const { allowed, binding, label, role, row, run } = principal;
  const reachable = (await run(REACHABLE)).map(([database]) => database);
  const system = reachable.filter((database) => SYSTEM_DATABASES.has(database));
  if (system.length)
    row("INFO", `databases ${label} system`, `reachable system databases: ${system.join(", ")}`);
  for (const database of reachable.filter((name) => !SYSTEM_DATABASES.has(name))) {
    if (!allowed(database)) {
      row(
        "FAIL",
        `databases ${label}`,
        `${database} is reachable but outside the allow-list ${binding.databases.join(", ")}`,
      );
    } else if (role === "read") {
      await checkGrants(principal, database);
    }
  }
}

async function checkLinkedServers({ binding, name, row, run }) {
  const linked = (await run(LINKED)).map(([server]) => server);
  if (linked.length)
    row("WARN", `linked servers ${name}`, linkedServerDetail(linked, binding.read));
}

async function checkDmvPermission({ name, row, run }, major) {
  const grant = dmvGrant(major ?? 0);
  const [[held] = []] = await run(`SELECT HAS_PERMS_BY_NAME(NULL, NULL, '${grant}') AS held;`);
  row(
    held === 1 ? "PASS" : "FAIL",
    `dmv permission ${name}`,
    `${grant} is ${held === 1 ? "held" : "missing"}; script signatures need it`,
  );
}

async function checkPrincipal(principal) {
  const { binding, label, role, row } = principal;
  const identity = await identityOf(principal);
  if (identity === undefined) return;
  try {
    await checkDatabases(principal);
    if (role === "read") await checkLinkedServers(principal);
    if (role === "write" && binding.scripts?.mode === "approve")
      await checkDmvPermission(principal, identity.major);
  } catch (error) {
    row("FAIL", `grants ${label}`, errorText(error));
  }
}

async function checkEnvironment({ config, name, row, openSession }) {
  let binding;
  try {
    binding = bindRegistration(config, name, {
      write: config.environments[name]?.write !== undefined,
    });
  } catch (error) {
    row("FAIL", `connect ${name}`, error.message);
    return;
  }
  const home = binding.defaultDatabase ?? "master";
  const allowed = compileAllowList(binding.databases);
  for (const role of binding.write ? ["read", "write"] : ["read"]) {
    const session = openSession(role === "read" ? binding : writeBindingOf(binding), role);
    const run = async (sql, database = home) => rowsOf((await session.run(database, [{ sql }]))[0]);
    await checkPrincipal({ allowed, binding, label: `${name} ${role}`, name, role, row, run });
  }
}

export async function connectRows({
  config,
  environments,
  env = process.env,
  driver = tediousDriver,
  clock = systemClock,
}) {
  const rows = [];
  const redactor = createRedactor();
  const helperDir = mkdtempSync(join(tmpdir(), "sql-server-setup-helper-"));
  const secrets = connectSecrets(env, helperDir);
  const identities = {
    "sql-login": createSqlLoginIdentity({ secrets, register: (value) => redactor.register(value) }),
    "entra-default": createEntraDefaultIdentity(),
  };
  const pools = createPoolRegistry({ driver, clock });
  const row = (status, item, detail) =>
    rows.push({ status, item, detail: redactor.redact(String(detail)) });
  const openSession = (bound, role) =>
    createSession(bound, {
      registry: pools,
      identity: identities[bound.auth.type],
      clock,
      role,
    });
  try {
    for (const name of environments) await checkEnvironment({ config, name, row, openSession });
  } finally {
    await pools.close();
    await secrets.close();
    rmSync(helperDir, { recursive: true, force: true });
  }
  return rows;
}
