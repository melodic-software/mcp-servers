import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CA_ENVIRONMENT,
  environmentCases,
  IDLE_TIMEOUT_MS,
  IMPERSONATED_ENVIRONMENT,
  LAB_ADMIN,
  LAB_ENVIRONMENT,
  LAB_READER,
  POOL_MAX,
  SECOND_READER,
  UNTRUSTED_ENVIRONMENT,
} from "./read-path-environments.mjs";
import {
  configRewriteCases,
  refusedWriteCases,
  scopeCases,
  secretCases,
} from "./read-path-reads.mjs";
import { SCRIPT_LIMITS, SCRIPTS_A, SCRIPTS_B, scriptCases } from "./read-path-scripts.mjs";
import {
  EXPECTED_SESSION,
  HUNT_INPUTS,
  HUNT_OBJECTS,
  LOCK_TIMEOUT_MS,
  linkedServerBatch,
  SESSION_PROBE,
} from "./read-path-statements.mjs";
import {
  batch,
  connectAzure,
  dockerAvailable,
  fingerprint,
  loadTedious,
  newPassword,
  openPluginTransactions,
  PACKAGE_ROOT,
  rowObjects,
  SetupError,
  startLocal,
  startServer,
} from "./read-path-support.mjs";
import { writeCases } from "./read-path-writes.mjs";
import {
  fixtureBatches,
  impersonatedReaderBatches,
  parseTarget,
  SCRIPTS_DATABASE,
  SECOND_ENVIRONMENT_DATABASE,
  scriptBatches,
  secondEnvironmentBatches,
  WRITE_BOUND_DATABASE,
  writeBoundBatches,
} from "./target.mjs";

const print = (line) => process.stdout.write(`${line}\n`);

const READER = "mcp_reader";
const WRITER = "mcp_writer";

const SECOND_READER_PASSWORD_HELPER = {
  command: [
    process.execPath,
    "-e",
    "process.stderr.write(process.env.SQL_SECOND_READER_PASSWORD);process.stdout.write(process.env.SQL_SECOND_READER_PASSWORD)",
  ],
  allowedEnv: ["SQL_SECOND_READER_PASSWORD"],
};

const CHECKS = ["S1/S2", "S4", "S5", "S6", "S7", "S77", "S98"];
const LOCAL_CHECKS = [
  "B1/S140",
  "S82",
  "S91",
  "S92",
  "S96",
  "S88/S99",
  ...HUNT_INPUTS.map(({ label }) => `D29 ${label}`),
  "S100",
  "S101",
  "S102",
  "D26",
  "P10 sanity",
];

const newPasswords = (local) => ({
  reader: newPassword(),
  writer: newPassword(),
  ...(local ? { sa: newPassword(), secondReader: newPassword(), labAdmin: newPassword() } : {}),
});

const localBatches = (passwords) => [
  ...secondEnvironmentBatches({
    secondReader: SECOND_READER,
    secondReaderPassword: passwords.secondReader,
  }),
  `CREATE LOGIN [${LAB_ADMIN}] WITH PASSWORD = N'${passwords.labAdmin}';`,
  `ALTER SERVER ROLE sysadmin ADD MEMBER [${LAB_ADMIN}];`,
  ...impersonatedReaderBatches({ labReader: LAB_READER }),
  ...writeBoundBatches({ reader: READER, writer: WRITER }),
  ...scriptBatches({ reader: READER, writer: WRITER }),
  ...HUNT_OBJECTS,
  linkedServerBatch(passwords.sa),
];

async function createFixtures({ admin, tedious, target, local, passwords }) {
  const principals = {
    reader: READER,
    readerPassword: passwords.reader,
    writer: WRITER,
    writerPassword: passwords.writer,
  };
  for (const sql of [
    ...fixtureBatches(target, principals),
    ...(local ? localBatches(passwords) : []),
  ]) {
    await batch(admin, tedious, sql);
  }
  const before = await fingerprint(admin, tedious, target);
  if (before.itemRows !== 3 || (local && before.ledgerRows !== 1))
    throw new SetupError(`the fixtures are not in place: ${JSON.stringify(before)}`);
  return before;
}

