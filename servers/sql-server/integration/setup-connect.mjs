import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AUDIT_HOME } from "../src/adapters/audit/jsonl.mjs";
import { RELOAD_STATE_FILE } from "../src/adapters/config/file.mjs";
import {
  batch,
  dockerAvailable,
  IMAGE,
  newPassword,
  READY_TIMEOUT_MS,
  sleep,
} from "./read-path-support.mjs";

const print = (line) => process.stdout.write(`${line}\n`);

const SCRIPT = fileURLToPath(new URL("../skills/setup/scripts/check-setup.mjs", import.meta.url));
const SENTINEL = `sentinel-${randomBytes(6).toString("hex")}Aa1!`;

const docker = (args, env = process.env) => spawnSync("docker", args, { encoding: "utf8", env });

async function connect(tedious, port, userName, secret) {
  const connection = new tedious.Connection({
    server: "127.0.0.1",
    authentication: { type: "default", options: { userName, password: secret } },
    options: {
      port,
      database: "master",
      encrypt: true,
      trustServerCertificate: true,
      connectTimeout: 10_000,
    },
  });
  connection.on("error", () => {});
  await new Promise((resolve, reject) =>
    connection.connect((error) => (error ? reject(error) : resolve())),
  );
  return connection;
}

export const LOGINS = ["clean", "direct", "object", "role", "twodb", "writer"];

export const seed = (secrets) => [
  "CREATE DATABASE app;",
  "CREATE DATABASE other;",
  ...LOGINS.map(
    (name) => `CREATE LOGIN setup_${name} WITH PASSWORD = N'${secrets[name]}', CHECK_POLICY = OFF;`,
  ),
  "EXEC sp_addlinkedserver @server = N'loop_link', @srvproduct = N'SQL Server';",
  `USE app;
CREATE TABLE dbo.t (id int);
CREATE ROLE updaters; GRANT UPDATE TO updaters;
${LOGINS.map((name) => `CREATE USER setup_${name} FOR LOGIN setup_${name}; ALTER ROLE db_datareader ADD MEMBER setup_${name};`).join("\n")}
GRANT UPDATE TO setup_direct;
GRANT UPDATE ON dbo.t TO setup_object;
ALTER ROLE updaters ADD MEMBER setup_role;
ALTER ROLE db_datawriter ADD MEMBER setup_writer;`,
  `USE other;
CREATE USER setup_twodb FOR LOGIN setup_twodb;
CREATE USER setup_writer FOR LOGIN setup_writer;`,
];

export function config({ port, serverName, auditDir }) {
  const env = (name) => ({
    type: "sql-login",
    user: { env: `SETUP_${name.toUpperCase()}_USER` },
    password: { env: `SETUP_${name.toUpperCase()}_PASSWORD` },
  });
  const local = (name, extra = {}) => ({
    server: "127.0.0.1",
    port,
    databases: ["app"],
    local: true,
    expect: { serverName },
    connection: { trustServerCertificate: true, connectTimeoutMs: 5000 },
    auth: env(name),
    ...extra,
  });
  return {
    schemaVersion: 1,
    ...(auditDir ? { audit: { dir: auditDir } } : {}),
    environments: {
      unreachable: { ...local("clean"), port: 1 },
      "wrong-password": local("wrongpw"),
      "expect-mismatch": { ...local("clean"), expect: { serverName: "not-this-server" } },
      "tls-strict": { ...local("clean"), connection: { connectTimeoutMs: 5000 } },
      clean: local("clean"),
      direct: local("direct"),
      object: local("object"),
      role: local("role"),
      twodb: local("twodb"),
      writing: local("clean", { write: { auth: env("writer"), mode: "approve" } }),
    },
  };
}

