import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runCli } from "./cli.ts";
import type { EnvPort, ExecPort, FsPort } from "./ports.ts";
import { createRegistrar } from "./registrar.ts";

function makeIo() {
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
  const registrar = createRegistrar({ exec, fs, env });

  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
      registrar,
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
    const blocked = makeIo();
    const blockedCode = await runCli(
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
      blocked.io,
    );
    assert.equal(blockedCode, 1);
    assert.ok(blocked.getStderr().includes("--unsafe-allow-unverified-write"));
    assert.equal(blocked.execCalls.length, 0);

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
});
