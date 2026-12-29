#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { systemClock } from "../src/adapters/clock/system.mjs";
import { createTediousDriver } from "../src/adapters/driver/tedious.mjs";
import { DEFAULT_LIMITS, IDLE_TIMEOUT_MS, POOL_MAX } from "../src/kernel/config/defaults.mjs";
import { bindAllowList } from "../src/kernel/config/registration.mjs";
import { APP_NAME } from "../src/kernel/session/session.mjs";
import { createServer, createTediousExecutor, main } from "../src/main.mjs";
import {
  BASELINE_APP,
  DB,
  docker,
  freePort,
  Lab,
  now,
  password,
  READER_AUTH,
  READER_USER,
  ROWS,
  registration,
  setup,
  sleep,
  trustingDriver,
  WRITER_APP,
} from "./measure-read-safety-lab.mjs";
import {
  attribution,
  environmentRows,
  killRunning,
  serverProcess,
  topology,
  writeConfig,
} from "./measure-read-safety-topology.mjs";

const print = (line) => process.stdout.write(`${line}\n`);
const progress = (line) => process.stderr.write(`${line}\n`);

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const GIT_REF = /^[A-Za-z0-9][A-Za-z0-9._/~^-]*$/;
const ENVIRONMENT_NAMES = ["alpha", "beta", "gamma", "delta"];
const HINTS = Object.freeze({ maxDop: 1, maxGrantPercent: 5 });
const ARM_CALLS = 50;
const ARM_BLOCK = 10;
const MICRO_CALLS = 20_000;
const DEFAULT_IMAGE = "mcr.microsoft.com/mssql/server:2025-CU10-ubuntu-24.04";
const DEFAULT_DOC = join(PACKAGE_ROOT, "reference", "read-safety-measurement.md");
const START =
  "<!-- BEGIN GENERATED: measure-read-safety-results. Run node servers/sql-server/scripts/measure-read-safety.mjs -->";
const END = "<!-- END GENERATED: measure-read-safety-results -->";
const RETIRED = [
  "<!-- measure-read-safety:results:start -->",
  "<!-- measure-read-safety:results:end -->",
];

const SCAN = "SELECT MAX(LEN(payload)) AS longest FROM dbo.items;";

const hasMarkers = (text) => text.includes(START) && text.includes(END);

async function failureOf(fn) {
  try {
    await fn();
  } catch (error) {
    return error;
  }
}

function prepareOldArm(root, ref) {
  progress(`extracting ${ref} into ${root}`);
  const top = execFileSync("git", ["-C", PACKAGE_ROOT, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
  }).trim();
  const commit = execFileSync("git", ["-C", top, "rev-parse", "--verify", `${ref}^{commit}`], {
    encoding: "utf8",
  }).trim();
  const archive = execFileSync("git", ["-C", top, "archive", commit], {
    maxBuffer: 256 * 1024 * 1024,
  });
  execFileSync("tar", ["-x", "-f", "-", "-C", root], {
    input: archive,
    stdio: ["pipe", "ignore", "pipe"],
  });
  runNpm(root, ["ci"]);
  runNpm(root, ["run", "build"]);
}

function runNpm(cwd, args) {
  // npm is a .cmd shim on Windows: https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows
  const windows = process.platform === "win32";
  execFileSync(windows ? `npm ${args.join(" ")}` : "npm", windows ? [] : args, {
    cwd,
    shell: windows,
    timeout: 600_000,
    stdio: ["ignore", 2, "inherit"],
  });
}

async function loadOldArm(root) {
  const src = join(root, "servers", "sql-server", "src");
  const load = (path) => import(pathToFileURL(join(src, ...path.split("/"))).href);
  const [main, registration] = await Promise.all([
    load("main.mjs"),
    load("kernel/config/registration.mjs"),
  ]);
  return {
    createTediousExecutor: main.createTediousExecutor,
    createServer: main.createServer,
    bindAllowList: registration.bindAllowList,
  };
}

function assertResultsMarkers(docPath) {
  const doc = readFileSync(docPath, "utf8");
  if (hasMarkers(doc)) return;
  const retired = RETIRED.filter((marker) => doc.includes(marker));
  if (retired.length > 0) {
    throw new Error(
      `${docPath} carries the retired results markers ${retired.join(" and ")}; replace them with ${START} and ${END}`,
    );
  }
  throw new Error(`${docPath} has no results markers`);
}