function runCheck(args, env, cwd) {
  const result = spawnSync(process.execPath, [SCRIPT, "check", "--connect", ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const hasRow = (out, status, item, detail = "") =>
  new RegExp(`^${status} {2}${item}: .*${detail}`, "m").test(out);

function startContainer(container, sa) {
  if (docker(["image", "inspect", IMAGE]).status !== 0 && docker(["pull", IMAGE]).status !== 0)
    throw new Error(`cannot pull ${IMAGE}`);
  const started = docker(
    [
      "run",
      "--detach",
      "--name",
      container,
      "-e",
      "ACCEPT_EULA=Y",
      "-e",
      "MSSQL_PID=Developer",
      "-e",
      "MSSQL_SA_PASSWORD",
      "-p",
      "127.0.0.1::1433",
      IMAGE,
    ],
    { ...process.env, MSSQL_SA_PASSWORD: sa },
  );
  if (started.status !== 0)
    throw new Error(`docker run exited ${started.status}: ${started.stderr.trim()}`);
  return Number(docker(["port", container, "1433/tcp"]).stdout.split("\n")[0].split(":").at(-1));
}

async function connectWhenReady(tedious, port, sa) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    try {
      return await connect(tedious, port, "sa", sa);
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`SQL Server did not accept sa: ${error.message}`);
      await sleep(2_000);
    }
  }
}

function writeState(dir) {
  const project = join(dir, "project");
  const claude = join(dir, "claude");
  const data = join(dir, "data");
  const auditDir = join(dir, "audit");
  for (const path of [project, claude, data, join(auditDir, AUDIT_HOME)])
    mkdirSync(path, { recursive: true });
  writeFileSync(
    join(data, RELOAD_STATE_FILE),
    JSON.stringify({ pending: ["/environments/added"], since: "2026-12-02T00:00:00.000Z" }),
  );
  writeFileSync(
    join(auditDir, AUDIT_HOME, "audit-2026-12-02-1-1-0000abcd.jsonl"),
    `${JSON.stringify({ type: "pending", id: "seeded-pending", time: "2026-12-02T00:00:00.000Z", pid: 1, environment: "clean", database: "app" })}\n`,
  );
  return { project, claude, data, auditDir };
}

function checkEnv(claude, secrets) {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: claude,
    USERPROFILE: claude,
    SETUP_WRONGPW_USER: "setup_clean",
    SETUP_WRONGPW_PASSWORD: SENTINEL,
  };
  for (const name of LOGINS) {
    env[`SETUP_${name.toUpperCase()}_USER`] = `setup_${name}`;
    env[`SETUP_${name.toUpperCase()}_PASSWORD`] = secrets[name];
  }
  return env;
}

function expectGrantRows(expect, full) {
  const row = (...wanted) => hasRow(full.out, ...wanted);
  expect("S105", full.status === 1, `full run exit ${full.status}`);
  for (const name of ["direct", "object", "role"])
    expect(
      "S105",
      row("FAIL", `grants ${name} read`, "checked app: .*UPDATE"),
      `no FAIL grants row for ${name}`,
    );
  expect(
    "S105",
    row("PASS", "grants clean read", "checked app: no permission"),
    "no PASS grants row for clean",
  );
  expect(
    "S105",
    row("FAIL", "databases twodb read", "other is reachable but outside the allow-list"),
    "no FAIL row for the two-database reach",
  );
  expect(
    "S105",
    row("FAIL", "databases writing write", "other is reachable"),
    "no FAIL row for the write principal reaching other",
  );
  expect("S105", row("INFO", "databases clean read system", "master"), "no system databases row");
}

function expectConnectRows(expect, full, { serverName, secrets }) {
  const row = (...wanted) => hasRow(full.out, ...wanted);
  for (const [name, code] of [
    ["unreachable", ""],
    ["wrong-password", "auth"],
    ["expect-mismatch", ""],
    ["tls-strict", ""],
  ]) {
    expect("S106", row("FAIL", `connect ${name} read`, code), `no FAIL connect row for ${name}`);
  }
  expect(
    "S106",
    row("PASS", "connect clean read", `reached ${serverName}`),
    "a later environment got no row after the seeded failures",
  );
  expect("S106", row("WARN", "linked servers clean", "loop_link"), "no linked-server WARN");
  expect("S106", row("WARN", "pending widening", "/environments/added"), "no pending-widening row");
  expect(
    "S106",
    row("FAIL", "audit unresolved", "clean seeded-pending"),
    "no unresolved-record row",
  );
  expect("S106", !full.out.includes(SENTINEL), "the sentinel password reached the output");
  expect(
    "S106",
    !Object.values(secrets).some((secret) => full.out.includes(secret)),
    "a password reached the output",
  );
}