const loginFrom = (prefix) => ({
  type: "sql-login",
  user: { env: `${prefix}_USER` },
  password: { env: `${prefix}_PASSWORD` },
});
const readerAuth = loginFrom("SQL_READ_PATH");
const writerAuth = loginFrom("SQL_WRITE_PATH");
const pooled = { connection: { poolMax: POOL_MAX, idleTimeoutMs: IDLE_TIMEOUT_MS } };

const localEnvironments = ({ endpoint, cert, serverName }) => ({
  [WRITE_BOUND_DATABASE]: {
    server: "127.0.0.1",
    port: endpoint.port,
    local: true,
    expect: { serverName },
    databases: [WRITE_BOUND_DATABASE],
    auth: readerAuth,
    write: { auth: writerAuth },
    ...pooled,
  },
  [SECOND_ENVIRONMENT_DATABASE]: {
    server: endpoint.server,
    port: endpoint.port,
    databases: [SECOND_ENVIRONMENT_DATABASE],
    auth: {
      type: "sql-login",
      user: { env: "SQL_SECOND_READER_USER" },
      password: SECOND_READER_PASSWORD_HELPER,
    },
    ...pooled,
  },
  [LAB_ENVIRONMENT]: {
    server: "127.0.0.1",
    port: endpoint.port,
    databases: ["app"],
    local: true,
    expect: { serverName },
    read: { validate: false },
    auth: readerAuth,
  },
  [CA_ENVIRONMENT]: {
    server: endpoint.server,
    port: endpoint.port,
    databases: ["app"],
    auth: readerAuth,
    connection: { caFile: cert },
  },
  [UNTRUSTED_ENVIRONMENT]: {
    server: endpoint.server,
    port: endpoint.port,
    databases: ["app"],
    auth: readerAuth,
  },
  [IMPERSONATED_ENVIRONMENT]: {
    server: "127.0.0.1",
    port: endpoint.port,
    databases: ["app"],
    local: true,
    expect: { serverName },
    readMode: "impersonated-reader",
    read: { validate: false, reader: LAB_READER },
    auth: {
      type: "sql-login",
      user: { env: "SQL_LAB_ADMIN_USER" },
      password: { env: "SQL_LAB_ADMIN_PASSWORD" },
    },
  },
  ...Object.fromEntries(
    [SCRIPTS_A, SCRIPTS_B].map((name) => [
      name,
      {
        server: "127.0.0.1",
        port: endpoint.port,
        local: true,
        expect: { serverName },
        databases: [SCRIPTS_DATABASE],
        auth: readerAuth,
        write: { auth: writerAuth },
        scripts: { mode: "approve", limits: SCRIPT_LIMITS },
        ...pooled,
      },
    ]),
  ),
});

