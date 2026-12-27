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

  it("supports --dry-run plans across all four harnesses when --read-only is declared", async () => {
    for (const harness of ["claude-code", "codex", "antigravity", "json"] as const) {
      const ctx = makeIo();
      const code = await runCli(
        [
          "register",
          "--harness",
          harness,
          "--name",
          "demo",
          "--read-only",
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

  it("writes disabled: true into Antigravity plugin.json when --disabled is passed with --mode plugin", async () => {
    const ctx = makeIo();
    const code = await runCli(
      [
        "register",
        "--harness",
        "antigravity",
        "--mode",
        "plugin",
        "--name",
        "on-demand-tool",
        "--description",
        "On-demand server.",
        "--disabled",
        "--read-only",
        "--",
        "node",
        "server.js",
      ],
      ctx.io,
    );
    assert.equal(code, 0, ctx.getStderr());
    const manifestPath = "/virtual/user/.gemini/config/plugins/on-demand-tool/plugin.json";
    assert.deepEqual(JSON.parse(ctx.files.get(manifestPath) ?? "{}"), {
      name: "on-demand-tool",
      description: "On-demand server.",
      disabled: true,
    });
  });

  it("warns when --disabled is passed with Antigravity --mode global", async () => {
    const ctx = makeIo();
    const code = await runCli(
      [
        "register",
        "--harness",
        "antigravity",
        "--mode",
        "global",
        "--name",
        "global-tool",
        "--disabled",
        "--read-only",
        "--dry-run",
        "--",
        "node",
        "server.js",
      ],
      ctx.io,
    );
    assert.equal(code, 0, ctx.getStderr());
    assert.match(ctx.getStdout(), /--disabled.*--mode plugin/);
  });

  it("fails closed on unverified harnesses for raw CLI commands unless --read-only or --unsafe-allow-unverified-write is set", async () => {
    for (const rawArgs of [
      ["--name", "miro", "--", "npx", "-y", "@melodic-software/miro-mcp"],
      [
        "--name",
        "cloud-delegate",
        "--",
        "npx",
        "-y",
        "@melodic-software/cloud-delegate-mcp",
        "--allow-dispatch",
      ],
    ]) {
      const blocked = makeIo();
      const blockedCode = await runCli(["register", "--harness", "codex", ...rawArgs], blocked.io);
      assert.equal(blockedCode, 1);
      assert.ok(blocked.getStderr().includes("--unsafe-allow-unverified-write"));
      assert.ok(blocked.getStderr().includes("--read-only"));
      assert.equal(blocked.execCalls.length, 0);
    }

    const explicitBlocked = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "codex",
          "--name",
          "sql-write",
          "--requires-interactive-approval",
          "--",
          "node",
          "sql.mjs",
        ],
        explicitBlocked.io,
      ),
      1,
    );
    assert.ok(explicitBlocked.getStderr().includes("--unsafe-allow-unverified-write"));
    assert.equal(explicitBlocked.getStderr().includes("--read-only"), false);
    assert.equal(explicitBlocked.execCalls.length, 0);

    const allowed = makeIo();
    const allowedCode = await runCli(
      [
        "register",
        "--harness",
        "codex",
        "--name",
        "sql-write",
        "--requires-interactive-approval",
        "--unsafe-allow-unverified-write",
        "--",
        "node",
        "sql.mjs",
      ],
      allowed.io,
    );
    assert.equal(allowedCode, 0);
    assert.ok(allowed.getStderr().includes("WARNING: Unsafe override"));
    assert.equal(allowed.execCalls.length, 1);

    const conflictingFlags = makeIo();
    const conflictCode = await runCli(
      [
        "register",
        "--harness",
        "codex",
        "--name",
        "demo",
        "--read-only",
        "--requires-interactive-approval",
        "--",
        "node",
        "srv.js",
      ],
      conflictingFlags.io,
    );
    assert.equal(conflictCode, 1);
    assert.match(conflictingFlags.getStderr(), /Cannot combine --read-only/);
  });

  it("applies json output directly to stdout and supports remove", async () => {
    const ctx = makeIo();
    const code = await runCli(
      [
        "register",
        "--harness",
        "json",
        "--name",
        "miro",
        "--read-only",
        "--url",
        "https://mcp.example.com/mcp",
      ],
      ctx.io,
    );
    assert.equal(code, 0);
    assert.match(ctx.getStderr(), /Unverified read-only claim/);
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
      const args = [
        "register",
        "--harness",
        "claude-code",
        "--name",
        "demo",
        "--read-only",
        ...flags,
      ];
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

  it("supports --descriptor from a JSON file and from stdin (-) with ADR 0003 enforcement", async () => {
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
    assert.equal(fromFileBlocked.getStdout().includes("--read-only"), false);

    for (const harness of ["codex", "antigravity", "json"] as const) {
      const downgrade = makeIo({
        descriptorFiles: { "/virtual/descriptor.json": writeDescriptor },
      });
      assert.equal(
        await runCli(
          [
            "register",
            "--harness",
            harness,
            "--descriptor",
            "/virtual/descriptor.json",
            "--read-only",
          ],
          downgrade.io,
        ),
        1,
      );
      assert.match(downgrade.getStderr(), /Cannot use --read-only to downgrade/);
      assert.ok(downgrade.getStderr().includes("--unsafe-allow-unverified-write"));
      assert.equal(downgrade.execCalls.length, 0);
      assert.equal(downgrade.files.size, 0);
    }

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

    const omittedCapsBlocked = makeIo({
      stdinText: JSON.stringify({
        name: "http-demo",
        transport: { kind: "http", url: "https://mcp.example.com/mcp" },
      }),
    });
    assert.equal(
      await runCli(
        ["register", "--harness", "codex", "--descriptor", "-", "--dry-run"],
        omittedCapsBlocked.io,
      ),
      1,
    );
    assert.ok(omittedCapsBlocked.getStdout().includes("BLOCKED:"));
    assert.ok(omittedCapsBlocked.getStdout().includes("--read-only"));
    assert.match(omittedCapsBlocked.getStdout(), /Confirm this server exposes no mutating/);

    const omittedCapsClaimed = makeIo({
      stdinText: JSON.stringify({
        name: "http-demo",
        transport: { kind: "http", url: "https://mcp.example.com/mcp" },
      }),
    });
    assert.equal(
      await runCli(
        ["register", "--harness", "codex", "--descriptor", "-", "--read-only", "--dry-run"],
        omittedCapsClaimed.io,
      ),
      0,
    );
    assert.match(omittedCapsClaimed.getStdout(), /WARNING: Unverified read-only claim/);

    const readOnlyDescriptor = JSON.stringify({
      name: "ro-stdio",
      transport: { kind: "stdio", command: "node", args: ["srv.js"] },
      capabilities: { requiresInteractiveApproval: false },
    });
    const roAllowed = makeIo({
      descriptorFiles: { "/virtual/ro.json": readOnlyDescriptor },
    });
    assert.equal(
      await runCli(
        ["register", "--harness", "codex", "--descriptor", "/virtual/ro.json"],
        roAllowed.io,
      ),
      0,
    );
    assert.equal(roAllowed.getStderr(), "");

    const roEnvOverrideBlocked = makeIo({
      descriptorFiles: { "/virtual/ro.json": readOnlyDescriptor },
    });
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "codex",
          "--descriptor",
          "/virtual/ro.json",
          "--env",
          "CLOUD_DELEGATE_ALLOW_DISPATCH=true",
        ],
        roEnvOverrideBlocked.io,
      ),
      1,
    );
    assert.ok(roEnvOverrideBlocked.getStderr().includes("--unsafe-allow-unverified-write"));
    assert.equal(roEnvOverrideBlocked.getStderr().includes("--read-only"), false);

    const roEnvOverrideReadOnlyRefused = makeIo({
      descriptorFiles: { "/virtual/ro.json": readOnlyDescriptor },
    });
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "codex",
          "--descriptor",
          "/virtual/ro.json",
          "--env",
          "LOG_LEVEL=debug",
          "--read-only",
        ],
        roEnvOverrideReadOnlyRefused.io,
      ),
      1,
    );
    assert.match(
      roEnvOverrideReadOnlyRefused.getStderr(),
      /Cannot use --read-only when overriding stdio --env/,
    );

    const roEnvOverrideUnsafeAllowed = makeIo({
      descriptorFiles: { "/virtual/ro.json": readOnlyDescriptor },
    });
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "codex",
          "--descriptor",
          "/virtual/ro.json",
          "--env",
          "LOG_LEVEL=debug",
          "--unsafe-allow-unverified-write",
        ],
        roEnvOverrideUnsafeAllowed.io,
      ),
      0,
    );
    assert.match(roEnvOverrideUnsafeAllowed.getStderr(), /WARNING: Unsafe override/);

    const fromStdin = makeIo({
      stdinText: JSON.stringify({
        name: "http-demo",
        transport: { kind: "http", url: "https://mcp.example.com/mcp" },
        capabilities: { requiresInteractiveApproval: false },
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

    const malformedWithSecret = makeIo({
      descriptorFiles: { "/virtual/secret.json": '{"env":{"API_KEY":"top-secret-999"' },
    });
    assert.equal(
      await runCli(
        ["register", "--harness", "json", "--descriptor", "/virtual/secret.json"],
        malformedWithSecret.io,
      ),
      1,
    );
    assert.match(malformedWithSecret.getStderr(), /does not parse as JSON/);
    assert.equal(malformedWithSecret.getStderr().includes("top-secret-999"), false);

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
