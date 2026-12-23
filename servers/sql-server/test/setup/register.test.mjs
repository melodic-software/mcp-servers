import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { createRegistrar, RegistrarError } from "@melodic-software/harness-registrar";

import {
  applyRegistration,
  descriptorFromConfig,
  planRegistration,
  readRegistrations,
  removeRegistration,
  runRegisterCli,
  spawnRunner,
} from "../../skills/setup/scripts/register.mjs";

const root = mkdtempSync(join(tmpdir(), "sql-server-setup-register-"));
after(() => rmSync(root, { recursive: true, force: true }));

const READER = {
  type: "sql-login",
  user: { env: "SQL_READER_USER" },
  password: { env: "SQL_READER_PASSWORD" },
};
const WRITER = {
  type: "sql-login",
  user: { env: "SQL_WRITER_USER" },
  password: { env: "SQL_WRITER_PASSWORD" },
};

function makeFakeRegistrar() {
  const execCalls = [];
  const files = new Map();
  const removed = [];
  const registrar = createRegistrar({
    exec: {
      async exec(command, args) {
        execCalls.push({ command, args });
        return { exitCode: 0, stdout: `Added ${command}`, stderr: "" };
      },
    },
    fs: {
      async readFile(path) {
        return files.get(path);
      },
      async writeFileAtomic(path, content) {
        files.set(path, content);
      },
      async removePath(path) {
        removed.push(path);
        return true;
      },
    },
    env: {
      homedir: () => join(root, "fake-home"),
    },
  });
  return { registrar, execCalls, files, removed };
}

function writeConfigFile(name, config) {
  const file = join(root, name);
  writeFileSync(file, JSON.stringify(config, null, 2));
  return file;
}