function measureOptions() {
  const { values } = parseArgs({
    options: {
      image: { type: "string", default: DEFAULT_IMAGE },
      doc: { type: "string", default: DEFAULT_DOC },
      runs: { type: "string", default: "3" },
      "old-ref": { type: "string" },
      "old-root": { type: "string" },
    },
  });
  const docPath = resolve(values.doc);
  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1)
    throw new Error("--runs takes a whole number of at least 1");
  assertResultsMarkers(docPath);
  const oldRef = values["old-ref"];
  if (oldRef === undefined || !GIT_REF.test(oldRef)) {
    throw new Error(
      "--old-ref is required: the commit whose server the per-call overhead row compares against, such as the one before the per-environment pools",
    );
  }
  return { image: values.image, docPath, runs, oldRef, oldRoot: values["old-root"] };
}

function writeResults(docPath, lines) {
  const current = readFileSync(docPath, "utf8");
  if (!hasMarkers(current)) throw new Error(`${docPath} lost its results markers during the run`);
  const updated =
    current.slice(0, current.indexOf(START)) +
    `${START}\n${lines.join("\n")}\n${END}` +
    current.slice(current.indexOf(END) + END.length);
  writeFileSync(docPath, updated);
}

async function measure() {
  const { image, docPath, runs, oldRef, oldRoot: givenOldRoot } = measureOptions();

  const name = `sql-server-measure-${randomBytes(4).toString("hex")}`;
  const work = mkdtempSync(join(tmpdir(), "sql-server-measure-"));
  const ownsOldRoot = givenOldRoot === undefined;
  const oldRoot = ownsOldRoot
    ? mkdtempSync(join(tmpdir(), "sql-server-measure-old-"))
    : resolve(givenOldRoot);
  let started = false;
  const cleanup = () => {
    if (started) {
      try {
        docker(["rm", "-f", name]);
      } catch {}
      started = false;
    }
    rmSync(work, { recursive: true, force: true });
    if (ownsOldRoot) rmSync(oldRoot, { recursive: true, force: true });
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      cleanup();
      process.exit(130);
    });
  }

  try {
    if (ownsOldRoot) prepareOldArm(oldRoot, oldRef);
    const old = { ...(await loadOldArm(oldRoot)), ref: oldRef };
    const sa = password();
    const reader = password();
    const port = await freePort();
    print(`container: ${name}`);
    progress(`starting ${name} from ${image} on 127.0.0.1:${port}`);
    started = true;
    docker(
      [
        "run",
        "-d",
        "--name",
        name,
        "--memory",
        "2g",
        "-e",
        "ACCEPT_EULA=Y",
        "-e",
        "MSSQL_SA_PASSWORD",
        "-e",
        "MSSQL_MEMORY_LIMIT_MB=1536",
        "-p",
        `127.0.0.1:${port}:1433`,
        image,
      ],
      { ...process.env, MSSQL_SA_PASSWORD: sa },
    );
    const digest = docker(["image", "inspect", "--format", "{{index .RepoDigests 0}}", image]);
    const lab = await Lab.open({ port, sa, reader });
    const lines = await runAll(lab, { image, digest, port, reader, work, runs, old });
    await lab.close();

    writeResults(docPath, lines);
    print(lines.join("\n"));
    progress(`wrote the results to ${docPath}`);
    return 0;
  } catch (error) {
    progress(`measure-read-safety: ${error.stack ?? error}`);
    return 1;
  } finally {
    cleanup();
  }
}

async function executorFor(lab, limits, options = {}) {
  return createTediousExecutor(registration(lab, limits), {
    driver: await trustingDriver(),
    env: { MEASURE_SQL_USER: READER_USER, MEASURE_SQL_PASSWORD: lab.reader },
    ...options,
  });
}

const outcome = (error) => {
  if (!error) return "returned";
  if (error.number === 1222 || error.code === "lock-timeout") return "lock timeout (error 1222)";
  if (/request timeout/.test(error.message)) return "request timeout";
  if (error.code === "ECANCEL") return "cancelled";
  return `error: ${String(error.message).split("\n")[0]}`;
};

