import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHttpDescriptor, createStdioDescriptor, RegistrarError } from "../descriptor.ts";
import { HTTP_MCP_ADD_TIMEOUT_MS, STDIO_MCP_ADD_TIMEOUT_MS } from "../node-ports.ts";
import {
  type BuiltinHarnessId,
  type EnvPort,
  type ExecOptions,
  type ExecPort,
  type ExecResult,
  type FsPort,
  HARNESS_IDS,
  type HarnessAdapter,
} from "../ports.ts";
import { createRegistrar } from "../registrar.ts";
import { createAntigravityAdapter } from "./antigravity.ts";
import { createClaudeCodeAdapter } from "./claude-code.ts";
import { createCodexAdapter } from "./codex.ts";
import { createGenericJsonAdapter } from "./generic-json.ts";

interface RecordedCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options?: ExecOptions;
}

type ExecResponder = (command: string, args: readonly string[], index: number) => ExecResult;

function createFakeExec(
  responder: ExecResponder = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  }),
): { readonly port: ExecPort; readonly calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const port: ExecPort = {
    async exec(command, args, options) {
      const index = calls.length;
      calls.push({ command, args: [...args], ...(options === undefined ? {} : { options }) });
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

function execRegistrar(responder?: ExecResponder) {
  const { port, calls } = createFakeExec(responder);
  return { registrar: createRegistrar({ exec: port, env: fakeEnv }), calls };
}

const readOnlyCapabilities = { requiresInteractiveApproval: false };
const verifiedWriteCapabilities = {
  requiresInteractiveApproval: true,
  emitsUserInteractionMeta: true,
  eagerContextWarning: true,
};

const writeEnabledServer = () =>
  createStdioDescriptor({
    name: "write-demo",
    command: "node",
    args: ["server.mjs", "--write"],
    capabilities: verifiedWriteCapabilities,
  });

const hasCode =
  (code: RegistrarError["code"]) =>
  (error: unknown): boolean =>
    error instanceof RegistrarError && error.code === code;

describe("undeclared interactive approval", () => {
  const server = { name: "custom", command: "node" };

  function setup(id: BuiltinHarnessId, entry: "direct" | "registrar") {
    const { port: exec, calls } = createFakeExec();
    const { port: fs, files, removed } = createMemoryFs();
    function assertNoSideEffects() {
      assert.deepEqual(calls, []);
      assert.equal(files.size, 0);
      assert.deepEqual(removed, []);
    }

    const direct = {
      "claude-code": () => createClaudeCodeAdapter(exec, fs, fakeEnv),
      codex: () => createCodexAdapter(exec),
      antigravity: () => createAntigravityAdapter(fs, fakeEnv),
      json: () => createGenericJsonAdapter(),
    };
    if (entry === "direct") return { adapter: direct[id](), assertNoSideEffects };

    const registrar = createRegistrar({ exec, fs, env: fakeEnv });
    const adapter: Pick<HarnessAdapter, "plan" | "apply"> = {
      plan: (descriptor, options) => registrar.plan(id, descriptor, options),
      apply: (descriptor, options) => registrar.apply(id, descriptor, options),
    };
    return { adapter, assertNoSideEffects };
  }

  for (const descriptor of [
    createStdioDescriptor(server),
    createStdioDescriptor({ ...server, capabilities: {} }),
  ]) {
    const missing = descriptor.capabilities ? "requiresInteractiveApproval" : "capabilities";
    for (const id of HARNESS_IDS) {
      const code = id === "claude-code" ? "UNVERIFIED_WRITE_SERVER" : "UNVERIFIED_WRITE_HARNESS";
      for (const entry of ["direct", "registrar"] as const) {
        const scenario = `missing ${missing} on ${id} (${entry})`;

        it(`explains why the plan is blocked for ${scenario}`, async () => {
          const { adapter, assertNoSideEffects } = setup(id, entry);
          const plan = await adapter.plan(descriptor);
          assert.equal(plan.blockedCode, code);
          assert.match(plan.blockedReason ?? "", /undeclared.*requiresInteractiveApproval: false/i);
          assert.match(plan.blockedReason ?? "", /emitsUserInteractionMeta: true/);
          assert.match(plan.blockedReason ?? "", /--unsafe-allow-unverified-write/);
          assertNoSideEffects();
        });

        for (const dryRun of [true, false]) {
          it(`rejects apply with ${scenario}, dryRun=${dryRun}`, async () => {
            const { adapter, assertNoSideEffects } = setup(id, entry);
            await assert.rejects(adapter.apply(descriptor, { dryRun }), hasCode(code));
            assertNoSideEffects();
          });
        }
      }
    }
  }
});

describe("claude-code adapter", () => {
  it("plans and applies stdio registrations with env, scope, and wrapper via native claude CLI", async () => {
    const { registrar, calls } = execRegistrar();
    const descriptor = createStdioDescriptor({
      name: "demo-db",
      command: "node",
      args: ["dist/index.js", "--readonly"],
      env: { DB_HOST: "localhost", DB_PORT: "1433" },
      capabilities: readOnlyCapabilities,
    });

    const result = await registrar.apply("claude-code", descriptor, {
      scope: "project",
      wrapper: ["secret-wrap", "--"],
    });
    assert.equal(result.applied, true);
    assert.deepEqual(calls, [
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
        options: { timeoutMs: STDIO_MCP_ADD_TIMEOUT_MS },
      },
    ]);
  });

  it("plans HTTP registrations with headers and supports dry-run without executing", async () => {
    const { registrar, calls } = execRegistrar();
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      headers: { "X-Api-Version": "2" },
      capabilities: readOnlyCapabilities,
    });

    const result = await registrar.apply("claude-code", descriptor, {
      scope: "user",
      dryRun: true,
    });
    assert.equal(result.applied, false);
    assert.deepEqual(calls, []);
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
    const { registrar, calls } = execRegistrar((_cmd, _args, index) => {
      if (index === 0) {
        return { exitCode: 1, stdout: "", stderr: "MCP server demo already exists in user scope" };
      }
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    });
    const descriptor = createStdioDescriptor({
      name: "demo",
      command: "node",
      args: ["srv.js"],
      capabilities: readOnlyCapabilities,
    });

    const result = await registrar.apply("claude-code", descriptor, { scope: "user" });
    assert.equal(result.applied, true);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1], {
      command: "claude",
      args: ["mcp", "remove", "--scope", "user", "demo"],
    });
  });

  for (const entry of ["direct", "registrar"] as const) {
    function setup() {
      const { port, calls } = createFakeExec();
      const registrar = createRegistrar({ exec: port });
      const adapter: Pick<HarnessAdapter, "plan" | "apply"> =
        entry === "direct"
          ? createClaudeCodeAdapter(port)
          : {
              plan: (descriptor, options) => registrar.plan("claude-code", descriptor, options),
              apply: (descriptor, options) => registrar.apply("claude-code", descriptor, options),
            };
      return { adapter, calls };
    }

    it(`allows verified writes without warnings (${entry})`, async () => {
      const { adapter, calls } = setup();
      const descriptor = writeEnabledServer();
      const plan = await adapter.plan(descriptor);
      assert.equal(plan.blockedReason, undefined);
      assert.deepEqual(plan.warnings, []);
      const result = await adapter.apply(descriptor);
      assert.equal(result.applied, true);
      assert.deepEqual(result.plan, plan);
      assert.equal(calls.length, 1);
    });

    for (const emission of [{}, { emitsUserInteractionMeta: false }]) {
      it(`blocks unverified writes unless overridden (${entry}, emission ${emission.emitsUserInteractionMeta})`, async () => {
        const { adapter, calls } = setup();
        const descriptor = createStdioDescriptor({
          name: "third-party",
          command: "node",
          capabilities: { requiresInteractiveApproval: true, ...emission },
        });
        const plan = await adapter.plan(descriptor);
        assert.match(
          plan.blockedReason ?? "",
          /"claude-code".*"third-party".*emitsUserInteractionMeta/,
        );
        await assert.rejects(() => adapter.apply(descriptor), hasCode("UNVERIFIED_WRITE_SERVER"));
        assert.deepEqual(calls, []);

        const options = { unsafeAllowUnverifiedWrite: true };
        const allowed = await adapter.plan(descriptor, options);
        assert.equal(allowed.blockedReason, undefined);
        assert.equal(allowed.warnings.length, 1);
        assert.match(allowed.warnings[0] ?? "", /Unsafe override.*emitsUserInteractionMeta/);
        const result = await adapter.apply(descriptor, options);
        assert.equal(result.applied, true);
        assert.deepEqual(result.plan, allowed);
        assert.equal(calls.length, 1);
      });
    }
  }

  it("passes longer HTTP mcp add timeout for claude-code HTTP registrations", async () => {
    const { registrar, calls } = execRegistrar();
    const descriptor = createHttpDescriptor({
      name: "remote-http",
      url: "https://mcp.example.com/mcp",
      capabilities: readOnlyCapabilities,
    });

    const result = await registrar.apply("claude-code", descriptor);
    assert.equal(result.applied, true);
    assert.deepEqual(calls[0]?.options, { timeoutMs: HTTP_MCP_ADD_TIMEOUT_MS });
  });

  it("removes a registered server via claude mcp remove", async () => {
    const { registrar, calls } = execRegistrar();
    const result = await registrar.remove("claude-code", "demo", { scope: "local" });
    assert.equal(result.applied, true);
    assert.deepEqual(calls, [
      { command: "claude", args: ["mcp", "remove", "--scope", "local", "demo"] },
    ]);
  });
});

