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
import { fakeExecutor, localWriteConfig, runMain } from "./server-harness.mjs";
import { call } from "./stack.mjs";

describe("the registration", () => {
  const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
  const projectDir = mkdtempSync(join(tmpdir(), "sql-server-project-"));
  after(() => rmSync(projectDir, { recursive: true, force: true }));
  const DELETE_ONE = { sql: "DELETE FROM orders WHERE id = 1", expectedRows: 1 };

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
    const { created, responses } = await runMain(
      ["--config", fixture("valid-write.json"), "--environment", "local", "--write"],
      [call(1, "write", DELETE_ONE)],
      projectDir,
    );
    assert.deepEqual(
      created.map(({ registration }) => registration.auth.user.env),
      ["SQL_READER_USER", "SQL_WRITER_USER"],
    );
    assert.deepEqual(created[0].executor.calls, []);
    assert.deepEqual(created[1].executor.calls, []);
    assert.equal(responses[0].result.structuredContent.code, "audit-unavailable");
  });

  it("routes a --write registration's write on a local environment to the executor bound to the write principal, never the read one", async () => {
    const { created, responses } = await runMain(
      ["--config", localWriteConfig(), "--environment", "local", "--write"],
      [call(1, "write", DELETE_ONE)],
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
    const { created, responses } = await runMain(
      ["--config", fixture("valid-write.json"), "--environment", "local"],
      [call(1, "write", DELETE_ONE)],
      projectDir,
    );
    assert.equal(created.length, 1);
    assert.equal(responses[0].result.content[0].text.split("\n")[0], WRITE_NOT_OPTED_IN);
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
    const { created, errorText, responses } = await runMain(
      ["--config", fixture("valid-entra.json"), "--environment", "prod"],
      [call(1, "query", { sql: "SELECT 1 AS one" })],
      projectDir,
    );
    assert.match(errorText, /--environment prod is not in the config/);
    const { result } = responses[0];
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
    const { responses } = await runMain(
      ["--config", fixture("valid-entra.json"), "--environment", "shared-dev"],
      [call(1, "list_objects", {})],
      projectDir,
      { createExecutor: () => executor },
    );
    assert.equal(closed, true);
    assert.deepEqual(executor.calls, [{ method: "listObjects", request: { database: "app" } }]);
    assert.equal(responses[0].result.isError, false);
  });
});