async function blockedRead(lab, limits, holdMs) {
  const release = await lab.holdRowLock();
  const stopSampler = lab.sampler([APP_NAME]);
  const releaser = setTimeout(release, holdMs);
  const executor = await executorFor(lab, limits);
  const began = now();
  const error = await failureOf(() => executor.query({ database: DB, sql: SCAN }));
  const blockedMs = Math.round(now() - began);
  clearTimeout(releaser);
  await release();
  const open = await lab.openTransactions(APP_NAME);
  await executor.close();
  const sample = await stopSampler();
  return { blockedMs, outcome: outcome(error), lockWaits: sample.lockWaits, open };
}

async function keptOpenAfterCancel(lab, xactAbort) {
  const release = await lab.holdRowLock();
  const connection = await lab.connectReader();
  const cancel = setTimeout(() => connection.cancel(), 2_000);
  const began = now();
  const error = await failureOf(() =>
    lab.run(connection, `SET XACT_ABORT ${xactAbort ? "ON" : "OFF"}; BEGIN TRAN; ${SCAN}`),
  );
  const blockedMs = Math.round(now() - began);
  clearTimeout(cancel);
  await release();
  const open = await lab.openTransactions(BASELINE_APP);
  connection.close();
  return { blockedMs, outcome: outcome(error), open };
}

async function openedTransaction(lab, viaExecutor) {
  const sql = "BEGIN TRAN; SELECT TOP (1) id FROM dbo.items;";
  if (!viaExecutor) {
    const connection = await lab.connectReader();
    const error = await failureOf(() => lab.run(connection, sql));
    const open = await lab.openTransactions(BASELINE_APP);
    connection.close();
    await lab.openTransactions(BASELINE_APP);
    return { outcome: outcome(error), open };
  }
  const executor = await executorFor(lab, DEFAULT_LIMITS);
  const error = await failureOf(() => executor.query({ database: DB, sql }));
  const open = await lab.openTransactions(APP_NAME);
  await executor.close();
  return { outcome: outcome(error), open };
}

async function writerWaitUnder(lab, level, holdMs) {
  const reader = await lab.connectReader();
  await lab.run(
    reader,
    `SET TRANSACTION ISOLATION LEVEL ${level}; BEGIN TRAN; SELECT COUNT(*) FROM dbo.items WHERE id <= 1000;`,
  );
  const writer = await lab.connect({ appName: WRITER_APP, database: DB });
  let committed;
  const commit = setTimeout(() => {
    committed = lab.run(reader, "COMMIT;");
  }, holdMs);
  const began = now();
  await lab.run(
    writer,
    `SET LOCK_TIMEOUT -1; UPDATE dbo.items SET payload = payload + N'' WHERE id = 500;`,
  );
  const waitedMs = Math.round(now() - began);
  clearTimeout(commit);
  await (committed ?? lab.run(reader, "COMMIT;"));
  reader.close();
  writer.close();
  return waitedMs;
}

async function cappedRead(lab, rowCap) {
  const executor = await executorFor(lab, { ...DEFAULT_LIMITS, requestTimeoutMs: 600_000, rowCap });
  const began = now();
  const result = await executor.query({
    database: DB,
    sql: "SELECT id, payload FROM dbo.items ORDER BY id;",
  });
  const ms = Math.round(now() - began);
  const open = await lab.openTransactions(APP_NAME);
  await executor.close();
  return { ms, rows: result.rowCount, truncated: result.truncated, open };
}

async function guardOverhead(lab) {
  const executor = await executorFor(lab, DEFAULT_LIMITS);
  const raw = await lab.connectReader();
  const time = async (fn, n = 50) => {
    await fn();
    const began = now();
    for (let i = 0; i < n; i += 1) await fn();
    return (now() - began) / n;
  };
  const viaExecutor = await time(() => executor.query({ database: DB, sql: "SELECT 1 AS one;" }));
  const viaRaw = await time(() => lab.run(raw, "SELECT 1 AS one;"));
  await executor.close();
  raw.close();
  return { viaExecutor: viaExecutor.toFixed(2), viaRaw: viaRaw.toFixed(2) };
}