async function expectCleanLogin(expect, { admin, tedious, dir, port, serverName, env, project }) {
  const cleanOnly = join(dir, "clean.json");
  const cleanConfig = config({ port, serverName });
  cleanConfig.environments = { clean: cleanConfig.environments.clean };
  writeFileSync(cleanOnly, JSON.stringify(cleanConfig));
  const clean = runCheck(["--config", cleanOnly], env, project);
  expect("S105", clean.status === 0, `the clean login alone exited ${clean.status}:\n${clean.out}`);

  await batch(admin, tedious, "EXEC sp_droplinkedsrvlogin N'loop_link', NULL;");
  const unmapped = runCheck(["--config", cleanOnly], env, project);
  expect(
    "S106",
    unmapped.status === 0 && hasRow(unmapped.out, "PASS", "connect clean read"),
    `the check after sp_droplinkedsrvlogin exited ${unmapped.status}:\n${unmapped.out}`,
  );
  expect(
    "S106",
    !hasRow(unmapped.out, "WARN", "linked servers clean"),
    "sp_droplinkedsrvlogin, the fix that the linked-server WARN names, did not clear it. Correct linkedServerDetail or the LINKED query in skills/setup/scripts/connect.mjs; removing this check is not a fix",
  );
}

function report(failures) {
  for (const [check, list] of Object.entries(failures)) {
    if (list.length) for (const failure of list) print(`FAIL: ${check} ${failure}`);
    else print(`PASS: ${check}`);
  }
  return Object.values(failures).some((list) => list.length) ? 1 : 0;
}

async function main() {
  if (!dockerAvailable()) {
    print("SKIP: docker not available");
    return 0;
  }
  const tedious = (await import("tedious")).default;
  const container = `sql-server-setup-connect-${randomBytes(4).toString("hex")}`;
  print(`container: ${container}`);
  const dir = mkdtempSync(join(tmpdir(), "sql-server-setup-connect-"));
  const failures = { S105: [], S106: [] };
  const expect = (check, ok, what) => {
    if (!ok) failures[check].push(what);
  };
  let admin;
  try {
    const sa = newPassword();
    const port = startContainer(container, sa);
    admin = await connectWhenReady(tedious, port, sa);
    const secrets = Object.fromEntries(LOGINS.map((name) => [name, newPassword()]));
    for (const sql of seed(secrets)) await batch(admin, tedious, sql);
    const [[serverName]] = (await batch(admin, tedious, "SELECT @@SERVERNAME;")).rows;

    const { project, claude, data, auditDir } = writeState(dir);
    const env = checkEnv(claude, secrets);
    const all = join(dir, "all.json");
    writeFileSync(all, JSON.stringify(config({ port, serverName, auditDir })));
    const full = runCheck(["--config", all, "--state-dir", data], env, project);
    expectGrantRows(expect, full);
    expectConnectRows(expect, full, { serverName, secrets });
    await expectCleanLogin(expect, { admin, tedious, dir, port, serverName, env, project });
    if (failures.S105.length || failures.S106.length) print(full.out);
  } catch (error) {
    failures.S105.push(`setup: ${error.message}`);
  } finally {
    admin?.close();
    docker(["rm", "--force", "--volumes", container]);
    rmSync(dir, { recursive: true, force: true });
  }
  return report(failures);
}

const isEntry = () => {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (process.argv[1] && isEntry()) process.exitCode = await main();
