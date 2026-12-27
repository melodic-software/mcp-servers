import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  claudeConfigFile,
  createRegistrar,
  RegistrarError,
} from "@melodic-software/harness-registrar";

import { domainProtectedPaths, runSetup } from "../../skills/setup/scripts/check-setup.mjs";
import { registrationDescriptor } from "../../skills/setup/scripts/launch-command.mjs";
import { createFakeClock } from "../../src/adapters/clock/fake.mjs";
import { createFakeConfigSource } from "../../src/adapters/config/fake.mjs";
import { loadConfig, parseConfigBytes, writeReloadState } from "../../src/adapters/config/file.mjs";
import { DEFAULT_ENTRY_PATH } from "../../src/descriptor.mjs";
import { createConfigGenerations } from "../../src/kernel/session/config-generation.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CHECK_SETUP = join(PACKAGE_ROOT, "skills", "setup", "scripts", "check-setup.mjs");
const root = mkdtempSync(join(tmpdir(), "sql-server-setup-actions-"));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const freshDir = (label) => {
  made += 1;
  const dir = join(root, `${label}-${made}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const treeDigest = (dir) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((path) =>
      statSync(join(dir, path)).isDirectory() ? `${path}/` : `${path} ${sha(join(dir, path))}`,
    );

const READER = {
  type: "sql-login",
  user: { env: "SQL_READER_USER" },
  password: { env: "SQL_READER_PASSWORD" },
};
const environment = (server = "localhost") => ({ server, databases: ["app"], auth: READER });

function sandbox(config = { schemaVersion: 1, environments: { alpha: environment() } }) {
  const base = freshDir("box");
  const dirs = Object.fromEntries(
    ["project", "config", "state", "home"].map((name) => [name, join(base, name)]),
  );
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  const configPath = join(dirs.config, "sql-server.json");
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: dirs.home,
    USERPROFILE: dirs.home,
    SQL_READER_USER: "reader-name",
  };
  const execCalls = [];
  let inspectError;
  let storedUserEntry;
  let hardeningCovered = false;
  const virtualConfigFile = join(dirs.home, "harness-config.json");

  const baseRegistrar = createRegistrar({
    ports: {
      exec: {
        async exec(command, args) {
          execCalls.push({ command, args });
          return { exitCode: 0, stdout: `Added ${command}`, stderr: "" };
        },
      },
      fs: {
        async readFile() {
          return undefined;
        },
        async writeFileAtomic() {},
        async removePath() {
          return true;
        },
      },
      env: { homedir: () => dirs.home },
    },
  });
  const baseClaude = baseRegistrar.getAdapter("claude-code");
  const inspectableAdapter = {
    ...baseClaude,
    async inspectRegistrations({ name }) {
      if (inspectError !== undefined) {
        throw new RegistrarError("INVALID_CONFIG_FILE", inspectError);
      }
      const entries =
        storedUserEntry === undefined
          ? []
          : [
              {
                scope: "user",
                where: `user scope in ${virtualConfigFile}`,
                name: "sql-server",
                entry: storedUserEntry,
              },
            ];
      const byScope =
        name === "sql-server" && storedUserEntry !== undefined ? { user: storedUserEntry } : {};
      return { configFile: virtualConfigFile, entries, byScope };
    },
    async auditHardening({ paths }) {
      return paths.map(({ kind, path }) =>
        hardeningCovered
          ? { status: "PASS", item: `deny-set ${kind}`, detail: `${path} is covered` }
          : { status: "WARN", item: `deny-set ${kind}`, detail: `${path} is uncovered` },
      );
    },
  };
  const registrar = createRegistrar({
    ports: {
      exec: {
        async exec(command, args) {
          execCalls.push({ command, args });
          return { exitCode: 0, stdout: `Added ${command}`, stderr: "" };
        },
      },
      fs: {
        async readFile() {
          return undefined;
        },
        async writeFileAtomic() {},
        async removePath() {
          return true;
        },
      },
      env: { homedir: () => dirs.home },
    },
    adapters: [inspectableAdapter],
  });
  const deps = { registrar };
  const run = async (...argv) => {
    const out = [];
    const err = [];
    const status = await runSetup([...argv, "--config", configPath, "--state-dir", dirs.state], {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env,
      projectDir: dirs.project,
      deps,
    });
    return { status, stdout: out.join("\n"), stderr: err.join("\n") };
  };
  const register = (environments = ["alpha"]) => {
    const { descriptor } = registrationDescriptor({
      envNames: ["SQL_READER_USER", "SQL_READER_PASSWORD"],
      nodePath: process.execPath,
      entryPath: DEFAULT_ENTRY_PATH,
      configPath,
      stateDir: dirs.state,
      environments,
    });
    storedUserEntry = {
      type: "stdio",
      command: descriptor.transport.command,
      args: [...descriptor.transport.args],
      env: descriptor.transport.env,
    };
  };
  const restore = (place) => {
    register();
    const wrapped = place(storedUserEntry);
    storedUserEntry = wrapped.mcpServers?.["sql-server"];
  };
  const failInspection = (message) => {
    inspectError = message;
  };
  const setHardeningCovered = (covered) => {
    hardeningCovered = covered;
  };
  return {
    dirs,
    configPath,
    env,
    execCalls,
    deps,
    run,
    register,
    restore,
    failInspection,
    setHardeningCovered,
  };
}

const BETA = environment("127.0.0.1");
function writeProposed(box) {
  const proposed = join(box.dirs.config, "proposed.json");
  writeFileSync(
    proposed,
    JSON.stringify({ schemaVersion: 1, environments: { alpha: environment(), beta: BETA } }),
  );
  return proposed;
}
const addBeta = (box, ...flags) =>
  box.run("add-environment", "beta", "--entry", JSON.stringify(BETA), ...flags);
const digests = ({ dirs }) => [dirs.config, dirs.state, dirs.home].map((dir) => treeDigest(dir));

function publishReloadState(stateDir, [first, ...changes]) {
  const source = createFakeConfigSource(first);
  let published;
  const generations = createConfigGenerations({
    source,
    parse: parseConfigBytes,
    launch: { environments: Object.keys(first.environments), write: false },
    serve: (bound) => new Map([...bound].map(([name, binding]) => [name, { binding }])),
    retire: () => {},
    clock: createFakeClock(),
    publish: (state) => {
      published = state;
      writeReloadState(stateDir, state);
    },
  });
  for (const config of changes) {
    source.set(config);
    generations.current();
  }
  generations.close();
  return published;
}
const PROD = { schemaVersion: 1, environments: { prod: environment() } };
const PROD_REPLACED = {
  schemaVersion: 1,
  environments: { prod: { ...environment(), databases: ["other"] } },
};

const ACTIONS = [
  "init",
  "register",
  "add-environment",
  "edit-environment",
  "remove-environment",
  "check",
  "status",
  "diff",
  "apply",
  "rollback",
  "resolve-pending",
];

describe("the setup CLI lists its actions", () => {
  it("prints every action under --help", async () => {
    const out = [];
    assert.equal(await runSetup(["--help"], { out: (l) => out.push(l) }), 0);
    for (const action of ACTIONS) {
      assert.match(out.join("\n"), new RegExp(`^ {2}${action} `, "m"));
    }
  });

  it("names only real actions in the skill argument-hint, leading with check", () => {
    const hint =
      /^argument-hint: "(.*)"$/m.exec(
        readFileSync(join(PACKAGE_ROOT, "skills", "setup", "SKILL.md"), "utf8"),
      )?.[1] ?? "";
    const listed = /^\[([^\]]+)\]/.exec(hint)?.[1].split("|") ?? [];
    const named = listed.filter((item) => item !== "…");
    assert.equal(named[0], "check", hint);
    assert.deepEqual(
      named.filter((item) => !ACTIONS.includes(item)),
      [],
      hint,
    );
    assert.ok(hint.length <= 100);
  });
});

describe("diff, apply, check and status change nothing", () => {
  it("leaves config, state dir and claude config byte-identical", async () => {
    const box = sandbox();
    box.register();
    const proposed = writeProposed(box);
    const unchanged = join(box.dirs.config, "unchanged.json");
    writeFileSync(unchanged, readFileSync(box.configPath));
    const before = digests(box);
    const diff = await box.run("diff", "--proposed", proposed);
    assert.equal(diff.status, 0, diff.stderr);
    assert.match(diff.stdout, /^widening \/environments\/beta added/m);
    const widening = await box.run("apply", "--proposed", proposed);
    assert.match(
      widening.stdout,
      /^This change widens the config, so apply_config refuses it; edit .+ by hand/,
    );
    const apply = await box.run("apply", "--proposed", unchanged);
    assert.equal(JSON.parse(apply.stdout).expectedFingerprint, `sha256:${sha(box.configPath)}`);
    await box.run("check");
    await box.run("status");
    assert.deepEqual(digests(box), before);
    assert.equal(box.execCalls.length, 0);
  });

  it("reports a missing entry script as a FAIL", async () => {
    const box = sandbox();
    box.restore((entry) => ({
      mcpServers: {
        "sql-server": { ...entry, args: ["/nonexistent/main.mjs", ...entry.args.slice(1)] },
      },
    }));
    const check = await box.run("check");
    assert.equal(check.status, 1);
    assert.match(check.stdout, /^FAIL {2}registration sql-server server: .*main\.mjs is missing/m);
  });

  it("FAILs a registered node that is not an absolute path and never runs it", async () => {
    const box = sandbox();
    box.restore((entry) => ({ mcpServers: { "sql-server": { ...entry, command: "node" } } }));
    const ran = [];
    box.deps.run = (file) => {
      ran.push(file);
      return { status: 0, stdout: "v24.0.0\n", stderr: "" };
    };
    const check = await box.run("check");
    assert.equal(check.status, 1);
    assert.match(check.stdout, /^FAIL {2}node: node that sql-server runs is not an absolute path/m);
    assert.deepEqual(ran, []);
  });

  it("check and status report reload-state pending widening and closed environments", async () => {
    const box = sandbox();
    const state = publishReloadState(box.dirs.state, [PROD, PROD_REPLACED]);
    assert.deepEqual([state.pending, state.closed], [["/environments/prod/databases"], ["prod"]]);
    const check = await box.run("check");
    assert.match(
      check.stdout,
      /^WARN {2}pending widening: \/environments\/prod\/databases held .*\bprod\b closed/m,
    );
    const status = await box.run("status");
    const line = status.stdout
      .split("\n")
      .map((text) => JSON.parse(text))
      .find(({ kind }) => kind === "pending-widening");
    assert.deepEqual(line, {
      kind: "pending-widening",
      keys: ["/environments/prod/databases"],
      closed: ["prod"],
    });
  });

  it("check reports a corrupt harness registration config as a FAIL row instead of crashing", async () => {
    const box = sandbox();
    const badPath = join(box.dirs.home, "broken-harness.json");
    box.failInspection(`${badPath} does not parse as JSON`);
    const check = await box.run("check");
    assert.equal(check.status, 1, check.stderr);
    assert.ok(
      check.stdout
        .split("\n")
        .includes(`FAIL  registration sql-server: ${badPath} does not parse as JSON`),
      check.stdout,
    );
    assert.match(check.stdout, /^PASS {2}config: /m);
  });
});

describe("unresolved pending audit records fail check until resolve-pending closes them", () => {
  it("lists, resolves, and clears the check failure", async () => {
    const auditDir = freshDir("audit");
    const box = sandbox({
      schemaVersion: 1,
      audit: { dir: auditDir },
      environments: { alpha: environment() },
    });
    const home = join(auditDir, "sql-server");
    mkdirSync(home, { mode: 0o700 });
    const seeded = join(home, "audit-2026-12-02-1-1-0000abcd.jsonl");
    const pending = {
      type: "pending",
      id: "p-1",
      time: "2026-12-02T00:00:00.000Z",
      pid: 1,
      environment: "alpha",
      database: "app",
    };
    writeFileSync(seeded, `${JSON.stringify(pending)}\n`);
    const seededHash = sha(seeded);
    assert.equal((await box.run("check")).status, 1);
    const resolved = await box.run("resolve-pending", "p-1", "--outcome", "not-committed", "--yes");
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.equal(sha(seeded), seededHash);
    const second = await box.run("check");
    assert.match(second.stdout, /^PASS {2}audit: no unresolved pending record/m);
    assert.equal(second.status, 0, second.stdout);
  });
});

describe("domain protected paths and delegated hardening audit", () => {
  const dir = freshDir("deny");
  const helperArg = join(dir, "helper-arg.txt");
  writeFileSync(helperArg, "");
  const config = {
    schemaVersion: 1,
    audit: { dir: join(dir, "audit") },
    environments: {
      alpha: {
        ...environment(),
        connection: { caFile: join(dir, "ca.pem") },
        auth: {
          type: "sql-login",
          user: { env: "U" },
          password: { command: [process.execPath, helperArg] },
        },
      },
    },
  };
  const paths = domainProtectedPaths({
    configFile: join(dir, "sql.json"),
    config,
  });

  it("collects sql-server domain paths without harness-specific files", () => {
    assert.deepEqual(
      paths.map((p) => p.kind),
      [
        "config",
        "command argv[0]",
        "command argument",
        "connection.caFile",
        "audit.dir and its contents",
      ],
    );
  });

  it("delegates hardening audit to the adapter and honors --strict", async () => {
    const box = sandbox();
    assert.equal((await box.run("check", "--strict")).status, 1);
    box.setHardeningCovered(true);
    const clean = await box.run("check", "--strict");
    assert.doesNotMatch(clean.stdout, /^(WARN|FAIL) /m);
    assert.equal(clean.status, 0, clean.stdout);
  });

  it("omits hardening rows for adapters that do not implement auditHardening", async () => {
    const box = sandbox();
    const codexCheck = await box.run("check", "--harness", "codex");
    assert.equal(codexCheck.status, 0, codexCheck.stdout);
    assert.doesNotMatch(codexCheck.stdout, /deny-set/);
  });
});

describe("widening protection and multi-harness register action", () => {
  it("refuses direct config edits when a registration names the config, and applies via registrar only on register --yes", async () => {
    const box = sandbox();
    box.register();
    writeProposed(box);
    const before = sha(box.configPath);
    const added = await addBeta(box, "--yes");
    assert.equal(added.status, 0, added.stderr);
    assert.equal(sha(box.configPath), before);
    assert.match(added.stdout, /^This change widens the config, so apply_config refuses it/m);
    assert.equal(box.execCalls.length, 0);

    const applied = await box.run("register", "--harness", "codex", "--yes");
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(box.execCalls.length, 1);
    assert.equal(box.execCalls[0].command, "codex");
  });

  it("refuses direct config edits when the unmodified claude-code adapter finds a matching registration", async () => {
    const box = sandbox();
    const { descriptor } = registrationDescriptor({
      envNames: ["SQL_READER_USER", "SQL_READER_PASSWORD"],
      nodePath: process.execPath,
      entryPath: DEFAULT_ENTRY_PATH,
      configPath: box.configPath,
      stateDir: box.dirs.state,
      environments: ["alpha"],
    });
    const storedPath = claudeConfigFile(box.env, box.dirs.home);
    const readPaths = [];
    const memoryFiles = new Map([
      [
        storedPath,
        JSON.stringify({
          mcpServers: {
            "sql-server": {
              type: "stdio",
              command: descriptor.transport.command,
              args: [...descriptor.transport.args],
              env: descriptor.transport.env,
            },
          },
        }),
      ],
    ]);
    const realRegistrar = createRegistrar({
      ports: {
        exec: {
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
        fs: {
          async readFile(path) {
            readPaths.push(path);
            return memoryFiles.get(path);
          },
          async writeFileAtomic() {},
          async removePath() {
            return false;
          },
        },
        env: { homedir: () => box.dirs.home },
      },
    });
    box.deps.registrar = realRegistrar;

    const before = sha(box.configPath);
    const added = await addBeta(box, "--yes");
    assert.equal(added.status, 0, added.stderr);
    assert.equal(sha(box.configPath), before);
    assert.match(added.stdout, /^A registration names this config/m);
    assert.ok(readPaths.includes(storedPath));
    assert.ok(readPaths.some((path) => path.startsWith(box.dirs.project)));

    const check = await box.run("check");
    assert.equal(check.status, 0, check.stdout);
    assert.match(
      check.stdout,
      /^PASS {2}registration sql-server: user entry in .* names this config/m,
    );
  });

  it("finds registrations naming the config through aliases or --config=", async () => {
    const alias = join(freshDir("alias-parent"), "config-link");
    const box = sandbox();
    symlinkSync(box.dirs.config, alias, "junction");
    box.restore((entry) => ({
      mcpServers: {
        "sql-server": {
          ...entry,
          args: [
            entry.args[0],
            `--config=${join(alias, "sql-server.json")}`,
            "--environment",
            "alpha",
          ],
        },
      },
    }));
    const before = sha(box.configPath);
    const result = await addBeta(box, "--yes");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(sha(box.configPath), before);
    assert.match(result.stdout, /^A registration names this config/m);
  });

  it("prints no registration plan when --environment names only the removed environment", async () => {
    const box = sandbox({
      schemaVersion: 1,
      environments: { alpha: environment(), beta: BETA },
    });
    const removed = await box.run("remove-environment", "beta", "--environment", "beta");
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /^No registration plan: --environment names only beta/m);
    assert.doesNotMatch(removed.stdout, /claude mcp add/);
  });

  it("answers a --config it cannot read or parse with one line and exit 1", async () => {
    const box = sandbox();
    const proposed = writeProposed(box);
    writeFileSync(box.configPath, "{");
    const unparsed = await addBeta(box);
    assert.equal(unparsed.status, 1);
    assert.match(unparsed.stderr, /^cannot parse --config .+: it is not valid JSON$/);
    rmSync(box.configPath);
    for (const action of ["diff", "apply"]) {
      const { status, stderr } = await box.run(action, "--proposed", proposed);
      assert.equal(status, 1);
      assert.equal(stderr, `cannot read --config ${box.configPath}: ENOENT`);
    }
  });

  it("writes a config no registration names only with --yes, keeping <config>.previous", async () => {
    const box = sandbox();
    const before = readFileSync(box.configPath);
    assert.match((await addBeta(box)).stdout, /Not written/);
    assert.deepEqual(readFileSync(box.configPath), before);
    const written = await addBeta(box, "--yes");
    assert.match(written.stdout, /^written: /m);
    assert.deepEqual(readFileSync(`${box.configPath}.previous`), before);
  });
});

async function serverVerdict(configPath, environmentName, { cwd, env, projectDir }) {
  const args = [
    join(PACKAGE_ROOT, "src", "main.mjs"),
    "--config",
    configPath,
    "--environment",
    environmentName,
    ...(projectDir === undefined ? [] : ["--project-dir", projectDir]),
  ];
  const child = spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"] });
  const answer = new Promise((resolve) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const message = JSON.parse(line);
      if (message.id === 2) resolve(message);
    });
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } } })}\n`,
  );
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "describe_environments", arguments: {} } })}\n`,
  );
  const message = await answer;
  child.stdin.end();
  child.kill();
  return {
    accepted: !Object.is(message.result?.isError, true),
    text: JSON.stringify(message.result ?? message.error),
  };
}

describe("setup and the server reach the same verdict on configs and --project-dir", () => {
  const fixtures = readdirSync(join(PACKAGE_ROOT, "test", "fixtures")).filter(
    (name) => name.endsWith(".json") && name !== "tools-list.json",
  );

  for (const name of fixtures) {
    it(`agrees on ${name}`, async () => {
      const text = readFileSync(join(PACKAGE_ROOT, "test", "fixtures", name), "utf8");
      const box = sandbox();
      writeFileSync(box.configPath, text);
      let first = "alpha";
      try {
        first = Object.keys(JSON.parse(text).environments ?? {})[0] ?? "alpha";
      } catch {}
      const check = await box.run("check", "--environment", first);
      const setupAccepts =
        /^PASS {2}config: /m.test(check.stdout) &&
        !new RegExp(`^FAIL {2}environment ${first}:`, "m").test(check.stdout);
      const server = await serverVerdict(box.configPath, first, {
        cwd: box.dirs.project,
        env: box.env,
      });
      assert.equal(setupAccepts, server.accepted, `${check.stdout}\n${server.text}`);
    });
  }

  for (const projectSet of [true, false]) {
    it(`agrees on a config inside the project with --project-dir ${projectSet ? "set" : "unset"}`, async () => {
      const box = sandbox();
      const inside = join(box.dirs.project, "sql-server.json");
      cpSync(box.configPath, inside);
      const elsewhere = freshDir("cwd");
      const cliArgs = [
        CHECK_SETUP,
        "check",
        "--config",
        inside,
        ...(projectSet ? ["--project-dir", box.dirs.project] : []),
      ];
      const cli = spawnSync(process.execPath, cliArgs, {
        cwd: elsewhere,
        env: box.env,
        encoding: "utf8",
      });
      const setupAccepts = /^PASS {2}config: /m.test(cli.stdout);
      const server = await serverVerdict(inside, "alpha", {
        cwd: elsewhere,
        env: box.env,
        projectDir: projectSet ? box.dirs.project : undefined,
      });
      assert.equal(setupAccepts, !projectSet, cli.stdout + cli.stderr);
      assert.equal(server.accepted, setupAccepts, server.text);
      if (projectSet) assert.match(server.text, /inside the project directory/);
    });
  }

  it("reports the server loader refusal word for word", async () => {
    const box = sandbox({
      schemaVersion: 1,
      environments: { alpha: { ...environment(), readMode: "impersonated-reader" } },
    });
    let refusal;
    try {
      loadConfig(box.configPath, { projectDir: box.dirs.project });
    } catch (error) {
      refusal = error.message;
    }
    assert.match(refusal ?? "", /impersonated-reader requires the reader user/);
    const check = await box.run("check");
    assert.ok(check.stdout.includes(`\nFAIL  config: ${refusal}\n`), check.stdout);
  });

  it("does not ship Claude plugin server-copy installer", () => {
    assert.equal(
      existsSync(join(PACKAGE_ROOT, "skills", "setup", "scripts", "install.mjs")),
      false,
    );
    assert.equal(
      existsSync(join(PACKAGE_ROOT, "src", "adapters", "plugin", "server-copy.mjs")),
      false,
    );
  });
});