const SHOWPLAN = "http://schemas.microsoft.com/sqlserver/2004/07/showplan";
const GRANT_SAMPLE = `SELECT g.session_id, g.dop, g.requested_memory_kb, g.granted_memory_kb, g.required_memory_kb, g.ideal_memory_kb,
    p.max_memory_kb,
    x.query_plan.value('declare namespace sp="${SHOWPLAN}"; (//sp:MemoryGrantInfo/@MaxQueryMemory)[1]', 'bigint')
  FROM sys.dm_exec_query_memory_grants AS g
  JOIN sys.dm_exec_sessions AS s ON s.session_id = g.session_id
  LEFT JOIN sys.dm_resource_governor_resource_pools AS p ON p.pool_id = g.pool_id
  OUTER APPLY sys.dm_exec_query_statistics_xml(g.session_id) AS x
  WHERE s.program_name = N'${APP_NAME}';`;

const grantQuery = (
  alias,
) => `SELECT COUNT(*) AS ${alias} FROM (SELECT ROW_NUMBER() OVER (ORDER BY a.payload DESC, a.id, v.n) AS rn
  FROM dbo.items AS a CROSS JOIN (VALUES (1), (2), (3), (4)) AS v(n)) AS x WHERE x.rn % 2 = 0;`;

const grantCap = (poolMaxKb) => Math.ceil((HINTS.maxGrantPercent / 100) * poolMaxKb);

async function grantsDuring(lab, { work, reader }, { limits, sql }) {
  const { cwd, config } = writeConfig(lab, work, ["local"], limits);
  const connection = await lab.connect({ appName: "measure-grants" });
  const samples = [];
  let stop = false;
  const sampling = (async () => {
    while (!stop) {
      samples.push(...(await lab.run(connection, GRANT_SAMPLE)));
      await sleep(20);
    }
  })().catch((error) => error);
  const children = [];
  try {
    await serverProcess({ config, cwd, reader, calls: 1, sql, children });
  } finally {
    killRunning(children);
    stop = true;
  }
  const failure = await sampling;
  connection.close();
  if (failure) throw failure;
  const n = (value) => (value === null || value === undefined ? null : Number(value));
  return samples.map(([, dop, requested, granted, required, ideal, poolMaxKb, maxQueryMemory]) => ({
    dop: n(dop),
    requested: n(requested),
    granted: n(granted),
    required: n(required),
    ideal: n(ideal),
    poolMaxKb: n(poolMaxKb),
    maxQueryMemory: n(maxQueryMemory),
  }));
}

function grantRow(run, arm, samples) {
  const max = (key) => (samples.length === 0 ? null : Math.max(...samples.map((s) => s[key] ?? 0)));
  const poolMaxKb = max("poolMaxKb");
  const maxQueryMemory = samples.find((s) => s.maxQueryMemory !== null)?.maxQueryMemory ?? null;
  return {
    run,
    arm,
    samples: samples.length,
    dop: max("dop"),
    requested: max("requested"),
    granted: max("granted"),
    required: max("required"),
    ideal: max("ideal"),
    poolMaxKb,
    cap: poolMaxKb === null ? null : grantCap(poolMaxKb),
    maxQueryMemory,
  };
}

const withinHints = (s) =>
  s.dop <= HINTS.maxDop && s.requested <= Math.max(s.required, grantCap(s.poolMaxKb));
const pastHints = (s) => s.dop > 1 && s.requested > grantCap(s.poolMaxKb);

const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;

const localConfig = (port) => ({
  schemaVersion: 1,
  environments: {
    local: { server: "127.0.0.1", port, databases: [DB], auth: READER_AUTH },
  },
});

const localServer = (create, binding, executor) =>
  create({
    state: { write: false, environments: new Map([["local", { binding, executor }]]) },
    clock: systemClock,
  });

