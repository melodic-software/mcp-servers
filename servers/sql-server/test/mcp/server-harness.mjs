import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after } from "node:test";

import { createFakeAuditSink } from "../../src/adapters/audit/fake.mjs";
import { createFakeClock } from "../../src/adapters/clock/fake.mjs";
import { createFakeConfigSource } from "../../src/adapters/config/fake.mjs";
import { parseConfigBytes } from "../../src/adapters/config/file.mjs";
import { bindRegistration } from "../../src/kernel/config/registration.mjs";
import { createConfigGenerations } from "../../src/kernel/session/config-generation.mjs";
import { createServer, main } from "../../src/main.mjs";
import { PROTOCOL_VERSION, serveStdio } from "../../src/mcp/server.mjs";

export const DATABASES = ["app", "reporting"];
export const READER = {
  type: "sql-login",
  user: { env: "SQL_READER_USER" },
  password: { env: "SQL_READER_PASSWORD" },
};
export const WRITER = {
  type: "sql-login",
  user: { env: "SQL_WRITER_USER" },
  password: { env: "SQL_WRITER_PASSWORD" },
};

export function oneEnvironment({ executor, writeExecutor }) {
  const config = {
    environments: {
      local: {
        server: "localhost",
        databases: DATABASES,
        auth: READER,
        ...(writeExecutor ? { write: { auth: WRITER } } : {}),
      },
    },
  };
  const binding = bindRegistration(config, "local", { write: writeExecutor !== undefined });
  return {
    write: writeExecutor !== undefined,
    environments: new Map([
      ["local", { binding, executor, writeExecutor, audit: createFakeAuditSink() }],
    ]),
  };
}

export function fakeExecutor() {
  const calls = [];
  const record = (method) => async (request) => {
    calls.push({ method, request });
    return { rows: [] };
  };
  return {
    calls,
    query: record("query"),
    listObjects: record("listObjects"),
    describeObject: record("describeObject"),
    previewWrite: record("previewWrite"),
    write: async (request) => {
      calls.push({ method: "write", request });
      return { outcome: "committed", rowCount: request.expectedRows };
    },
  };
}

export const settle = () => new Promise((resolve) => setImmediate(resolve));

export const configDirs = [];

after(() => {
  for (const dir of configDirs) rmSync(dir, { recursive: true, force: true });
});

export function localWriteConfig() {
  const dir = mkdtempSync(join(tmpdir(), "sql-server-local-write-"));
  configDirs.push(dir);
  const file = join(dir, "config.json");
  const local = {
    server: "localhost",
    port: 1433,
    local: true,
    expect: { serverName: "LOCAL" },
    databases: ["app"],
    auth: READER,
    write: { auth: WRITER },
  };
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, environments: { local } }));
  return file;
}

function streams() {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on("data", (chunk) => chunks.push(chunk));
  const responses = () =>
    Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  return { input, output, responses };
}

export async function runMain(argv, lines, projectDir, { createExecutor } = {}) {
  const created = [];
  const { input, output, responses } = streams();
  const stderr = new PassThrough();
  let errorText = "";
  stderr.on("data", (chunk) => {
    errorText += chunk;
  });
  const recordExecutor = (registration) => {
    const executor = fakeExecutor();
    created.push({ registration, executor });
    return executor;
  };
  const running = main({
    argv,
    createExecutor: createExecutor ?? recordExecutor,
    input,
    output,
    stderr,
    projectDir,
  });
  input.end(`${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  assert.equal(await running, 0);
  await settle();
  const answers = responses();
  assert.equal(answers.length, lines.length);
  return { created, errorText, responses: answers };
}

export async function serveLines(server, lines) {
  const { input, output, responses } = streams();
  const done = serveStdio(server, { input, output });
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  await done;
  await settle();
  return responses();
}

export const FILE_CONFIG = {
  schemaVersion: 1,
  environments: { alpha: { server: "localhost", databases: DATABASES, auth: READER } },
};

export function fakeFile(config, environments = Object.keys(FILE_CONFIG.environments)) {
  const source = createFakeConfigSource(config);
  const generations = createConfigGenerations({
    source,
    parse: parseConfigBytes,
    launch: { environments, write: false },
    serve: (bound) =>
      new Map([...bound].map(([name, binding]) => [name, { binding, executor: fakeExecutor() }])),
    retire: () => {},
    clock: createFakeClock(),
  });
  return { source, generations, server: createServer({ state: generations }) };
}
export const fromFakeFile = (config) => fakeFile(config).generations;
export const sha256 = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

export function setup({ writeExecutor } = {}) {
  const executor = fakeExecutor();
  const server = createServer({ state: oneEnvironment({ executor, writeExecutor }) });
  let nextId = 1;
  const request = (method, params, { modern = true } = {}) =>
    server.handle({
      jsonrpc: "2.0",
      id: nextId++,
      method,
      params: modern ? { ...params, _meta: modernMeta } : params,
    });
  const call = async (name, args, options) =>
    (await request("tools/call", { name, arguments: args }, options)).result;
  return { executor, server, request, call };
}