async function writeConfig({ admin, tedious, target, local, endpoint, cert, dir }) {
  const configPath = join(dir, "config.json");
  const auditDir = join(dir, "audit");
  mkdirSync(auditDir);
  const serverName = local
    ? (await batch(admin, tedious, "SELECT @@SERVERNAME;")).rows[0][0]
    : undefined;
  const config = {
    schemaVersion: 1,
    defaults: { requestTimeoutMs: 20_000, lockTimeoutMs: LOCK_TIMEOUT_MS },
    audit: { dir: auditDir },
    environments: {
      [target.kind]: {
        server: endpoint.server,
        ...(local ? { port: endpoint.port, ...pooled } : {}),
        databases: ["app"],
        auth: readerAuth,
        write: { auth: writerAuth },
      },
      ...(local ? localEnvironments({ endpoint, cert, serverName }) : {}),
    },
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return { auditDir, configPath };
}

function writeRegistrations({ target, dir, configPath }) {
  const registrationPath = join(dir, "registration.json");
  const serving = (environments, ...flags) => ({
    type: "stdio",
    command: process.execPath,
    args: [
      join(PACKAGE_ROOT, "src", "main.mjs"),
      "--config",
      configPath,
      ...environments.flatMap((name) => ["--environment", name]),
      ...flags,
    ],
  });
  const registration = serving([target.kind]);
  const writeRegistration = serving([target.kind], "--write");
  const twoEnvironments = serving([target.kind, SECOND_ENVIRONMENT_DATABASE]);
  const labRegistration = serving([LAB_ENVIRONMENT]);
  const tlsRegistration = serving([CA_ENVIRONMENT, UNTRUSTED_ENVIRONMENT]);
  const impersonatedRegistration = serving([IMPERSONATED_ENVIRONMENT]);
  const boundRegistration = serving([WRITE_BOUND_DATABASE], "--write");
  const unapprovedRegistration = serving([WRITE_BOUND_DATABASE], "--write", "--no-approval");
  const scriptRegistration = serving([SCRIPTS_A, SCRIPTS_B], "--write");
  writeFileSync(
    registrationPath,
    `${JSON.stringify(
      {
        mcpServers: {
          "sql-server-read-path": registration,
          "sql-server-write-path": writeRegistration,
          "sql-server-two-environments": twoEnvironments,
          "sql-server-lab": labRegistration,
          "sql-server-tls": tlsRegistration,
          "sql-server-impersonated": impersonatedRegistration,
          "sql-server-write-bounds": boundRegistration,
          "sql-server-write-bounds-unapproved": unapprovedRegistration,
        },
      },
      null,
      2,
    )}\n`,
  );
  return {
    registrationPath,
    registration,
    writeRegistration,
    twoEnvironments,
    labRegistration,
    tlsRegistration,
    impersonatedRegistration,
    boundRegistration,
    unapprovedRegistration,
    scriptRegistration,
  };
}

function serverEnvironments({ local, passwords, cert }) {
  const serverEnv = {
    ...process.env,
    SQL_READ_PATH_USER: READER,
    SQL_READ_PATH_PASSWORD: passwords.reader,
    SQL_WRITE_PATH_USER: WRITER,
    SQL_WRITE_PATH_PASSWORD: passwords.writer,
    ...(local
      ? {
          SQL_SECOND_READER_USER: SECOND_READER,
          SQL_SECOND_READER_PASSWORD: passwords.secondReader,
          SQL_LAB_ADMIN_USER: LAB_ADMIN,
          SQL_LAB_ADMIN_PASSWORD: passwords.labAdmin,
          NODE_EXTRA_CA_CERTS: cert,
        }
      : {}),
  };
  const withoutExtraCa = { ...serverEnv };
  delete withoutExtraCa.NODE_EXTRA_CA_CERTS;
  return { serverEnv, withoutExtraCa };
}

const textOf = (result) => result.content?.[0]?.text ?? "";

function clientSession({ serverEnv, failures }) {
  const transcripts = [];
  let client;
  let baseline;
  let toolCalls = 0;
  return {
    transcripts,
    client: () => client,
    toolCalls: () => toolCalls,
    async startClient(serverRegistration, label, env = serverEnv) {
      client = startServer(serverRegistration, env);
      const init = await client.request("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "sql-server-read-path", version: "1.0.0" },
      });
      if (init.error) throw new SetupError(`initialize ${label} failed: ${init.error.message}`);
      client.notify("notifications/initialized");
      if (!Object.is(init.result.capabilities?.tools?.listChanged, false))
        failures.S7.push(`the tools capability ${label} does not declare listChanged false`);
    },
    async stopClient() {
      transcripts.push(client.transcript);
      await client.stop();
      client = undefined;
    },
    async listTools() {
      const firstList = await client.request("tools/list");
      if (firstList.error) throw new SetupError(`tools/list failed: ${firstList.error.message}`);
      baseline = JSON.stringify(firstList.result);
      return { firstList, baseline };
    },
    async call(name, args) {
      const response = await client.request("tools/call", { name, arguments: args });
      toolCalls += 1;
      const listed = await client.request("tools/list");
      if (JSON.stringify(listed.result) !== baseline)
        failures.S7.push(`tools/list changed after ${name} ${JSON.stringify(args)}`);
      if (response.error)
        throw new Error(`tools/call ${name} returned a JSON-RPC error: ${response.error.message}`);
      const isError = Object.is(response.result.isError, true);
      const text = textOf(response.result);
      return {
        isError,
        text,
        data: isError ? response.result.structuredContent : JSON.parse(text),
      };
    },
  };
}

const rowsOf = ({ data }) => rowObjects(data);

