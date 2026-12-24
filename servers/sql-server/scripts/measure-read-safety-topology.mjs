import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_LIMITS, POOL_MAX } from "../src/kernel/config/defaults.mjs";
import { APP_NAME } from "../src/kernel/session/session.mjs";
import {
  DB,
  now,
  READER_AUTH,
  READER_USER,
  ROWS,
  sleep,
  WRITER_APP,
} from "./measure-read-safety-lab.mjs";

const MEASURE_SCRIPT = fileURLToPath(new URL("./measure-read-safety.mjs", import.meta.url));

export function serverProcess({
  config,
  cwd,
  reader,
  calls,
  sql,
  children,
  environments = ["local"],
}) {
  const launch = environments.flatMap((environment) => ["--environment", environment]);
  const child = spawn(
    process.execPath,
    [MEASURE_SCRIPT, "--serve", "--config", config, ...launch],
    {
      cwd,
      env: { ...process.env, MEASURE_SQL_USER: READER_USER, MEASURE_SQL_PASSWORD: reader },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const pending = new Map();
  let buffer = "";
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
    }
  });
  const exited = new Promise((done) => child.once("exit", done));
  const send = (id, method, params) =>
    new Promise((done) => {
      pending.set(id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return (async () => {
    await send(0, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "measure", version: "1" },
    });
    const targets = environments.flatMap((environment) =>
      Array.from({ length: calls }, () => environment),
    );
    const latencies = await Promise.all(
      targets.map(async (environment, i) => {
        const began = now();
        const args = environments.length > 1 ? { sql, environment } : { sql };
        const response = await send(i + 1, "tools/call", { name: "query", arguments: args });
        if (response.error || response.result?.isError) {
          throw new Error(
            `a query call failed: ${JSON.stringify(response.error ?? response.result.content)} ${stderr}`,
          );
        }
        return now() - began;
      }),
    );
    child.stdin.end();
    await exited;
    return latencies;
  })();
}

export function writeConfig(lab, work, environments, limits) {
  const cwd = join(work, "cwd");
  const configDir = join(work, "config");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  const config = join(configDir, "config.json");
  const entry = {
    server: "127.0.0.1",
    port: lab.port,
    databases: [DB],
    auth: READER_AUTH,
    ...(limits ? { limits } : {}),
  };
  writeFileSync(
    config,
    JSON.stringify({
      schemaVersion: 1,
      environments: Object.fromEntries(environments.map((environment) => [environment, entry])),
    }),
  );
  return { cwd, config };
}

export async function topology(lab, { work, reader }, { processes, environments = ["local"] }) {
  const { cwd, config } = writeConfig(lab, work, environments);
  const sql =
    "SELECT COUNT_BIG(*) AS n FROM dbo.items AS a CROSS JOIN (SELECT TOP (40) id FROM dbo.items) AS b WHERE (a.id + b.id) % 7 = 0;";

  const writer = await lab.connect({ appName: WRITER_APP, database: DB });
  let writing = true;
  const writes = [];
  let writerError;
  const writerLoop = (async () => {
    while (writing) {
      const began = now();
      await lab.run(
        writer,
        `UPDATE dbo.items SET payload = payload + N'' WHERE id = ${randomInt(1, ROWS + 1)};`,
      );
      writes.push(now() - began);
      await sleep(20);
    }
  })().catch((error) => {
    writerError = error;
  });
  const stopSampler = lab.sampler([APP_NAME, WRITER_APP], 50);
  const children = [];
  const began = now();
  let latencies;
  let wallMs;
  let sample;
  try {
    latencies = (
      await Promise.all(
        Array.from({ length: processes }, () =>
          serverProcess({ config, cwd, reader, calls: 4, sql, children, environments }),
        ),
      )
    ).flat();
    wallMs = Math.round(now() - began);
  } finally {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill();
    writing = false;
    sample = await stopSampler();
    await writerLoop;
    writer.close();
  }
  if (writerError) throw writerError;
  latencies.sort((a, b) => a - b);
  return {
    processes,
    environments: environments.length,
    calls: latencies.length,
    peakSessions: sample.sessions,
    pairs: sample.pairs,
    tableLocks: sample.tableLocks,
    open: await lab.openTransactions(APP_NAME),
    medianMs: Math.round(latencies[Math.floor(latencies.length / 2)]),
    maxMs: Math.round(latencies.at(-1)),
    wallMs,
    writerMaxMs: Math.round(Math.max(...writes)),
  };
}

