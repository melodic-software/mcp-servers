import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadSkillCatalog } from "@melodic-software/mcp-skills";

const packageFile = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const SCRIPT = packageFile("skills/setup/scripts/check-setup.mjs");

const projectDir = mkdtempSync(join(tmpdir(), "sql-server-setup-project-"));
const outside = mkdtempSync(join(tmpdir(), "sql-server-setup-config-"));
const claudeDir = mkdtempSync(join(tmpdir(), "sql-server-setup-claude-"));
after(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  rmSync(claudeDir, { recursive: true, force: true });
});

const writeConfig = (name, text) => {
  const file = join(outside, name);
  writeFileSync(file, text);
  return file;
};
const setup = (...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: projectDir,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: claudeDir,
      USERPROFILE: claudeDir,
      SQL_READER_USER: "reader",
    },
  });
const check = (...args) => setup("check", ...args);

const DOCS = ["reference/config.md", "reference/azure-sql-database.md"];
const examples = DOCS.flatMap((doc) =>
  [...readFileSync(packageFile(doc), "utf8").matchAll(/```json\n([\s\S]*?)```/g)]
    .map((match) => match[1])
    .filter((text) => text.includes('"schemaVersion"'))
    .map((text, i) => ({ doc, i, text })),
);

describe("check-setup.mjs", () => {
  it("finds a config example in each doc", () => {
    assert.deepEqual([...new Set(examples.map((e) => e.doc))], DOCS);
  });

  for (const { doc, i, text } of examples) {
    it(`passes the config example ${i + 1} in ${doc}`, () => {
      const result = check(
        "--config",
        writeConfig(`example-${i}-${doc.replaceAll("/", "-")}`, text),
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /^PASS {2}config: /m);
      assert.match(result.stdout, /^PASS {2}environment /m);
    });
  }

  it("fails a config with a literal password, without printing it", () => {
    const fixture = readFileSync(packageFile("test/fixtures/literal-password.json"), "utf8");
    const result = check("--config", writeConfig("literal-password.json", fixture));
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^FAIL {2}config: .*literal password/m);
    assert.ok(!result.stdout.includes("not-a-real-secret"));
  });

  it("fails a misplaced limit, naming where it belongs", () => {
    const config = {
      schemaVersion: 1,
      limits: { rowCap: 100 },
      environments: {
        alpha: { server: "localhost", databases: ["app"], auth: { type: "entra-default" } },
      },
    };
    const result = check("--config", writeConfig("misplaced-limit.json", JSON.stringify(config)));
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /^\/limits\/rowCap: unknown property; it belongs under defaults, defaults\.limits or environments\.<name>\.limits$/m,
    );
  });

  it("fails an environment the config does not name", () => {
    const file = writeConfig("valid.json", examples[0].text);
    const result = check("--config", file, "--environment", "missing");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^FAIL {2}environment missing: /m);
  });

  it("names each credential by kind and variable, never by value", () => {
    const fixture = readFileSync(packageFile("test/fixtures/valid-sql-login.json"), "utf8");
    const result = check("--config", writeConfig("sql-login.json", fixture));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
      result.stdout,
      /^INFO {2}secrets local read: user: env SQL_READER_USER, set in this shell/m,
    );
    assert.match(
      result.stdout,
      /^INFO {2}secrets local read: password: env SQL_READER_PASSWORD, not set in this shell/m,
    );
    assert.ok(
      !/\breader\b/.test(result.stdout.replaceAll("read:", "").replaceAll("READER", "")),
      "a variable value reached the output",
    );
  });

  it("describes a command credential by program and argument count", () => {
    const config = {
      schemaVersion: 1,
      environments: {
        alpha: {
          server: "localhost",
          databases: ["app"],
          auth: {
            type: "sql-login",
            user: { env: "SQL_READER_USER" },
            password: { command: ["/opt/helper/fetch", "alpha", "pw"], cacheLastKnownGood: true },
          },
        },
      },
    };
    const result = check("--config", writeConfig("command-secret.json", JSON.stringify(config)));
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
      result.stdout,
      /^INFO {2}secrets alpha read: password: command \/opt\/helper\/fetch with 2 argument\(s\), last-known-good cache requested \(on only when the server has a state dir\)$/m,
    );
  });

  it("offers a registration plan from init that forwards only the names a command ref lists", () => {
    const helper = { command: ["/opt/helper/fetch", "alpha"], allowedEnv: ["FETCH_TOKEN"] };
    const config = {
      schemaVersion: 1,
      environments: {
        alpha: {
          server: "localhost",
          databases: ["app"],
          auth: { type: "sql-login", user: { env: "SQL_READER_USER" }, password: helper },
        },
      },
    };
    const stateDir = mkdtempSync(join(tmpdir(), "sql-server-setup-state-"));
    try {
      const result = setup(
        "init",
        "--config",
        writeConfig("command-ref.json", JSON.stringify(config)),
        "--state-dir",
        stateDir,
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const command = /^bash: (claude mcp add .*)$/m.exec(result.stdout)?.[1];
      assert.ok(command, result.stdout);
      assert.match(result.stdout, /^powershell: claude mcp add /m);
      assert.deepEqual(
        [...command.matchAll(/-e '?([A-Z_]+)=/g)].map((match) => match[1]),
        ["FETCH_TOKEN", "SQL_READER_USER"],
      );
      assert.ok(command.includes("--state-dir"), command);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it("refuses a missing action or --config, or an empty --state-dir, as a usage error", () => {
    assert.equal(setup().status, 2);
    assert.equal(check().status, 2);
    assert.equal(
      check("--config", writeConfig("usage.json", examples[0].text), "--state-dir", "").status,
      2,
    );
  });
});

describe("check-setup.mjs check --effective", () => {
  const config = {
    schemaVersion: 1,
    defaults: {
      limits: { rowCap: 250, requestTimeoutMs: 20_000 },
      connection: { trustServerCertificate: true, caFile: "/etc/ssl/ca-from-defaults.pem" },
      read: { validate: false },
    },
    environments: {
      inherits: {
        server: "localhost",
        local: true,
        expect: { serverName: "DEVBOX2" },
        databases: ["app", "app_*"],
        auth: {
          type: "sql-login",
          user: { env: "SQL_READER_USER" },
          password: { env: "SQL_READER_PASSWORD" },
        },
      },
      overrides: {
        server: "localhost",
        local: true,
        expect: { serverName: "DEVBOX" },
        port: 14330,
        databases: ["app"],
        limits: { rowCap: 5000 },
        connection: { trustServerCertificate: false },
        acceptedClients: ["client-a"],
        audit: { keepText: true },
        auth: {
          type: "sql-login",
          user: { env: "SQL_READER_USER" },
          password: { env: "SQL_READER_PASSWORD" },
        },
        write: {
          mode: "approve",
          maxRows: 40,
          auth: {
            type: "sql-login",
            user: { env: "SQL_WRITER_USER" },
            password: { command: ["/opt/helper/fetch", "argument-that-must-not-print"] },
          },
        },
        scripts: { mode: "approve", maxBytes: 1000, limits: { totalMs: 9000 } },
      },
    },
  };
  const runEffective = () => {
    const result = check(
      "--config",
      writeConfig("effective.json", JSON.stringify(config)),
      "--effective",
    );
    const lines = Object.fromEntries(
      [...result.stdout.matchAll(/^EFFECTIVE {2}(\S+): (.*)$/gm)].map((match) => [
        match[1],
        JSON.parse(match[2]),
      ]),
    );
    return { result, lines };
  };
  let shared;
  const effective = () => {
    shared ??= runEffective();
    return shared;
  };

  it("prints one JSON line per environment after the usual rows", () => {
    const { result, lines } = effective();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(Object.keys(lines), ["inherits", "overrides"]);
    assert.ok(result.stdout.indexOf("EFFECTIVE") > result.stdout.indexOf("PASS  config:"));
  });

  it("shows merged defaults and environment overrides without leaking secrets", () => {
    const { result, lines } = effective();
    const { inherits, overrides } = lines;
    assert.equal(inherits.limits.rowCap, 250);
    assert.equal(inherits.connection.caFile, true);
    assert.equal(overrides.limits.rowCap, 5000);
    assert.equal(overrides.port, 14_330);
    for (const leaked of [
      "argument-that-must-not-print",
      "/opt/helper/fetch",
      "SQL_WRITER_USER",
      "SQL_READER_PASSWORD",
      "/etc/ssl/ca-from-defaults.pem",
    ]) {
      assert.ok(
        !result.stdout
          .split("\n")
          .filter((line) => line.startsWith("EFFECTIVE"))
          .join("\n")
          .includes(leaked),
        `${leaked} reached an EFFECTIVE line`,
      );
    }
  });
});

describe("served skills catalog", () => {
  it("serves all four usage skills and excludes setup", () => {
    const catalog = loadSkillCatalog(packageFile("skills"), {
      logPrefix: "sql-server",
      exclude: ["setup"],
    });
    const names = catalog.skills.map((skill) => skill.frontmatter.name).sort();
    assert.deepEqual(names, ["choose-environment", "query-safely", "run-scripts", "write-rows"]);
  });
});
