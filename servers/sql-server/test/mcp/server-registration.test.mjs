import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../src/adapters/config/file.mjs";
import { ConfigError } from "../../src/kernel/config/model.mjs";
import { bindRegistration } from "../../src/kernel/config/registration.mjs";
import { WRITE_NOT_OPTED_IN } from "../../src/kernel/policy/refusals.mjs";
import { main } from "../../src/main.mjs";
import { parseRegistrationArgs, UsageError } from "../../src/mcp/launch-args.mjs";
import { fakeExecutor, localWriteConfig, runMain, settle } from "./server-harness.mjs";

describe("the registration", () => {
  const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  const projectDir = mkdtempSync(join(tmpdir(), "sql-server-project-"));
  after(() => rmSync(projectDir, { recursive: true, force: true }));

  it("reads --config and one --environment as an allow-list of one", () => {
    assert.deepEqual(
      parseRegistrationArgs(["--config", "/etc/sql.json", "--environment", "local"]),
      {
        configPath: "/etc/sql.json",
        environments: ["local"],
        write: false,
      },
    );
  });

  it("reads a repeated --environment as the allow-list, in launch order, and refuses a name given twice", () => {
    assert.deepEqual(
      parseRegistrationArgs(["--config", "c", "--environment", "beta", "--environment", "alpha"])
        .environments,
      ["beta", "alpha"],
    );
    assert.throws(
      () => parseRegistrationArgs(["--config", "c", "--environment", "a", "--environment", "a"]),
      (e) => e instanceof UsageError && /--environment a is given more than once/.test(e.message),
    );
  });

  it("reads --write as the opt-in to writes", () => {
    assert.equal(
      parseRegistrationArgs(["--config", "/etc/sql.json", "--environment", "local", "--write"])
        .write,
      true,
    );
    assert.throws(
      () => parseRegistrationArgs(["--config", "a", "--environment", "b", "--write=yes"]),
      UsageError,
    );
  });

  it("reads --state-dir as an absolute directory, and refuses a relative or empty one", () => {
    const state = join(tmpdir(), "sql-server-state");
    assert.equal(
      parseRegistrationArgs(["--config", "c", "--environment", "a", "--state-dir", state]).stateDir,
      state,
    );
    assert.equal(
      Object.hasOwn(parseRegistrationArgs(["--config", "c", "--environment", "a"]), "stateDir"),
      false,
    );
    for (const value of ["state", "./state", ""]) {
      assert.throws(
        () => parseRegistrationArgs(["--config", "c", "--environment", "a", "--state-dir", value]),
        (e) => e instanceof UsageError && /--state-dir must be an absolute path/.test(e.message),
      );
    }
  });

  it("reads --project-dir as an absolute directory, and refuses a relative or empty one", () => {
    const proj = join(tmpdir(), "sql-server-proj");
    assert.equal(
      parseRegistrationArgs(["--config", "c", "--environment", "a", "--project-dir", proj])
        .projectDir,
      proj,
    );
    for (const value of ["proj", "./proj", ""]) {
      assert.throws(
        () =>
          parseRegistrationArgs(["--config", "c", "--environment", "a", "--project-dir", value]),
        (e) => e instanceof UsageError && /--project-dir must be an absolute path/.test(e.message),
      );
    }
  });

  it("binds the write principal only with --write", () => {
    const config = loadConfig(fixture("valid-write.json"), { projectDir });
    assert.equal(bindRegistration(config, "local").write, undefined);
    const registration = bindRegistration(config, "local", { write: true });
    assert.deepEqual(registration.write.auth.user, { env: "SQL_WRITER_USER" });
    assert.deepEqual(registration.auth.user, { env: "SQL_READER_USER" });
  });

  it("refuses --write on an environment with no write principal, or one that reuses the read principal", () => {
    const config = loadConfig(fixture("valid-write.json"), { projectDir });
    assert.throws(
      () => bindRegistration(config, "read-only", { write: true }),
      (e) => e instanceof ConfigError && /--write needs a write principal/.test(e.message),
    );
    assert.throws(
      () => bindRegistration(config, "same-principal", { write: true }),
      (e) => e instanceof ConfigError && /must be a separate login/.test(e.message),
    );
  });

  it("gives a --write registration a second executor bound to the write principal; a write to it without local true or an audit directory refuses before reaching it", async () => {
    const created = [];
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (chunk) => chunks.push(chunk));
    const running = main({
      argv: ["--config", fixture("valid-write.json"), "--environment", "local", "--write"],
      createExecutor: (registration) => {
        const executor = fakeExecutor();
        created.push({ registration, executor });
        return executor;
      },
      input,
      output,
      projectDir,
    });
    const params = {
      name: "write",
      arguments: { sql: "DELETE FROM orders WHERE id = 1", expectedRows: 1 },
    };
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`);
    assert.equal(await running, 0);
    assert.deepEqual(
      created.map(({ registration }) => registration.auth.user.env),
      ["SQL_READER_USER", "SQL_WRITER_USER"],
    );
    assert.deepEqual(created[0].executor.calls, []);
    assert.deepEqual(created[1].executor.calls, []);
    const [response] = Buffer.concat(chunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(response.result.structuredContent.code, "audit-unavailable");
  });

  it("routes a --write registration's write on a local environment to the executor bound to the write principal, never the read one", async () => {
    const params = {
      name: "write",
      arguments: { sql: "DELETE FROM orders WHERE id = 1", expectedRows: 1 },
    };
    const { created, responses } = await runMain(
      ["--config", localWriteConfig(), "--environment", "local", "--write"],
      [{ jsonrpc: "2.0", id: 1, method: "tools/call", params }],
      projectDir,
    );
    assert.deepEqual(
      created.map(({ registration }) => registration.auth.user.env),
      ["SQL_READER_USER", "SQL_WRITER_USER"],
    );
    assert.deepEqual(created[0].executor.calls, []);
    assert.equal(created[1].executor.calls.length, 1);
    assert.equal(created[1].executor.calls[0].method, "write");
    assert.equal(
      created[1].executor.calls[0].request.sql,
      "DELETE TOP (2) FROM orders WHERE id = 1\n;",
    );
    assert.equal(JSON.parse(responses[0].result.content[0].text).outcome, "committed");
  });

  it("gives a registration without --write no write executor, so its write tool refuses", async () => {
    const created = [];
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (chunk) => chunks.push(chunk));
    const running = main({
      argv: ["--config", fixture("valid-write.json"), "--environment", "local"],
      createExecutor: (registration) => {
        created.push(registration);
        return fakeExecutor();
      },
      input,
      output,
      projectDir,
    });
    const params = {
      name: "write",
      arguments: { sql: "DELETE FROM orders WHERE id = 1", expectedRows: 1 },
    };
    input.end(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })}\n`);
    assert.equal(await running, 0);
    await settle();
    assert.equal(created.length, 1);
    assert.equal(
      JSON.parse(Buffer.concat(chunks).toString("utf8")).result.content[0].text.split("\n")[0],
      WRITE_NOT_OPTED_IN,
    );
  });

  it("refuses a missing --environment and any other argument", () => {
    assert.throws(
      () => parseRegistrationArgs(["--config", "/etc/sql.json"]),
      (e) => e instanceof UsageError && /--environment is required/.test(e.message),
    );
    assert.throws(
      () => parseRegistrationArgs(["--config", "a", "--environment", "b", "--server", "c"]),
      UsageError,
    );
    assert.throws(
      () => parseRegistrationArgs(["--config", "a", "--environment", "b", "extra"]),
      UsageError,
    );
  });

  it("binds one environment, its database allow-list and its limits", () => {
    const registration = bindRegistration(
      loadConfig(fixture("valid-entra.json"), { projectDir }),
      "shared-dev",
    );
    assert.deepEqual(registration.databases, ["app"]);
    assert.equal(registration.server, "example-dev.database.windows.net");
    assert.equal(registration.limits.rowCap, 200);
  });

  it("refuses an environment the config does not name", () => {
    const config = loadConfig(fixture("valid-entra.json"), { projectDir });
    assert.throws(
      () => bindRegistration(config, "prod"),
      (e) => e instanceof ConfigError && /it names: shared-dev/.test(e.message),
    );
  });

  it("serves no environment when the registration cannot bind, naming the reason on stderr and in every call, with no executor", async () => {
    const stderr = new PassThrough();
    let text = "";
    stderr.on("data", (chunk) => {
      text += chunk;
    });
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (chunk) => chunks.push(chunk));
    const created = [];
    const running = main({
      argv: ["--config", fixture("valid-entra.json"), "--environment", "prod"],
      createExecutor: (registration) => created.push(registration),
      input,
      output,
      stderr,
      projectDir,
    });
    input.end(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "query", arguments: { sql: "SELECT 1 AS one" } } })}\n`,
    );
    assert.equal(await running, 0);
    await settle();
    assert.match(text, /--environment prod is not in the config/);
    const { result } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.code, "config-invalid");
    assert.match(
      result.content[0].text,
      /valid-entra\.json is not in force: --environment prod is not in the config/,
    );
    assert.deepEqual(created, []);
  });

  it("exits 2 on a usage error: a missing --config or --environment", async () => {
    for (const argv of [
      ["--environment", "local"],
      ["--config", fixture("valid-entra.json")],
      [
        "--config",
        fixture("valid-entra.json"),
        "--environment",
        "shared-dev",
        "--data-dir",
        "relative",
      ],
    ]) {
      const stderr = new PassThrough();
      assert.equal(await main({ argv, stderr, projectDir }), 2);
    }
  });

  it("serves the bound allow-list over stdio and closes the executor when input ends", async () => {
    const executor = fakeExecutor();
    let closed = false;
    executor.close = async () => {
      closed = true;
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on("data", (chunk) => chunks.push(chunk));
    const running = main({
      argv: ["--config", fixture("valid-entra.json"), "--environment", "shared-dev"],
      createExecutor: () => executor,
      input,
      output,
      projectDir,
    });
    input.end(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_objects", arguments: {} } })}\n`,
    );
    assert.equal(await running, 0);
    await settle();
    assert.equal(closed, true);
    assert.deepEqual(executor.calls, [{ method: "listObjects", request: { database: "app" } }]);
    assert.equal(JSON.parse(Buffer.concat(chunks).toString("utf8")).result.isError, false);
  });
});