export function environmentRows(shared, separate, runs) {
  const d = DEFAULT_LIMITS;
  const out = [
    "",
    `### One process serving K environments, 4 concurrent \`query\` calls each, pool max ${POOL_MAX} per environment`,
    "",
  ];
  out.push(
    "The same writer runs throughout. Each environment has its own pool; the rows ran in the same runs as the table above.",
    "",
  );
  out.push(
    "| Run | Environments (K) | Calls | Peak agent sessions | K x pool max | Call median (ms) | Call max (ms) | Wall (ms) | Writer max (ms) | Open transactions after |",
  );
  out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const t of shared) {
    out.push(
      `| ${t.run} | ${t.environments} | ${t.calls} | ${t.peakSessions} | ${t.environments * POOL_MAX} | ${t.medianMs} | ${t.maxMs} | ${t.wallMs} | ${t.writerMaxMs} | ${t.open} |`,
    );
  }
  const lockTimeouts = shared
    .flatMap((t) => t.pairs)
    .filter((p) => p.waiter === "agent" && p.wait === "lock" && p.longestMs >= d.lockTimeoutMs);
  const wrongPeak = shared.filter((t) => t.peakSessions !== t.environments * POOL_MAX);
  const open = Math.max(0, ...shared.map((t) => t.open));
  out.push(
    "",
    lockTimeouts.length === 0 && wrongPeak.length === 0 && open === 0
      ? `K-environment check: PASS. Every run's peak agent sessions equal K x pool max, no agent lock wait reached the lock timeout (${d.lockTimeoutMs} ms), every call returned within the request timeout (${d.requestTimeoutMs} ms), and no transaction was left open.`
      : `K-environment check: FAIL. ${wrongPeak.length} row(s) with peak sessions other than K x pool max, ${lockTimeouts.length} agent lock wait(s) at the lock timeout, ${open} open transaction(s).`,
  );
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const verdicts = [1, 2, 4].map((k) => {
    const kMedian = median(shared.filter((t) => t.environments === k).map((t) => t.writerMaxMs));
    const processMax = Math.max(
      ...separate.filter((t) => t.processes === k).map((t) => t.writerMaxMs),
    );
    return { k, kMedian, processMax, holds: kMedian <= processMax };
  });
  out.push(
    "",
    `Writer comparison over ${runs} runs (reported, not gated; the gate is a quiet-host rerun): ` +
      verdicts
        .map(
          (v) =>
            `K=${v.k} median writer max ${v.kMedian} ms against ${v.k} separate processes' largest ${v.processMax} ms (${v.holds ? "holds" : "exceeds"})`,
        )
        .join("; ") +
      ".",
  );
  return out;
}

export function attribution(results, runs) {
  const out = ["", "### Waiting tasks in the topology runs, by waiter and blocker", ""];
  out.push(
    `Sampled every 50 ms from \`sys.dm_os_waiting_tasks\`, for the agent sessions and the writer. A task counts when its`,
  );
  out.push(
    "`blocking_session_id` is set and not 0. Longest wait is the largest `wait_duration_ms` a sample saw, so it can",
  );
  out.push(
    "trail the true wait by up to one sampling interval. Blocker waiting says whether the blocker was itself waiting on",
  );
  out.push(
    "another session at that sample: a request queued behind a waiting one names it as blocker, so such a wait is",
  );
  out.push(
    "not counted as caused by the blocker. A negative `blocking_session_id` (an owner SQL Server cannot name) and a",
  );
  out.push(
    "session's own parallel tasks are classed apart, not as blocking by another session.",
    "",
  );
  const rows = results.flatMap((t) =>
    t.pairs.map((p) => ({ run: t.run, processes: t.processes, ...p })),
  );
  if (rows.length === 0) {
    out.push("No task of an agent session or the writer waited on another task in any run.");
  } else {
    out.push(
      "| Run | Processes | Waiter | Blocker | Blocker waiting | Wait class | Wait types | Peak waiting tasks | Longest wait (ms) |",
    );
    out.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const r of rows) {
      out.push(
        `| ${r.run} | ${r.processes} | ${r.waiter} | ${r.blocker} | ${r.blockerWaiting} | ${r.wait} | ${r.types.join(", ")} | ${r.peak} | ${r.longestMs} |`,
      );
    }
  }

  const max = (values) => Math.max(0, ...values);
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
  const writerMax = max(results.map((t) => t.writerMaxMs));
  const tableLocks = max(results.map((t) => t.tableLocks));
  const agentCaused = rows.filter((r) => r.blocker === "agent" && r.blockerWaiting === "no");
  const onAgent = rows.filter((r) => r.blocker === "agent");
  const agentCausedMs = max(agentCaused.map((r) => r.longestMs));
  const onAgentMs = max(onAgent.map((r) => r.longestMs));
  const writerOnAgentMs = max(onAgent.filter((r) => r.waiter === "writer").map((r) => r.longestMs));
  const writerOnHeadMs = max(
    agentCaused.filter((r) => r.waiter === "writer").map((r) => r.longestMs),
  );
  const agentLockMs = max(
    rows.filter((r) => r.waiter === "agent" && r.wait === "lock").map((r) => r.longestMs),
  );
  const open = max(results.map((t) => t.open));
  const d = DEFAULT_LIMITS;
  out.push(
    "",
    `Worst case over ${runs} runs: writer max ${writerMax} ms; longest wait the writer spent on an agent session`,
  );
  out.push(
    `${writerOnAgentMs} ms (${writerOnHeadMs} ms on one not itself waiting); longest wait any session spent on an agent`,
  );
  out.push(
    `session ${onAgentMs} ms (${agentCausedMs} ms on one not itself waiting); longest agent lock wait ${agentLockMs} ms; open`,
  );
  out.push(
    `transactions after a topology run ${open}; table-level locks an agent session held at once`,
  );
  const counts = [...new Set(results.map((t) => t.processes))];
  const medians = counts.map(
    (n) => `${n}: ${median(results.filter((t) => t.processes === n).map((t) => t.writerMaxMs))} ms`,
  );
  out.push(
    `${tableLocks}. Median over the runs of the writer's slowest update, by process count: ${medians.join(", ")}.`,
  );
  out.push(`${runs} runs show the worst case; they support no estimate of run-to-run spread.`);
  out.push(
    "",
    open === 0
      ? `Topology check: PASS. No agent lock wait reached the lock timeout (${d.lockTimeoutMs} ms), every call returned within the request timeout (${d.requestTimeoutMs} ms), and no transaction was left open. How long anyone waited is the worst-case line above.`
      : `Topology check: FAIL. ${open} transaction(s) left open after a topology run.`,
  );
  return out;
}
