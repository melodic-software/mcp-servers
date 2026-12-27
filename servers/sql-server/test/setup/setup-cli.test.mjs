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
      ),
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
