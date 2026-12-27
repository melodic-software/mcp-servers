import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runCli } from "./cli.ts";
import type { EnvPort, ExecPort, FsPort, HarnessAdapter } from "./ports.ts";
import { createRegistrar } from "./registrar.ts";

function makeIo(
  options: {
    readonly adapters?: readonly HarnessAdapter[];
    readonly descriptorFiles?: Readonly<Record<string, string>>;
    readonly stdinText?: string;
  } = {},
) {
  let stdout = "";
  let stderr = "";
  const execCalls: Array<{ command: string; args: readonly string[] }> = [];
  const files = new Map<string, string>();

  const exec: ExecPort = {
    async exec(command, args) {
      execCalls.push({ command, args: [...args] });
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  };
  const fs: FsPort = {
    async readFile(path) {
      return files.get(path);
    },
    async writeFileAtomic(path, content) {
      files.set(path, content);
    },
    async removePath(path) {
      return files.delete(path);
    },
  };
  const env: EnvPort = { homedir: () => "/virtual/user" };
  const registrar = createRegistrar({
    ports: { exec, fs, env },
    ...(options.adapters === undefined ? {} : { adapters: options.adapters }),
  });

  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      registrar,
      ...(options.descriptorFiles === undefined
        ? {}
        : {
            readFile: async (path: string) => {
              const found = options.descriptorFiles?.[path];
              if (found === undefined) {
                throw new Error(`ENOENT: ${path}`);
              }
              return found;
            },
          }),
      ...(options.stdinText === undefined
        ? {}
        : {
            readStdin: async () => options.stdinText ?? "",
          }),
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
    execCalls,
    files,
  };
}