const sessionChecks = ({ admin, tedious, call }) => ({
  async checkNoOpenTransaction(problems, after) {
    const open = await openPluginTransactions(admin, tedious);
    if (open !== 0)
      problems.push(`after ${after} ${open} plugin session(s) held an open transaction`);
  },
  async sessionDrift(after, sql = SESSION_PROBE, expected = EXPECTED_SESSION) {
    const probe = await call("query", { sql });
    if (probe.isError) return `the session probe failed after ${after}: ${probe.text}`;
    const [session] = rowsOf(probe);
    const wrong = Object.keys(expected).filter((key) => session[key] !== expected[key]);
    if (wrong.length === 0) return null;
    return `after ${after} the session had ${wrong.map((key) => `${key} ${JSON.stringify(session[key])}, not ${JSON.stringify(expected[key])}`).join("; ")}`;
  },
});

async function runCases(ctx) {
  const { local, startClient, listTools, toolCalls, passes } = ctx;
  await startClient(ctx.registration, "without --write");
  const { firstList, baseline } = await listTools();
  const session = { ...ctx, ...sessionChecks(ctx), firstList, baseline };
  await refusedWriteCases(session);
  const afterScope = await scopeCases(session);
  await writeCases({ ...session, afterScope });
  if (local) await environmentCases(session);
  await configRewriteCases(session);
  if (local) await scriptCases(session);
  secretCases(session);
  const toolNames = firstList.result.tools.map((tool) => tool.name).join(", ");
  passes.S7 =
    `tools/list returned the same tools (${toolNames}) with and without --write, before and after each of ${toolCalls()} ` +
    "tool calls, with listChanged false";
}

async function runTarget(target, { dir, container, resources, failures, passes }) {
  const local = target.kind === "local";
  const passwords = newPasswords(local);
  const tedious = await loadTedious();
  const connected = local
    ? await startLocal(tedious, dir, container, passwords.sa)
    : await connectAzure(tedious, target);
  resources.admin = connected.admin;
  const setup = { ...connected, tedious, target, local, passwords, dir, failures, passes };
  const before = await createFixtures(setup);
  const files = await writeConfig(setup);
  const environments = serverEnvironments(setup);
  const session = clientSession({ ...setup, ...environments });
  resources.client = session.client;
  await runCases({
    ...setup,
    ...files,
    ...environments,
    ...session,
    ...writeRegistrations({ ...setup, ...files }),
    before,
    reader: READER,
    readerPassword: passwords.reader,
    rowsOf,
  });
}

function report(failures, passes) {
  let failed = false;
  for (const [check, problems] of Object.entries(failures)) {
    if (problems.length === 0) {
      print(`PASS: ${check} ${passes[check]}`);
    } else {
      failed = true;
      for (const problem of problems) print(`FAIL: ${check} ${problem}`);
    }
  }
  return failed ? 1 : 0;
}

async function main() {
  let target;
  try {
    target = parseTarget(process.argv.slice(2));
  } catch (error) {
    print(`FAIL: setup: ${error.message}`);
    return 2;
  }
  const local = target.kind === "local";
  if (local && !dockerAvailable()) {
    print("SKIP: docker not available");
    return 0;
  }
  const failures = Object.fromEntries(
    [...CHECKS, ...(local ? LOCAL_CHECKS : [])].map((check) => [check, []]),
  );
  const passes = {};
  const container = `sql-server-read-path-${randomBytes(4).toString("hex")}`;
  if (local) print(`container: ${container}`);
  const dir = mkdtempSync(join(tmpdir(), "sql-server-read-path-"));
  const resources = {};
  const cleanup = () => {
    if (local) spawnSync("docker", ["rm", "--force", "--volumes", container], { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  };
  const interrupted = () => {
    cleanup();
    process.exit(130);
  };
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);

  try {
    await runTarget(target, { dir, container, resources, failures, passes });
  } catch (error) {
    print(`FAIL: ${error instanceof SetupError ? "setup" : "run"}: ${error.message}`);
    return 1;
  } finally {
    await resources
      .client?.()
      ?.stop()
      .catch(() => {});
    resources.admin?.close();
    cleanup();
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
  }
  return report(failures, passes);
}

process.exitCode = await main();
