import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  builtinDescriptors,
  createHttpDescriptor,
  createStdioDescriptor,
  RegistrarError,
} from "../descriptor.ts";
import type { EnvPort, ExecPort, ExecResult, FsPort } from "../ports.ts";
import { createRegistrar } from "../registrar.ts";

interface RecordedCall {
  readonly command: string;
  readonly args: readonly string[];
}

function createFakeExec(
  responder: (command: string, args: readonly string[], index: number) => ExecResult = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  }),
): { readonly port: ExecPort; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const port: ExecPort = {
    async exec(command, args) {
      const index = calls.length;
      calls.push({ command, args: [...args] });
      return responder(command, args, index);
    },
  };
  return { port, calls };
}

function createMemoryFs(initial: Record<string, string> = {}): {
  readonly port: FsPort;
  readonly files: Map<string, string>;
  readonly removed: string[];
} {
  const files = new Map<string, string>(Object.entries(initial));
  const removed: string[] = [];
  const port: FsPort = {
    async readFile(path) {
      return files.get(path);
    },
    async writeFileAtomic(path, content) {
      files.set(path, content);
    },
    async removePath(path) {
      removed.push(path);
      let deleted = false;
      for (const key of [...files.keys()]) {
        if (key === path || key.startsWith(`${path}/`)) {
          files.delete(key);
          deleted = true;
        }
      }
      return deleted;
    },
  };
  return { port, files, removed };
}

const fakeEnv: EnvPort = {
  homedir: () => "/virtual/user",
};

describe("claude-code adapter", () => {
  it("plans and applies stdio registrations with env, scope, and wrapper via native claude CLI", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = createStdioDescriptor({
      name: "demo-db",
      command: "node",
      args: ["dist/index.js", "--readonly"],
      env: { DB_HOST: "localhost", DB_PORT: "1433" },
    });

    const result = await registrar.apply("claude-code", descriptor, {
      scope: "project",
      wrapper: ["secret-wrap", "--"],
    });
    assert.equal(result.applied, true);
    assert.deepEqual(fakeExec.calls, [
      {
        command: "claude",
        args: [
          "mcp",
          "add",
          "--transport",
          "stdio",
          "--scope",
          "project",
          "demo-db",
          "-e",
          "DB_HOST=localhost",
          "-e",
          "DB_PORT=1433",
          "--",
          "secret-wrap",
          "--",
          "node",
          "dist/index.js",
          "--readonly",
        ],
      },
    ]);
  });

  it("plans HTTP registrations with headers and supports dry-run without executing", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      headers: { "X-Api-Version": "2" },
    });

    const result = await registrar.apply("claude-code", descriptor, {
      scope: "user",
      dryRun: true,
    });
    assert.equal(result.applied, false);
    assert.deepEqual(fakeExec.calls, []);
    assert.deepEqual(result.plan.actions, [
      {
        kind: "command",
        command: "claude",
        args: [
          "mcp",
          "add",
          "--transport",
          "http",
          "--scope",
          "user",
          "miro",
          "https://mcp.example.com/mcp",
          "--header",
          "X-Api-Version: 2",
        ],
      },
    ]);
  });

  it("is idempotent when claude mcp add reports the server already exists", async () => {
    const fakeExec = createFakeExec((_cmd, _args, index) => {
      if (index === 0) {
        return { exitCode: 1, stdout: "", stderr: "MCP server demo already exists in user scope" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    });
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = createStdioDescriptor({ name: "demo", command: "node", args: ["srv.js"] });

    const result = await registrar.apply("claude-code", descriptor, { scope: "user" });
    assert.equal(result.applied, true);
    assert.equal(fakeExec.calls.length, 3);
    assert.deepEqual(fakeExec.calls[1], {
      command: "claude",
      args: ["mcp", "remove", "--scope", "user", "demo"],
    });
  });

  it("permits requiresInteractiveApproval servers without unsafe override", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = builtinDescriptors.sqlServer({
      command: "node",
      args: ["sql-server.mjs", "--write"],
      writeEnabled: true,
    });
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, true);

    const result = await registrar.apply("claude-code", descriptor);
    assert.equal(result.applied, true);
    assert.deepEqual(result.plan.warnings, []);
    assert.equal(fakeExec.calls.length, 1);
  });

  it("removes a registered server via claude mcp remove", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const result = await registrar.remove("claude-code", "demo", { scope: "local" });
    assert.equal(result.applied, true);
    assert.deepEqual(fakeExec.calls, [
      { command: "claude", args: ["mcp", "remove", "--scope", "local", "demo"] },
    ]);
  });
});