async function overheadArms(lab, old) {
  const sql = "SELECT 1 AS one;";
  const driver = await trustingDriver();
  const env = { MEASURE_SQL_USER: READER_USER, MEASURE_SQL_PASSWORD: lab.reader };
  const oldExecutor = old.createTediousExecutor(registration(lab, DEFAULT_LIMITS), { driver, env });
  const binding = bindAllowList(localConfig(lab.port), ["local"]).get("local");
  const newExecutor = createTediousExecutor(binding, { driver, env });
  const server = localServer(createServer, binding, newExecutor);
  let id = 0;
  const arms = {
    old: async () => {
      await oldExecutor.query({ database: DB, sql });
    },
    new: async () => {
      id += 1;
      const response = await server.handle({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "query", arguments: { sql } },
      });
      if (response.error || response.result?.isError)
        throw new Error(
          `the new arm's call failed: ${JSON.stringify(response.error ?? response.result.content)}`,
        );
    },
  };
  await arms.old();
  await arms.new();
  return {
    async run(index) {
      const elapsed = { old: [], new: [] };
      for (let block = 0; block < ARM_CALLS / ARM_BLOCK; block += 1) {
        const order = (block + index) % 2 === 0 ? ["old", "new"] : ["new", "old"];
        for (const arm of order) {
          for (let i = 0; i < ARM_BLOCK; i += 1) {
            const began = now();
            await arms[arm]();
            elapsed[arm].push(now() - began);
          }
        }
      }
      return { old: mean(elapsed.old), new: mean(elapsed.new) };
    },
    async close() {
      await oldExecutor.close();
      await newExecutor.close();
    },
  };
}

async function microbenchmark(old) {
  const config = localConfig(1433);
  const executor = {
    query: async () => ({ columns: ["one"], rows: [[1]], rowCount: 1, truncated: false }),
  };
  const serverOf = (create, bind) => {
    const binding = bind(config, ["local"]).get("local");
    return localServer(create, binding, executor);
  };
  const servers = {
    old: serverOf(old.createServer, old.bindAllowList),
    new: serverOf(createServer, bindAllowList),
  };
  const message = (id) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "query", arguments: { sql: "SELECT 1 AS one;" } },
  });
  const time = async (server) => {
    for (let i = 0; i < 1_000; i += 1) await server.handle(message(i));
    const began = now();
    for (let i = 0; i < MICRO_CALLS; i += 1) {
      const response = await server.handle(message(i));
      if (response.result?.isError)
        throw new Error(`a microbenchmark call failed: ${JSON.stringify(response.result.content)}`);
    }
    return ((now() - began) * 1_000) / MICRO_CALLS;
  };
  const results = { old: [], new: [] };
  for (let round = 0; round < 4; round += 1) {
    for (const arm of round % 2 === 0 ? ["old", "new"] : ["new", "old"])
      results[arm].push(await time(servers[arm]));
  }
  return { old: mean(results.old), new: mean(results.new), rounds: results };
}

function reportSection() {
  const out = [];
  return { out, row: (...cells) => out.push(`| ${cells.join(" | ")} |`) };
}

function runLines({ image, digest }, env) {
  const { out } = reportSection();
  const date = new Date().toISOString().slice(0, 10);
  out.push(`Run on ${date} by \`scripts/measure-read-safety.mjs\` against \`${image}\``);
  out.push(
    `(\`${digest.split("@")[1] ?? digest}\`), SQL Server ${env.version}, in a container capped at 2 GB.`,
  );
  out.push(`Database \`${DB}\`: ${ROWS} rows; READ_COMMITTED_SNAPSHOT ${env.rcsi ? "on" : "off"},`);
  out.push(
    `accelerated database recovery ${env.adr ? "on" : "off"}, optimized locking ${env.optimized ? "on" : "off"}.`,
  );
  out.push(`Reads run as \`${READER_USER}\`, a member of \`db_datareader\` only.`);
  return out;
}