describe("codex adapter", () => {
  it("plans and applies stdio registrations with --env and wrapper via native codex CLI", async () => {
    const { registrar, calls } = execRegistrar();
    const descriptor = createStdioDescriptor({
      name: "demo-db",
      command: "node",
      args: ["srv.js"],
      env: { MODE: "ro" },
      capabilities: readOnlyCapabilities,
    });

    const result = await registrar.apply("codex", descriptor, { wrapper: ["wrap-bin", "--"] });
    assert.equal(result.applied, true);
    assert.deepEqual(calls, [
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
        options: { timeoutMs: STDIO_MCP_ADD_TIMEOUT_MS },
      },
    ]);
  });

  it("adds codex mcp login note for OAuth HTTP servers and removes cleanly", async () => {
    const { registrar, calls } = execRegistrar();
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      oauth: true,
      capabilities: readOnlyCapabilities,
    });

    const result = await registrar.apply("codex", descriptor);
    assert.equal(result.applied, true);
    assert.deepEqual(calls[0], {
      command: "codex",
      args: ["mcp", "add", "miro", "--url", "https://mcp.example.com/mcp"],
      options: { timeoutMs: HTTP_MCP_ADD_TIMEOUT_MS },
    });
    assert.ok(result.plan.notes.some((note) => note.includes("codex mcp login miro")));

    const removed = await registrar.remove("codex", "miro");
    assert.equal(removed.applied, true);
    assert.deepEqual(calls[1], {
      command: "codex",
      args: ["mcp", "remove", "miro"],
    });
  });

  it("refuses requiresInteractiveApproval servers by default and allows explicit unsafe override", async () => {
    const { registrar, calls } = execRegistrar();
    const descriptor = writeEnabledServer();

    const plan = await registrar.plan("codex", descriptor);
    assert.ok(plan.blockedReason !== undefined);

    await assert.rejects(
      () => registrar.apply("codex", descriptor),
      hasCode("UNVERIFIED_WRITE_HARNESS"),
    );
    assert.deepEqual(calls, []);

    const overridden = await registrar.apply("codex", descriptor, {
      unsafeAllowUnverifiedWrite: true,
    });
    assert.equal(overridden.applied, true);
    assert.ok(overridden.plan.warnings.some((warning) => warning.includes("Unsafe override")));
    assert.equal(calls.length, 1);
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
      capabilities: readOnlyCapabilities,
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
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      capabilities: readOnlyCapabilities,
    });

    await assert.rejects(
      () => registrar.apply("antigravity", descriptor, { mode: "global" }),
      hasCode("INVALID_CONFIG_FILE"),
    );
  });

  it("generates a toggleable Antigravity plugin with plugin.json and mcp_config.json, and removes cleanly", async () => {
    const memFs = createMemoryFs();
    const registrar = createRegistrar({ fs: memFs.port, env: fakeEnv });
    const descriptor = createHttpDescriptor({
      name: "miro",
      url: "https://mcp.example.com/mcp",
      description: "Miro boards MCP server.",
      capabilities: readOnlyCapabilities,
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
    const descriptor = writeEnabledServer();

    for (const mode of ["global", "plugin"] as const) {
      await assert.rejects(
        () => registrar.apply("antigravity", descriptor, { mode }),
        hasCode("UNVERIFIED_WRITE_HARNESS"),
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
      capabilities: readOnlyCapabilities,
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

    const writeServer = writeEnabledServer();
    await assert.rejects(
      () => registrar.apply("json", writeServer),
      hasCode("UNVERIFIED_WRITE_HARNESS"),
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

describe("extensible adapter registry and dynamic safety reporting", () => {
  it("rejects a JavaScript adapter with a non-boolean approval claim", async () => {
    const { port: exec, calls } = createFakeExec();
    const adapter = {
      ...createClaudeCodeAdapter(exec),
      id: "misconfigured",
      supportsInteractiveApproval: "false" as unknown as boolean,
    };
    const registrar = createRegistrar({ exec, adapters: [adapter] });
    const descriptor = writeEnabledServer();
    const plan = await registrar.plan(adapter.id, descriptor);
    assert.equal(plan.blockedCode, "UNVERIFIED_WRITE_HARNESS");
    await assert.rejects(
      registrar.apply(adapter.id, descriptor),
      hasCode("UNVERIFIED_WRITE_HARNESS"),
    );
    assert.deepEqual(calls, []);

    const codexPlan = await registrar.plan("codex", descriptor);
    assert.match(codexPlan.blockedReason ?? "", /Verified harnesses include "claude-code"/);
    assert.doesNotMatch(codexPlan.blockedReason ?? "", /misconfigured/);
  });

  it("registers custom HarnessAdapter instances end-to-end without editing registrar.ts", async () => {
    const appliedServers: string[] = [];
    const customVerified: HarnessAdapter = {
      id: "custom-verified",
      supportsInteractiveApproval: true,
      async plan(descriptor) {
        return {
          harness: "custom-verified",
          serverName: descriptor.name,
          actions: [{ kind: "stdout", content: `register ${descriptor.name}\n` }],
          warnings: [],
          notes: [],
        };
      },
      async apply(descriptor) {
        const plan = await this.plan(descriptor);
        appliedServers.push(descriptor.name);
        return { plan, applied: true, output: `applied ${descriptor.name}\n` };
      },
      async planRemove(name) {
        return {
          harness: "custom-verified",
          serverName: name,
          actions: [],
          warnings: [],
          notes: [],
        };
      },
      async remove(name) {
        return { plan: await this.planRemove(name), applied: true };
      },
    };
    const customUnverified: HarnessAdapter = {
      id: "custom-unverified",
      supportsInteractiveApproval: false,
      async plan(descriptor) {
        return {
          harness: "custom-unverified",
          serverName: descriptor.name,
          actions: [{ kind: "stdout", content: `register ${descriptor.name}\n` }],
          warnings: ["adapter-specific warning"],
          notes: [],
        };
      },
      async apply(descriptor) {
        return { plan: await this.plan(descriptor), applied: true };
      },
      async planRemove(name) {
        return {
          harness: "custom-unverified",
          serverName: name,
          actions: [],
          warnings: [],
          notes: [],
        };
      },
      async remove(name) {
        return { plan: await this.planRemove(name), applied: true };
      },
    };

    const { port: exec } = createFakeExec();
    const registrar = createRegistrar({
      ports: { exec, env: fakeEnv },
      adapters: [customVerified, customUnverified],
    });

    const ids = registrar.listAdapters().map((adapter) => adapter.id);
    assert.ok(ids.includes("claude-code"));
    assert.ok(ids.includes("custom-verified"));
    assert.ok(ids.includes("custom-unverified"));

    const writeDescriptor = writeEnabledServer();

    const undeclared = { ...writeDescriptor, capabilities: { requiresInteractiveApproval: true } };
    const blocked = await registrar.plan("custom-verified", undeclared);
    assert.match(blocked.blockedReason ?? "", /"custom-verified".*emitsUserInteractionMeta/);
    await assert.rejects(
      () => registrar.apply("custom-verified", undeclared),
      hasCode("UNVERIFIED_WRITE_SERVER"),
    );
    assert.deepEqual(appliedServers, []);

    const verifiedResult = await registrar.apply("custom-verified", writeDescriptor);
    assert.equal(verifiedResult.applied, true);
    assert.deepEqual(appliedServers, ["write-demo"]);

    const codexPlan = await registrar.plan("codex", writeDescriptor);
    assert.ok(codexPlan.blockedReason !== undefined);
    assert.match(codexPlan.blockedReason, /"claude-code", "custom-verified"/);

    const customBlockedPlan = await registrar.plan("custom-unverified", writeDescriptor);
    assert.ok(customBlockedPlan.blockedReason !== undefined);
    assert.match(customBlockedPlan.blockedReason, /"claude-code", "custom-verified"/);
    await assert.rejects(
      () => registrar.apply("custom-unverified", writeDescriptor),
      hasCode("UNVERIFIED_WRITE_HARNESS"),
    );

    const customOverriddenPlan = await registrar.plan("custom-unverified", writeDescriptor, {
      unsafeAllowUnverifiedWrite: true,
    });
    assert.equal(customOverriddenPlan.blockedReason, undefined);
    assert.ok(customOverriddenPlan.warnings.includes("adapter-specific warning"));
    assert.ok(customOverriddenPlan.warnings.some((warning) => warning.includes("Unsafe override")));

    const customOverridden = await registrar.apply("custom-unverified", writeDescriptor, {
      unsafeAllowUnverifiedWrite: true,
    });
    assert.equal(customOverridden.applied, true);
    assert.ok(customOverridden.plan.warnings.includes("adapter-specific warning"));
    assert.ok(
      customOverridden.plan.warnings.some((warning) => warning.includes("Unsafe override")),
    );
  });

  it("enforces cross-harness write safety for both stdio and http descriptors", async () => {
    const descriptors = [
      createStdioDescriptor({
        name: "remote-write",
        command: "node",
        args: ["server.js"],
        capabilities: verifiedWriteCapabilities,
      }),
      createHttpDescriptor({
        name: "remote-write-http",
        url: "https://mcp.example.com/mcp",
        capabilities: verifiedWriteCapabilities,
      }),
    ];

    for (const descriptor of descriptors) {
      const claude = execRegistrar();
      const claudeResult = await claude.registrar.apply("claude-code", descriptor);
      assert.equal(claudeResult.applied, true);
      assert.deepEqual(claudeResult.plan.warnings, []);
      assert.equal(claude.calls.length, 1);

      const codex = execRegistrar();
      const codexPlan = await codex.registrar.plan("codex", descriptor);
      assert.ok(codexPlan.blockedReason !== undefined);
      await assert.rejects(
        () => codex.registrar.apply("codex", descriptor),
        hasCode("UNVERIFIED_WRITE_HARNESS"),
      );
      assert.deepEqual(codex.calls, []);
      const codexAllowed = await codex.registrar.apply("codex", descriptor, {
        unsafeAllowUnverifiedWrite: true,
      });
      assert.equal(codexAllowed.applied, true);
      assert.ok(codexAllowed.plan.warnings.some((warning) => warning.includes("Unsafe override")));

      const memFs = createMemoryFs();
      const agRegistrar = createRegistrar({ ports: { fs: memFs.port, env: fakeEnv } });
      for (const mode of ["plugin", "global"] as const) {
        const agPlan = await agRegistrar.plan("antigravity", descriptor, { mode });
        assert.ok(agPlan.blockedReason !== undefined);
        await assert.rejects(
          () => agRegistrar.apply("antigravity", descriptor, { mode }),
          hasCode("UNVERIFIED_WRITE_HARNESS"),
        );
      }
      assert.equal(memFs.files.size, 0);
      const agAllowed = await agRegistrar.apply("antigravity", descriptor, {
        mode: "plugin",
        unsafeAllowUnverifiedWrite: true,
      });
      assert.equal(agAllowed.applied, true);
      assert.ok(agAllowed.plan.warnings.some((warning) => warning.includes("Unsafe override")));

      const jsonRegistrar = createRegistrar({ ports: { env: fakeEnv } });
      const jsonPlan = await jsonRegistrar.plan("json", descriptor);
      assert.ok(jsonPlan.blockedReason !== undefined);
      await assert.rejects(
        () => jsonRegistrar.apply("json", descriptor),
        hasCode("UNVERIFIED_WRITE_HARNESS"),
      );
      const jsonAllowed = await jsonRegistrar.apply("json", descriptor, {
        unsafeAllowUnverifiedWrite: true,
      });
      assert.equal(jsonAllowed.applied, true);
      assert.ok(jsonAllowed.plan.warnings.some((warning) => warning.includes("Unsafe override")));
    }
  });
});