describe("codex adapter", () => {
  it("plans and applies stdio registrations with --env and wrapper via native codex CLI", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = createStdioDescriptor({
      name: "demo-db",
      command: "node",
      args: ["srv.js"],
      env: { MODE: "ro" },
    });

    const result = await registrar.apply("codex", descriptor, { wrapper: ["wrap-bin", "--"] });
    assert.equal(result.applied, true);
    assert.deepEqual(fakeExec.calls, [
      {
        command: "codex",
        args: [
          "mcp",
          "add",
          "--env",
          "MODE=ro",
          "demo-db",
          "--",
          "wrap-bin",
          "--",
          "node",
          "srv.js",
        ],
      },
    ]);
  });

  it("adds codex mcp login note for OAuth HTTP servers and removes cleanly", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      oauth: true,
    });

    const result = await registrar.apply("codex", descriptor);
    assert.equal(result.applied, true);
    assert.deepEqual(fakeExec.calls[0], {
      command: "codex",
      args: ["mcp", "add", "miro", "--url", "https://mcp.example.com/mcp"],
    });
    assert.ok(result.plan.notes.some((note) => note.includes("codex mcp login miro")));

    const removed = await registrar.remove("codex", "miro");
    assert.equal(removed.applied, true);
    assert.deepEqual(fakeExec.calls[1], {
      command: "codex",
      args: ["mcp", "remove", "miro"],
    });
  });

  it("refuses requiresInteractiveApproval servers by default and allows explicit unsafe override", async () => {
    const fakeExec = createFakeExec();
    const registrar = createRegistrar({ exec: fakeExec.port, env: fakeEnv });
    const descriptor = builtinDescriptors.sqlServer({
      command: "node",
      args: ["sql-server.mjs", "--write"],
      writeEnabled: true,
    });

    const plan = await registrar.plan("codex", descriptor);
    assert.ok(plan.blockedReason !== undefined);

    await assert.rejects(
      () => registrar.apply("codex", descriptor),
      (error: unknown) =>
        error instanceof RegistrarError && error.code === "UNVERIFIED_WRITE_HARNESS",
    );
    assert.deepEqual(fakeExec.calls, []);

    const overridden = await registrar.apply("codex", descriptor, {
      unsafeAllowUnverifiedWrite: true,
    });
    assert.equal(overridden.applied, true);
    assert.ok(overridden.plan.warnings.some((warning) => warning.includes("Unsafe override")));
    assert.equal(fakeExec.calls.length, 1);
  });
});

