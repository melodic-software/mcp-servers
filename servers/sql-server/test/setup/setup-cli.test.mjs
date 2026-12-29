import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { createRegistrar } from "@melodic-software/harness-registrar";

import { runSetup } from "../../skills/setup/scripts/check-setup.mjs";
import { runRegisterCli } from "../../skills/setup/scripts/register.mjs";

const root = mkdtempSync(join(tmpdir(), "sql-server-setup-cli-"));
after(() => rmSync(root, { recursive: true, force: true }));
const project = join(root, "project");
const auditDir = join(root, "audit");
const statsDir = join(root, "stats");
for (const dir of [project, join(auditDir, "sql-server"), join(statsDir, "sql-server")])
  mkdirSync(dir, { recursive: true });

const configPath = join(root, "config.json");
writeFileSync(
  configPath,
  JSON.stringify({
    schemaVersion: 1,
    audit: { dir: auditDir },
    stats: { dir: statsDir },
    environments: {
      lab: {
        server: "sql.example.test",
        databases: ["app"],
        auth: { type: "sql-login", user: { env: "LAB_USER" }, password: { env: "LAB_PASSWORD" } },
      },
    },
  }),
);

const jsonl = (...records) => `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;

async function setup(...argv) {
  const lines = [];
  const status = await runSetup(argv, {
    out: (line) => lines.push(line),
    err: (line) => lines.push(line),
    env: { HOME: root, USERPROFILE: root },
    projectDir: project,
  });
  return { status, lines };
}

describe("setup command lines", () => {
  it("status counts audit outcomes and stats from the folders the server writes", async () => {
    writeFileSync(
      join(auditDir, "sql-server", "audit-1.jsonl"),
      jsonl(
        { type: "pending" },
        { type: "outcome", outcome: "committed" },
        { type: "outcome", outcome: "committed" },
        null,
      ).concat("not JSON\n"),
    );
    writeFileSync(
      join(statsDir, "sql-server", "stats-1.jsonl"),
      jsonl({ tool: "query", outcome: "ok" }),
    );
    const { status, lines } = await setup("status", "--config", configPath, "--state-dir", root);
    assert.equal(status, 0);
    const byKind = new Map(lines.map((line) => JSON.parse(line)).map((line) => [line.kind, line]));
    assert.deepEqual(byKind.get("audit-outcomes").counts, { committed: 2 });
    assert.deepEqual(byKind.get("stats").counts, { "query ok": 1 });
  });

  it("refuses an action that only names an inherited object property", async () => {
    const { status, lines } = await setup("toString", "--config", configPath);
    assert.equal(status, 2);
    assert.match(lines[0], /^unknown action toString\n/);
  });

  it("refuses an unquoted --wrapper command as a usage error", async () => {
    const { status, lines } = await setup(
      "register",
      ...["--config", configPath, "--harness", "json", "--wrapper", "op", "run", "--"],
    );
    assert.equal(status, 2);
    assert.match(lines[0], /^unexpected argument run; quote a --wrapper command/);
  });

  it("both command lines split one quoted --wrapper value into the same tokens", async () => {
    const shared = ["--config", configPath, "--harness", "json", "--state-dir", root];
    const wrapped = ["--wrapper", "  secret-run --  "];
    const { status, lines } = await setup("register", ...shared, ...wrapped);
    assert.equal(status, 0);
    assert.match(lines.join("\n"), /"secret-run"/);
    const written = [];
    const registered = await runRegisterCli(
      ["register", ...shared, ...wrapped, "--no-env-forward", "--dry-run"],
      { stdout: (text) => written.push(text), projectDir: project },
    );
    assert.equal(registered, 0);
    assert.match(written.join(""), /"secret-run"/);
  });

  it("register explains a command line it cannot run", async () => {
    const run = async (...argv) => {
      const written = { stdout: "", stderr: "" };
      const status = await runRegisterCli(argv, {
        stdout: (text) => {
          written.stdout += text;
        },
        stderr: (text) => {
          written.stderr += text;
        },
        env: { HOME: root, USERPROFILE: root },
        projectDir: project,
      });
      return { status, ...written };
    };
    for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
      const help = await run(...argv);
      assert.deepEqual([help.status, help.stderr], [0, ""]);
      assert.match(help.stdout, /^Usage:\n {2}register\.mjs register /);
    }
    const unknownFlag = await run("register", "--nope");
    assert.equal(unknownFlag.status, 2);
    assert.match(unknownFlag.stderr, /^register: .*--nope[\s\S]*\nUsage:\n/);
    const noConfig = await run("--write");
    assert.equal(noConfig.status, 2);
    assert.match(noConfig.stderr, /^register: --config is required\nUsage:\n/);
    const noEnvironment = await run("--config", configPath, "--environment", "nope");
    assert.deepEqual(
      [noEnvironment.status, noEnvironment.stderr],
      [1, "register: environment nope is not in the config\n"],
    );
    const noFile = await run("register", "--config", join(root, "missing.json"));
    assert.equal(noFile.status, 1);
    assert.match(noFile.stderr, /^register: .*missing\.json/);
  });

  it("register prints the warnings and notes of the applied plan before its output", async () => {
    const written = [];
    const status = await runRegisterCli(
      ["register", "--config", configPath, "--harness", "json", "--state-dir", root],
      {
        stdout: (text) => written.push(["out", text]),
        stderr: (text) => written.push(["err", text]),
        projectDir: project,
        registrar: {
          ...createRegistrar(),
          apply: async () => ({
            plan: { warnings: ["w"], notes: ["n"] },
            output: "added\n",
          }),
        },
      },
    );
    assert.equal(status, 0);
    assert.deepEqual(written, [
      ["err", "WARNING: w\n"],
      ["err", "NOTE: n\n"],
      ["out", "added\n"],
    ]);
  });

  it("refuses an empty --state-dir and a command line without an action or a config", async () => {
    for (const [argv, message] of [
      [["check", "--config", configPath, "--state-dir", ""], "--state-dir is empty"],
      [["check"], "--config is required"],
      [[], "an action is required"],
    ]) {
      const { status, lines } = await setup(...argv);
      assert.equal(status, 2);
      assert.equal(lines[0].split("\n")[0], message);
    }
  });

  it("check describes each environment: its binding, its write block and its project roots", async () => {
    const missingRoot = join(root, "no-such-project");
    const file = join(root, "environments.json");
    const login = (name) => ({
      type: "sql-login",
      user: { env: `${name}_USER` },
      password: { env: `${name}_PASSWORD` },
    });
    writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        audit: { dir: auditDir },
        environments: {
          remote: {
            server: "sql.example.test",
            port: 1444,
            databases: ["app"],
            auth: login("LAB"),
            readMode: "filtered-admin",
            allowedProjectRoots: [project, missingRoot],
          },
          writable: {
            server: "localhost",
            local: true,
            expect: { serverName: "LAB" },
            databases: ["app"],
            auth: login("LAB"),
            write: { auth: login("LABW") },
          },
        },
      }),
    );
    const { lines } = await setup(
      ...["check", "--config", file, "--harness", "json", "--state-dir", root],
    );
    const rows = lines.join("\n").split("\n");
    const about = (pattern) => rows.filter((row) => pattern.test(row));
    assert.deepEqual(about(/ (environment|write|allowedProjectRoots) (remote|writable):/), [
      "PASS  environment remote: sql.example.test:1444, databases app, filtered-admin",
      "WARN  environment remote: filtered-admin on a remote server: the reject list, not the login, keeps reads read-only",
      `WARN  allowedProjectRoots remote: root 2, ${missingRoot}, does not resolve now; the server compares it by its text until it does`,
      "PASS  environment writable: localhost, databases app, read-only-principal",
      "INFO  write writable: write.mode (not set: legacy write block), scripts.mode off, expect serverName LAB",
    ]);
  });

  it("remove passes the registrar only the options that were given", async () => {
    const seen = [];
    const plan = { harness: "json", serverName: "lab", actions: [], warnings: [], notes: [] };
    const registrar = {
      ...createRegistrar(),
      planRemove: async (...args) => {
        seen.push(args);
        return plan;
      },
      remove: async (...args) => {
        seen.push(args);
        return { plan, applied: true };
      },
    };
    const io = { registrar, stdout: () => {}, stderr: () => {} };
    const base = ["remove", "--harness", "json", "--name", "lab"];
    assert.equal(await runRegisterCli(base, io), 0);
    assert.equal(
      await runRegisterCli([...base, "--config-path", "c", "--scope", "user", "--dry-run"], io),
      0,
    );
    assert.deepEqual(seen, [
      ["json", "lab", {}],
      ["json", "lab", { scope: "user", dryRun: true, configPath: "c" }],
    ]);
  });
});