async function readControlLines(lab) {
  const { out, row } = reportSection();
  const NO_TIMEOUT = 600_000;
  const HOLD = 8_000;

  progress("read controls under a held row lock");
  out.push("", `### Read controls while a writer holds a row lock for ${HOLD} ms`, "");
  row(
    "Reader",
    "Lock timeout (ms)",
    "Request timeout (ms)",
    "Outcome",
    "Blocked (ms)",
    "Lock-wait samples",
    "Open transactions after",
  );
  row("---", "---", "---", "---", "---", "---", "---");
  const none = await blockedRead(
    lab,
    { ...DEFAULT_LIMITS, lockTimeoutMs: -1, requestTimeoutMs: NO_TIMEOUT },
    HOLD,
  );
  row(
    "executor, no lock or request timeout",
    "-1",
    "none",
    none.outcome,
    none.blockedMs,
    none.lockWaits,
    none.open,
  );
  for (const lockTimeoutMs of [500, 1_000, 2_000, 5_000]) {
    const r = await blockedRead(
      lab,
      { ...DEFAULT_LIMITS, lockTimeoutMs, requestTimeoutMs: NO_TIMEOUT },
      HOLD,
    );
    row(
      "executor, lock timeout only",
      lockTimeoutMs,
      "none",
      r.outcome,
      r.blockedMs,
      r.lockWaits,
      r.open,
    );
  }
  for (const requestTimeoutMs of [1_000, 3_000]) {
    const r = await blockedRead(
      lab,
      { ...DEFAULT_LIMITS, lockTimeoutMs: -1, requestTimeoutMs },
      HOLD,
    );
    row(
      "executor, request timeout only",
      "-1",
      requestTimeoutMs,
      r.outcome,
      r.blockedMs,
      r.lockWaits,
      r.open,
    );
  }
  for (const xactAbort of [false, true]) {
    const r = await keptOpenAfterCancel(lab, xactAbort);
    row(
      `raw session in BEGIN TRAN, XACT_ABORT ${xactAbort ? "ON" : "OFF"}, cancelled at 2000 ms, kept open`,
      "-1",
      "2000 (client cancel)",
      r.outcome,
      r.blockedMs,
      "-",
      r.open,
    );
  }
  return out;
}

async function openedTransactionLines(lab) {
  const { out, row } = reportSection();
  progress("transaction left open by the statement");
  out.push("", "### A statement that opens a transaction (sent past the reject list)", "");
  row("Reader", "Outcome", "Open transactions after");
  row("---", "---", "---");
  const rawOpen = await openedTransaction(lab, false);
  row("raw session, connection kept", rawOpen.outcome, rawOpen.open);
  const execOpen = await openedTransaction(lab, true);
  row(
    "executor (statement fails with error 266, connection discarded)",
    execOpen.outcome,
    execOpen.open,
  );
  return out;
}

async function isolationLines(lab) {
  const { out, row } = reportSection();
  progress("isolation");
  out.push("", "### Pinned isolation: writer wait on a reader transaction held 3000 ms", "");
  row("Reader isolation", "Writer waited (ms)");
  row("---", "---");
  for (const level of ["READ COMMITTED", "REPEATABLE READ", "SERIALIZABLE"])
    row(level, await writerWaitUnder(lab, level, 3_000));
  return out;
}

async function rowCapLines(lab) {
  const { out, row } = reportSection();
  progress("row cap");
  out.push("", `### Row cap: \`SELECT id, payload\` over ${ROWS} rows, no contention`, "");
  row("Row cap", "Rows returned", "Truncated", "Call (ms)", "Open transactions after");
  row("---", "---", "---", "---", "---");
  for (const rowCap of [100, 1_000, 10_000, ROWS + 1]) {
    const r = await cappedRead(lab, rowCap);
    row(rowCap > ROWS ? "none" : rowCap, r.rows, r.truncated, r.ms, r.open);
  }

  const overhead = await guardOverhead(lab);
  out.push(
    "",
    `Guard overhead: a \`SELECT 1\` averages ${overhead.viaExecutor} ms through the executor (guard batch, statement,`,
  );
  out.push(
    `\`@@TRANCOUNT\` check) and ${overhead.viaRaw} ms on a raw session, over 50 calls on a pooled connection.`,
  );
  return out;
}