describe("antigravity adapter", () => {
  it("merges global mcp_config.json atomically with eager context warning and removes only the target entry", async () => {
    const configPath = "/virtual/user/.gemini/config/mcp_config.json";
    const memFs = createMemoryFs({
      [configPath]: JSON.stringify(
        {
          mcpServers: {
            existing: { url: "https://existing.example.com/mcp" },
          },
        },
        null,
        2,
      ),
    });
    const registrar = createRegistrar({ fs: memFs.port, env: fakeEnv });
    const descriptor = createStdioDescriptor({
      name: "miro",
      command: "node",
      args: ["miro.js"],
      env: { MIRO_MODE: "stdio" },
    });

    const result = await registrar.apply("antigravity", descriptor, {
      mode: "global",
      wrapper: ["env-wrap", "--"],
    });
    assert.equal(result.applied, true);
    assert.ok(
      result.plan.warnings.some((warning) => warning.includes("eagerly injects")),
      "global mode must warn about eager system-prompt injection",
    );

    const written = JSON.parse(memFs.files.get(configPath) ?? "{}");
    assert.deepEqual(written, {
      mcpServers: {
        existing: { url: "https://existing.example.com/mcp" },
        miro: {
          command: "env-wrap",
          args: ["--", "node", "miro.js"],
          env: { MIRO_MODE: "stdio" },
        },
      },
    });

    const removed = await registrar.remove("antigravity", "miro", { mode: "global" });
    assert.equal(removed.applied, true);
    const afterRemove = JSON.parse(memFs.files.get(configPath) ?? "{}");
    assert.deepEqual(afterRemove, {
      mcpServers: {
        existing: { url: "https://existing.example.com/mcp" },
      },
    });
  });

  it("fails fast if existing global mcp_config.json is malformed JSON", async () => {
    const configPath = "/virtual/user/.gemini/config/mcp_config.json";
    const memFs = createMemoryFs({ [configPath]: "{ broken json" });
    const registrar = createRegistrar({ fs: memFs.port, env: fakeEnv });
    const descriptor = createHttpDescriptor({ name: "miro", url: "https://mcp.example.com/mcp" });

    await assert.rejects(
      () => registrar.apply("antigravity", descriptor, { mode: "global" }),
      (error: unknown) => error instanceof RegistrarError && error.code === "INVALID_CONFIG_FILE",
    );
  });

  it("generates a toggleable Antigravity plugin with plugin.json and mcp_config.json, and removes cleanly", async () => {
    const memFs = createMemoryFs();
    const registrar = createRegistrar({ fs: memFs.port, env: fakeEnv });
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      description: "Miro boards MCP server.",
    });

    const result = await registrar.apply("antigravity", descriptor, {
      mode: "plugin",
      disabled: true,
    });
    assert.equal(result.applied, true);
    assert.deepEqual(result.plan.warnings, []);

    const manifestPath = "/virtual/user/.gemini/config/plugins/miro/plugin.json";
    const mcpConfigPath = "/virtual/user/.gemini/config/plugins/miro/mcp_config.json";
    assert.deepEqual(JSON.parse(memFs.files.get(manifestPath) ?? "{}"), {
      name: "miro",
      description: "Miro boards MCP server.",
      disabled: true,
    });
    assert.deepEqual(JSON.parse(memFs.files.get(mcpConfigPath) ?? "{}"), {
      mcpServers: {
        miro: {
          url: "https://mcp.example.com/mcp",
        },
      },
    });

    const removed = await registrar.remove("antigravity", "miro", { mode: "plugin" });
    assert.equal(removed.applied, true);
    assert.deepEqual(memFs.removed, ["/virtual/user/.gemini/config/plugins/miro"]);
    assert.equal(memFs.files.has(manifestPath), false);

    const removedAgain = await registrar.remove("antigravity", "miro", { mode: "plugin" });
    assert.equal(removedAgain.applied, false);
  });

  it("refuses requiresInteractiveApproval servers in both global and plugin modes unless overridden", async () => {
    const memFs = createMemoryFs();
    const registrar = createRegistrar({ fs: memFs.port, env: fakeEnv });
    const descriptor = builtinDescriptors.sqlServer({
      command: "node",
      args: ["sql-server.mjs", "--write"],
      writeEnabled: true,
    });

    for (const mode of ["global", "plugin"] as const) {
      await assert.rejects(
        () => registrar.apply("antigravity", descriptor, { mode }),
        (error: unknown) =>
          error instanceof RegistrarError && error.code === "UNVERIFIED_WRITE_HARNESS",
      );
    }
    assert.equal(memFs.files.size, 0);

    const overridden = await registrar.apply("antigravity", descriptor, {
      mode: "plugin",
      unsafeAllowUnverifiedWrite: true,
    });
    assert.equal(overridden.applied, true);
    assert.ok(overridden.plan.warnings.some((warning) => warning.includes("Unsafe override")));
  });
});

describe("generic-json adapter", () => {
  it("emits standard mcpServers JSON for stdio and HTTP transports and enforces write safety", async () => {
    const registrar = createRegistrar({ env: fakeEnv });
    const stdio = createStdioDescriptor({
      name: "demo",
      command: "node",
      args: ["index.js"],
      env: { FOO: "bar" },
    });

    const result = await registrar.apply("json", stdio, { wrapper: ["my-wrap"] });
    assert.equal(result.applied, true);
    assert.deepEqual(JSON.parse(result.output ?? "{}"), {
      mcpServers: {
        demo: {
          command: "my-wrap",
          args: ["node", "index.js"],
          env: { FOO: "bar" },
        },
      },
    });

    const writeServer = builtinDescriptors.sqlServer({
      command: "node",
      args: ["sql.mjs", "--write"],
      writeEnabled: true,
    });
    await assert.rejects(
      () => registrar.apply("json", writeServer),
      (error: unknown) =>
        error instanceof RegistrarError && error.code === "UNVERIFIED_WRITE_HARNESS",
    );

    const overridden = await registrar.apply("json", writeServer, {
      unsafeAllowUnverifiedWrite: true,
    });
    assert.equal(overridden.applied, true);
    assert.ok(overridden.plan.warnings.length === 1);

    const removed = await registrar.remove("json", "demo");
    assert.equal(removed.applied, false);
    assert.ok(removed.plan.notes.length === 1);
  });
});