describe("multi-harness registration delegation via @melodic-software/harness-registrar", () => {
  const readOnlyConfig = {
    schemaVersion: 1,
    environments: {
      alpha: { server: "db.example.test", databases: ["app"], auth: READER },
    },
  };
  const remoteWriteConfig = {
    schemaVersion: 1,
    environments: {
      prod: {
        server: "prod-db.example.test",
        databases: ["app"],
        expect: { serverName: "PROD" },
        auth: READER,
        write: { mode: "approve", auth: WRITER },
      },
    },
  };
  const localWriteConfig = {
    schemaVersion: 1,
    environments: {
      localdev: {
        server: "localhost",
        local: true,
        expect: { serverName: "LOCALDEV" },
        databases: ["app"],
        auth: READER,
        write: { mode: "approve", auth: WRITER },
      },
    },
  };

  it("plans and applies read-only registrations cleanly across claude-code, codex, antigravity (plugin & global), and json", async () => {
    const configPath = writeConfigFile("ro.json", readOnlyConfig);
    const built = descriptorFromConfig({
      config: readOnlyConfig,
      configPath,
      stateDir: join(root, "state"),
      write: false,
    });
    assert.equal(built.ok, true, built.reason);
    assert.equal(built.descriptor.capabilities.requiresInteractiveApproval, false);

    for (const [harness, extra] of [
      ["claude-code", { scope: "user" }],
      ["codex", {}],
      ["antigravity", { mode: "plugin" }],
      ["antigravity", { mode: "global" }],
      ["json", {}],
    ]) {
      const { registrar } = makeFakeRegistrar();
      const plan = await planRegistration({
        harness,
        descriptor: built.descriptor,
        registrar,
        ...extra,
      });
      assert.equal(plan.blockedReason, undefined, `${harness} should not be blocked`);
      const applied = await applyRegistration({
        harness,
        descriptor: built.descriptor,
        registrar,
        ...extra,
      });
      assert.equal(applied.applied, true, `${harness} should apply`);
    }
  });

  it("allows local: true write registrations across all four harnesses (ADR 0002)", async () => {
    const configPath = writeConfigFile("local-write.json", localWriteConfig);
    const built = descriptorFromConfig({
      config: localWriteConfig,
      configPath,
      stateDir: join(root, "state"),
      write: true,
      approvalOptOut: true,
    });
    assert.equal(built.ok, true, built.reason);
    assert.equal(built.localWriteOnly, true);
    assert.equal(built.descriptor.capabilities.requiresInteractiveApproval, false);

    for (const harness of ["claude-code", "codex", "antigravity", "json"]) {
      const { registrar } = makeFakeRegistrar();
      const plan = await planRegistration({ harness, descriptor: built.descriptor, registrar });
      assert.equal(plan.blockedReason, undefined, `${harness} should allow local writes`);
    }
  });

  it("allows remote --write on claude-code and refuses on codex, antigravity, and json unless --unsafe-allow-unverified-write is set", async () => {
    const configPath = writeConfigFile("remote-write.json", remoteWriteConfig);
    const built = descriptorFromConfig({
      config: remoteWriteConfig,
      configPath,
      stateDir: join(root, "state"),
      write: true,
    });
    assert.equal(built.ok, true, built.reason);
    assert.equal(built.localWriteOnly, false);
    assert.equal(built.descriptor.capabilities.requiresInteractiveApproval, true);

    const claudeReg = makeFakeRegistrar();
    const claudeResult = await applyRegistration({
      harness: "claude-code",
      descriptor: built.descriptor,
      registrar: claudeReg.registrar,
    });
    assert.equal(claudeResult.applied, true);

    for (const harness of ["codex", "antigravity", "json"]) {
      const { registrar } = makeFakeRegistrar();
      const plan = await planRegistration({ harness, descriptor: built.descriptor, registrar });
      assert.ok(plan.blockedReason, `${harness} plan must report blockedReason`);
      await assert.rejects(
        () => applyRegistration({ harness, descriptor: built.descriptor, registrar }),
        (error) => error instanceof RegistrarError && error.code === "UNVERIFIED_WRITE_HARNESS",
      );
      const overridden = await applyRegistration({
        harness,
        descriptor: built.descriptor,
        unsafeAllowUnverifiedWrite: true,
        registrar,
      });
      assert.equal(overridden.applied, true);
      assert.ok(overridden.plan.warnings.length > 0);
    }
  });

  it("refuses project scope on claude-code", async () => {
    const configPath = writeConfigFile("project-scope.json", readOnlyConfig);
    const built = descriptorFromConfig({ config: readOnlyConfig, configPath, write: false });
    const { registrar } = makeFakeRegistrar();
    await assert.rejects(
      () =>
        planRegistration({
          harness: "claude-code",
          descriptor: built.descriptor,
          scope: "project",
          registrar,
        }),
      (error) => error instanceof RegistrarError && error.code === "INVALID_OPTIONS",
    );
  });

  it("supports generic --wrapper composition and remove across harnesses", async () => {
    const configPath = writeConfigFile("wrapper.json", readOnlyConfig);
    const built = descriptorFromConfig({
      config: readOnlyConfig,
      configPath,
      write: false,
      forwardEnv: false,
    });
    const { registrar } = makeFakeRegistrar();
    const plan = await planRegistration({
      harness: "codex",
      descriptor: built.descriptor,
      wrapper: ["secret-run", "--profile", "db", "--"],
      registrar,
    });
    assert.equal(plan.actions[0].kind, "command");
    assert.ok(plan.actions[0].args.includes("secret-run"));
    const rm = await removeRegistration({
      harness: "codex",
      name: "sql-server",
      dryRun: true,
      registrar,
    });
    assert.equal(rm.applied, false);
    assert.deepEqual(rm.plan.actions[0].args, ["mcp", "remove", "sql-server"]);
  });

  it("runRegisterCli executes dry-run across harnesses and exits 1 when blocked", async () => {
    const projectDir = join(root, "proj");
    mkdirSync(projectDir, { recursive: true });
    const remotePath = writeConfigFile("cli-remote.json", remoteWriteConfig);
    const { registrar } = makeFakeRegistrar();

    const out = [];
    const err = [];
    const blockedStatus = await runRegisterCli(
      ["register", "--harness", "codex", "--config", remotePath, "--write", "--dry-run"],
      {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        projectDir,
        registrar,
      },
    );
    assert.equal(blockedStatus, 1);
    assert.match(out.join(""), /BLOCKED:/);

    out.length = 0;
    const roStatus = await runRegisterCli(
      [
        "register",
        "--harness",
        "antigravity",
        "--mode",
        "plugin",
        "--config",
        remotePath,
        "--dry-run",
      ],
      {
        stdout: (t) => out.push(t),
        stderr: (t) => err.push(t),
        projectDir,
        registrar,
      },
    );
    assert.equal(roStatus, 0, err.join(""));
    assert.match(out.join(""), /plugin\.json/);
    assert.match(out.join(""), /mcp_config\.json/);
  });
});

describe("spawnRunner and readRegistrations", () => {
  it("runs a file with an argv array and no shell", () => {
    const seen = [];
    const spawn = (file, args, options) => {
      seen.push({ file, args, options });
      return { status: 0, stdout: "out", stderr: "err" };
    };
    const result = spawnRunner(spawn)("/usr/bin/node", ["--version"]);
    assert.deepEqual(result, { status: 0, stdout: "out", stderr: "err", error: undefined });
    assert.equal(seen[0].options.shell, false);
    assert.equal(seen[0].options.windowsHide, true);
  });

  it("reads stored entries from .claude.json and .mcp.json without spawning", () => {
    const configDir = join(root, "claude-config");
    const projectDir = join(root, "project-read");
    mkdirSync(configDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    const entry = (tag) => ({ type: "stdio", command: `/n/${tag}`, args: [] });
    writeFileSync(
      join(configDir, ".claude.json"),
      JSON.stringify({
        mcpServers: { "sql-server": entry("user") },
        projects: {
          [projectDir.replaceAll("\\", "/")]: { mcpServers: { "sql-server": entry("local") } },
        },
      }),
    );
    writeFileSync(
      join(projectDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { "sql-server": entry("project") } }),
    );
    const found = readRegistrations({
      name: "sql-server",
      projectDir,
      env: { CLAUDE_CONFIG_DIR: configDir },
    });
    assert.deepEqual(
      [found.user.command, found.local.command, found.project.command],
      ["/n/user", "/n/local", "/n/project"],
    );
  });
});