async function forcedTimeoutLines(lab) {
  const { out } = reportSection();
  progress("forced timeouts at the shipped defaults");
  const d = DEFAULT_LIMITS;
  out.push(
    "",
    `### Forced timeouts at the shipped defaults (request ${d.requestTimeoutMs} ms, lock ${d.lockTimeoutMs} ms, row cap ${d.rowCap})`,
    "",
  );
  const lockForced = await blockedRead(lab, d, d.lockTimeoutMs + 5_000);
  out.push(
    `- Writer holds a row lock ${d.lockTimeoutMs + 5_000} ms: ${lockForced.outcome} after ${lockForced.blockedMs} ms; open transactions after timeout: ${lockForced.open}`,
  );
  const slow = await executorFor(lab, d);
  const began = now();
  const slowError = await failureOf(() =>
    slow.query({
      database: DB,
      sql: "SELECT COUNT_BIG(*) AS n FROM dbo.items AS a CROSS JOIN dbo.items AS b WHERE (a.id + b.id) % 7 = 0;",
    }),
  );
  const slowMs = Math.round(now() - began);
  const slowOpen = await lab.openTransactions(APP_NAME);
  await slow.close();
  out.push(
    `- A cross join that runs past the request timeout: ${outcome(slowError)} after ${slowMs} ms; open transactions after timeout: ${slowOpen}`,
  );
  return out;
}

async function topologyLines(lab, ctx, runs) {
  const { out, row } = reportSection();
  progress("process topology");
  out.push(
    "",
    `### Process topology: N stdio server processes, 4 concurrent \`query\` calls each, pool max ${POOL_MAX}, idle close ${IDLE_TIMEOUT_MS} ms`,
    "",
  );
  out.push(
    `A writer updates one random row in autocommit every 20 ms throughout. The whole table ran ${runs} times.`,
    "",
  );
  row(
    "Run",
    "Processes",
    "Calls",
    "Peak agent sessions",
    "Call median (ms)",
    "Call max (ms)",
    "Wall (ms)",
    "Writer max (ms)",
    "Open transactions after",
  );
  row("---", "---", "---", "---", "---", "---", "---", "---", "---");
  const results = [];
  const shared = [];
  for (let run = 1; run <= runs; run += 1) {
    for (const processes of [1, 2, 4, 8]) {
      progress(`topology run ${run}, ${processes} processes`);
      const t = { run, ...(await topology(lab, ctx, { processes })) };
      results.push(t);
      row(
        t.run,
        t.processes,
        t.calls,
        t.peakSessions,
        t.medianMs,
        t.maxMs,
        t.wallMs,
        t.writerMaxMs,
        t.open,
      );
    }
    for (const k of [1, 2, 4]) {
      progress(`topology run ${run}, one process serving ${k} environments`);
      shared.push({
        run,
        ...(await topology(lab, ctx, {
          processes: 1,
          environments: ENVIRONMENT_NAMES.slice(0, k),
        })),
      });
    }
  }
  out.push(...attribution(results, runs));
  out.push(...environmentRows(shared, results, runs));
  return out;
}

async function runAll(lab, { image, digest, reader, work, runs, old }) {
  const env = await setup(lab);
  const ctx = { work, reader };
  const out = [
    ...runLines({ image, digest }, env),
    ...(await readControlLines(lab)),
    ...(await openedTransactionLines(lab)),
    ...(await isolationLines(lab)),
    ...(await rowCapLines(lab)),
    ...(await forcedTimeoutLines(lab)),
    ...(await topologyLines(lab, ctx, runs)),
  ];

  progress("query hints");
  out.push(...(await hintRows(lab, ctx, runs)));

  progress("per-call overhead, old and new");
  out.push(...(await overheadRows(lab, old, runs)));
  return out;
}

