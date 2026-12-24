import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after } from "node:test";

import { createFakeClock } from "../../src/adapters/clock/fake.mjs";
import { createFakeConfigSource } from "../../src/adapters/config/fake.mjs";
import { createFakeDriver } from "../../src/adapters/driver/fake.mjs";
import { createTediousExecutor, main } from "../../src/main.mjs";

const projectDir = mkdtempSync(join(tmpdir(), "sql-server-project-"));
export const scratch = mkdtempSync(join(tmpdir(), "sql-server-reload-"));
after(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(scratch, { recursive: true, force: true });
});

export const SENTINEL = "sentinel-hot-reload-password-6c1f";
const ENV = {
  ALPHA_USER: "reader",
  ALPHA_USER_2: "reader-two",
  ALPHA_PASSWORD: SENTINEL,
  ALPHA_WRITE_USER: "writer",
  ALPHA_WRITE_PASSWORD: "writer-password",
  BETA_USER: "beta",
};
export const HELPER = "/opt/secrets/print-secret";
export const READER = {
  type: "sql-login",
  user: { env: "ALPHA_USER" },
  password: { env: "ALPHA_PASSWORD" },
};
const WRITER = {
  type: "sql-login",
  user: { env: "ALPHA_WRITE_USER" },
  password: { env: "ALPHA_WRITE_PASSWORD" },
};
export const ROWS_PAST_THE_CAP = [1, 2, 3, 4, 5].map((n) => ({ n }));

export const base = () => ({
  schemaVersion: 1,
  environments: {
    alpha: {
      server: "alpha-db.example.test",
      port: 1433,
      databases: ["app", "reporting", "sales"],
      auth: structuredClone(READER),
      expect: { serverName: "ALPHA" },
      write: { auth: structuredClone(WRITER), mode: "off" },
      limits: { rowCap: 3, requestTimeoutMs: 20_000, lockTimeoutMs: 1_000 },
    },
    beta: {
      server: "beta-db.example.test",
      databases: ["app"],
      auth: {
        type: "sql-login",
        user: { env: "BETA_USER" },
        password: { command: [HELPER, "beta"] },
      },
    },
  },
});
export const edited = (edit, from = base()) => {
  const copy = structuredClone(from);
  edit(copy);
  return copy;
};
export const dropSales = (c) => (c.environments.alpha.databases = ["app", "reporting"]);

export const widen = (c) => {
  c.environments.alpha.databases.push("shop_*");
  c.environments.alpha.write.mode = "approve";
  c.environments.alpha.limits.requestTimeoutMs = 25_000;
  c.environments.beta.write = { auth: structuredClone(WRITER) };
  c.environments.beta.auth.password.command = [HELPER, "other"];
};
export const WIDENING_KEYS = [
  "/environments/alpha/databases",
  "/environments/alpha/limits/requestTimeoutMs",
  "/environments/alpha/write/mode",
  "/environments/beta/auth/password/command",
  "/environments/beta/write",
];

export const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const NOTES = ["pendingWidening", "configHeld", "configInvalid"];
export const unchanged = (result) => {
  const data = result.isError
    ? { ...result.structuredContent }
    : JSON.parse(result.content[0].text);
  for (const key of NOTES) delete data[key];
  return data;
};
export const dataOf = (result) =>
  result.isError ? result.structuredContent : JSON.parse(result.content[0].text);
export async function refusedAsWidening(s, next, expectedFingerprint, named) {
  const before = s.source.text();
  const refused = await s.call("apply_config", {
    configText: JSON.stringify(next),
    expectedFingerprint,
  });
  assert.equal(refused.structuredContent?.code, "config-widening", refused.content[0].text);
  for (const [pointer, rule] of named)
    assert.ok(
      refused.structuredContent.message.includes(`${pointer} (${rule})`),
      `the refusal names ${pointer} (${rule}): ${refused.structuredContent.message}`,
    );
  assert.equal(s.source.text(), before, "a widening change writes nothing");
  return refused;
}

export function start({
  config = base(),
  source,
  environments = ["alpha", "beta"],
  argv = ["--write"],
  driver = {},
  stateDir,
  clock = createFakeClock(),
  extraEnv = {},
} = {}) {
  const fake = createFakeDriver({
    answer: (sql, { batch }) =>
      batch ? undefined : /FROM few/.test(sql) ? [{ n: 1 }] : ROWS_PAST_THE_CAP,
    ...driver,
  });
  const configSource =
    source ?? createFakeConfigSource(config, { path: join(scratch, "config.json") });
  const counts = { passwordReads: 0 };
  const live = new Set();
  const createExecutor = (binding, options) => {
    const executor = createTediousExecutor(binding, options);
    live.add(executor);
    return {
      ...executor,
      close: async () => {
        live.delete(executor);
        await executor.close();
      },
    };
  };
  const env = new Proxy(
    { ...extraEnv, ...ENV },
    {
      get(target, key) {
        if (key === "ALPHA_PASSWORD" || key === "ALPHA_WRITE_PASSWORD") counts.passwordReads += 1;
        return target[key];
      },
    },
  );
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const lines = [];
  const text = { out: "" };
  stderr.on("data", (chunk) =>
    lines.push(
      ...String(chunk)
        .split("\n")
        .filter((line) => line !== ""),
    ),
  );
  const waiting = new Map();
  let buffer = "";
  output.on("data", (chunk) => {
    text.out += chunk;
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      const message = JSON.parse(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const launch = [
    "--config",
    configSource.path,
    ...environments.flatMap((name) => ["--environment", name]),
    ...argv,
    ...(stateDir ? ["--state-dir", stateDir] : []),
  ];
  const running = main({
    argv: launch,
    configSource: source === undefined ? configSource : undefined,
    createExecutor,
    driver: fake,
    clock,
    env,
    input,
    output,
    stderr,
    projectDir,
    ownerOnly: { protectDirectory: async () => {}, protectFile: async () => {} },
  });
  let id = 0;
  const send = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  return {
    fake,
    clock,
    counts,
    lines,
    text,
    executors: () => live.size,
    source: configSource,
    call: async (name, args = {}) => (await send("tools/call", { name, arguments: args })).result,
    list: async () => (await send("tools/list", {})).result.tools,
    stop: async () => {
      input.end();
      assert.equal(await running, 0);
    },
  };
}

export const reloadLines = (lines) => lines.filter((line) => line.includes("event=config-reload"));
// cant-fail-ok: each reason is the user-facing text an environment-closed refusal names (reference/config.md "Config reload"), so its words are the contract.
export const LIST_REPLACED =
  "a config reload replaced its databases list with one that keeps no database already listed, so removing the old names would leave none";
export const ENVIRONMENTS_REPLACED =
  "a config reload names no environment already served, so removing the old ones would leave none";
export const requests = (fake) =>
  fake.log.filter(({ event }) => event === "request").map(({ sql }) => sql);