describe("mcp-register CLI", () => {
  it("prints help text and exits 0", async () => {
    const ctx = makeIo();
    const code = await runCli(["--help"], ctx.io);
    assert.equal(code, 0);
    assert.ok(ctx.getStdout().includes("mcp-register register"));
  });

  it("supports --dry-run plans across all four harnesses", async () => {
    for (const harness of ["claude-code", "codex", "antigravity", "json"] as const) {
      const ctx = makeIo();
      const code = await runCli(
        [
          "register",
          "--harness",
          harness,
          "--name",
          "demo",
          "--dry-run",
          "--wrapper",
          "custom-wrap --",
          "--",
          "node",
          "server.js",
        ],
        ctx.io,
      );
      assert.equal(code, 0, `${harness} dry-run should succeed: ${ctx.getStderr()}`);
      assert.ok(ctx.getStdout().includes(`# Plan (${harness}: demo)`));
      assert.ok(ctx.getStdout().includes("custom-wrap"));
      assert.equal(ctx.execCalls.length, 0);
      assert.equal(ctx.files.size, 0);
    }
  });

  it("refuses --requires-interactive-approval on non-claude harnesses unless overridden", async () => {
    const args = (...flags: string[]) => [
      "register",
      "--harness",
      "codex",
      "--name",
      "sql-write",
      "--requires-interactive-approval",
      ...flags,
      "--",
      "node",
      "sql.mjs",
    ];
    const blocked = makeIo();
    const blockedCode = await runCli(args(), blocked.io);
    assert.equal(blockedCode, 1);
    assert.ok(blocked.getStderr().includes("--unsafe-allow-unverified-write"));
    assert.equal(blocked.execCalls.length, 0);

    const allowed = makeIo();
    const allowedCode = await runCli(args("--unsafe-allow-unverified-write"), allowed.io);
    assert.equal(allowedCode, 0);
    assert.ok(allowed.getStderr().includes("WARNING: Unsafe override"));
    assert.equal(allowed.execCalls.length, 1);
  });

  it("applies json output directly to stdout and supports remove", async () => {
    const ctx = makeIo();
    const code = await runCli(
      ["register", "--harness", "json", "--name", "miro", "--url", "https://mcp.example.com/mcp"],
      ctx.io,
    );
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(ctx.getStdout()), {
      mcpServers: {
        miro: {
          url: "https://mcp.example.com/mcp",
        },
      },
    });

    const removeCtx = makeIo();
    const removeCode = await runCli(
      ["remove", "--harness", "claude-code", "--name", "miro", "--scope", "user"],
      removeCtx.io,
    );
    assert.equal(removeCode, 0);
    assert.deepEqual(removeCtx.execCalls, [
      { command: "claude", args: ["mcp", "remove", "--scope", "user", "miro"] },
    ]);
  });

  it("warns about flags that do not apply to the chosen transport", async () => {
    const register = async (...flags: string[]) => {
      const ctx = makeIo();
      const args = ["register", "--harness", "json", "--name", "demo", ...flags];
      assert.equal(await runCli(args, ctx.io), 0);
      return ctx.getStderr();
    };
    const url = ["--url", "https://mcp.example.com/mcp"];
    assert.equal(
      await register("--arg", "a", "--header", "K=v", "--", "node"),
      "WARNING: --arg applies only with --command; ignored.\n" +
        "WARNING: --header applies only to HTTP servers; ignored without --url.\n",
    );
    assert.equal(
      await register("--env", "K=v", ...url),
      "WARNING: --env applies only to stdio servers; ignored with --url.\n",
    );
    assert.equal(await register("--command", "node", "--arg", "a", "--env", "K=v"), "");
    assert.equal(await register("--header", "K=v", ...url), "");
  });

  it("rejects unknown commands and malformed --env flags", async () => {
    const badCmd = makeIo();
    assert.equal(await runCli(["unknown"], badCmd.io), 1);
    assert.ok(badCmd.getStderr().includes("Unknown command"));

    const badEnv = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "json",
          "--name",
          "demo",
          "--env",
          "MISSING_EQUALS",
          "--",
          "node",
          "srv.js",
        ],
        badEnv.io,
      ),
      1,
    );
    assert.ok(badEnv.getStderr().includes("KEY=VALUE"));
  });

  it("supports --descriptor from a JSON file and from stdin (-) with ADR 0002 enforcement", async () => {
    const writeDescriptor = JSON.stringify({
      name: "demo-write",
      description: "Example write server",
      transport: {
        kind: "stdio",
        command: "node",
        args: ["dist/index.js", "--allow-dispatch"],
      },
      capabilities: {
        requiresInteractiveApproval: true,
      },
    });

    const fromFileBlocked = makeIo({
      descriptorFiles: { "/virtual/descriptor.json": writeDescriptor },
    });
    assert.equal(
      await runCli(
        ["register", "--harness", "codex", "--descriptor", "/virtual/descriptor.json", "--dry-run"],
        fromFileBlocked.io,
      ),
      1,
    );
    assert.ok(fromFileBlocked.getStdout().includes("BLOCKED:"));

    const fromFileClaude = makeIo({
      descriptorFiles: { "/virtual/descriptor.json": writeDescriptor },
    });
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "claude-code",
          "--descriptor",
          "/virtual/descriptor.json",
          "--env",
          "API_MODE=strict",
        ],
        fromFileClaude.io,
      ),
      0,
    );
    assert.equal(fromFileClaude.execCalls.length, 1);
    assert.ok(fromFileClaude.execCalls[0]?.args.includes("API_MODE=strict"));

    const fromStdin = makeIo({
      stdinText: JSON.stringify({
        name: "http-demo",
        transport: { kind: "http", url: "https://mcp.example.com/mcp" },
      }),
    });
    assert.equal(
      await runCli(["register", "--harness", "json", "--descriptor", "-"], fromStdin.io),
      0,
    );
    assert.deepEqual(JSON.parse(fromStdin.getStdout()), {
      mcpServers: {
        "http-demo": { url: "https://mcp.example.com/mcp" },
      },
    });

    const conflicting = makeIo({
      descriptorFiles: { "/virtual/descriptor.json": writeDescriptor },
    });
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "json",
          "--descriptor",
          "/virtual/descriptor.json",
          "--command",
          "node",
        ],
        conflicting.io,
      ),
      1,
    );
    assert.match(conflicting.getStderr(), /Cannot combine --descriptor/);

    const unknownPreset = makeIo();
    assert.equal(
      await runCli(["register", "--preset", "miro", "--harness", "codex"], unknownPreset.io),
      1,
    );
    assert.match(unknownPreset.getStderr(), /Unknown option '--preset'/);
  });

  it("supports custom registered adapters via CLI --harness", async () => {
    const customAdapter: HarnessAdapter = {
      id: "acme-harness",
      supportsInteractiveApproval: true,
      async plan(descriptor) {
        return {
          harness: "acme-harness",
          serverName: descriptor.name,
          actions: [{ kind: "stdout", content: `acme:${descriptor.name}\n` }],
          warnings: [],
          notes: [],
        };
      },
      async apply(descriptor) {
        const plan = await this.plan(descriptor);
        return { plan, applied: true, output: `acme:${descriptor.name}\n` };
      },
      async planRemove(name) {
        return { harness: "acme-harness", serverName: name, actions: [], warnings: [], notes: [] };
      },
      async remove(name) {
        return { plan: await this.planRemove(name), applied: true };
      },
    };
    const ctx = makeIo({ adapters: [customAdapter] });
    const code = await runCli(
      [
        "register",
        "--harness",
        "acme-harness",
        "--name",
        "demo",
        "--requires-interactive-approval",
        "--",
        "node",
        "srv.js",
      ],
      ctx.io,
    );
    assert.equal(code, 0, ctx.getStderr());
    assert.equal(ctx.getStdout(), "acme:demo\n");
  });
});