async function hintRows(lab, ctx, runs) {
  const out = [
    "",
    `### Query hints: \`maxDop\` ${HINTS.maxDop} and \`maxGrantPercent\` ${HINTS.maxGrantPercent} against a without-hints baseline`,
    "",
  ];
  out.push(
    "Each call runs a parallel sort through a server process; `sys.dm_exec_query_memory_grants` is sampled every 20 ms while it runs.",
  );
  out.push(
    "Each arm and run sends its own statement text, so memory-grant and DOP feedback on one cannot shrink another. Cap is",
  );
  out.push(
    "ceil(maxGrantPercent / 100 x the resource pool's `max_memory_kb`); `MaxQueryMemory` is read from the in-flight plan.",
    "",
  );
  out.push(
    "| Run | Arm | Samples | Max dop | Max requested (KB) | Required (KB) | Ideal (KB) | Max granted (KB) | Pool max_memory_kb | Cap (KB) | MaxQueryMemory (KB) |",
  );
  out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const hinted = [];
  const baseline = [];
  for (let run = 1; run <= runs; run += 1) {
    const plain = await grantsDuring(lab, ctx, { sql: grantQuery(`baseline_rows_${run}`) });
    const capped = await grantsDuring(lab, ctx, {
      limits: HINTS,
      sql: grantQuery(`hinted_rows_${run}`),
    });
    baseline.push(...plain);
    hinted.push(...capped);
    for (const r of [grantRow(run, "baseline", plain), grantRow(run, "hinted", capped)]) {
      const cell = (value) => (value === null ? "none" : value);
      out.push(
        `| ${r.run} | ${r.arm} | ${r.samples} | ${cell(r.dop)} | ${cell(r.requested)} | ${cell(r.required)} | ${cell(r.ideal)} | ` +
          `${cell(r.granted)} | ${cell(r.poolMaxKb)} | ${cell(r.cap)} | ${r.maxQueryMemory === null ? "absent" : r.maxQueryMemory} |`,
      );
    }
  }
  const hintedHold = hinted.length > 0 && hinted.every(withinHints);
  const baselinePast = baseline.some(pastHints);
  out.push(
    "",
    hintedHold && baselinePast
      ? `Hints check: PASS. All ${hinted.length} hinted samples had dop at most ${HINTS.maxDop} and requested_memory_kb at most max(required_memory_kb, cap); the baseline reached dop above 1 with requested_memory_kb above the cap.`
      : `Hints check: FAIL. Hinted samples within the hints: ${hinted.filter(withinHints).length} of ${hinted.length}; baseline samples past the cap at dop above 1: ${baseline.filter(pastHints).length} of ${baseline.length}.`,
  );
  return out;
}

async function overheadRows(lab, old, runs) {
  const out = [
    "",
    "### Per-call overhead: `SELECT 1` through the old executor and through the new server",
    "",
  ];
  out.push(
    `Old arm: the executor at ${old.ref}, extracted with git archive into a temporary directory with its own dependencies.`,
  );
  out.push(
    `New arm: this tree's server handling \`tools/call\` in process. ${ARM_CALLS} calls per arm per run on one pooled connection each, in`,
  );
  out.push(
    `alternating blocks of ${ARM_BLOCK}. The microbenchmark row runs each tree's \`tools/call\` path over an executor with no I/O, ${MICRO_CALLS} calls a round.`,
    "",
  );
  out.push("| Run | Old (ms per call) | New (ms per call) | New minus old (ms) |");
  out.push("| --- | --- | --- | --- |");
  const arms = await overheadArms(lab, old);
  const means = [];
  try {
    for (let run = 1; run <= runs; run += 1) {
      const m = await arms.run(run);
      means.push(m);
      out.push(
        `| ${run} | ${m.old.toFixed(3)} | ${m.new.toFixed(3)} | ${(m.new - m.old).toFixed(3)} |`,
      );
    }
  } finally {
    await arms.close();
  }
  const micro = await microbenchmark(old);
  progress(
    `microbenchmark (us per call): old ${micro.rounds.old.map((v) => v.toFixed(2)).join(", ")}; new ${micro.rounds.new.map((v) => v.toFixed(2)).join(", ")}`,
  );
  out.push(
    `| microbenchmark (us per call, no I/O) | ${micro.old.toFixed(2)} | ${micro.new.toFixed(2)} | ${(micro.new - micro.old).toFixed(2)} |`,
  );
  const olds = means.map((m) => m.old);
  const difference = mean(means.map((m) => m.new)) - mean(olds);
  const spread = Math.max(...olds) - Math.min(...olds);
  out.push(
    "",
    `Overhead comparison over ${runs} runs (reported, not gated; the gate is a quiet-host rerun): new mean minus old mean ` +
      `${difference.toFixed(3)} ms; largest difference between two old-arm runs ${spread.toFixed(3)} ms (${difference <= spread ? "within" : "above"} it).`,
  );
  return out;
}

if (process.argv[2] === "--serve") {
  const tedious = await trustingDriver();
  process.exitCode = await main({
    argv: process.argv.slice(3),
    driver: createTediousDriver({ load: () => tedious }),
  });
} else {
  process.exitCode = await measure();
}
