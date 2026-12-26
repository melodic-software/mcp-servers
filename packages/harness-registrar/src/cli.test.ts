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

  it("supports --preset cloud-delegate and enforces write-safety when --allow-dispatch is present", async () => {
    const ro = makeIo();
    assert.equal(
      await runCli(
        ["register", "--preset", "cloud-delegate", "--harness", "codex", "--dry-run"],
        ro.io,
      ),
      0,
    );
    assert.ok(ro.getStdout().includes("@melodic-software/cloud-delegate-mcp"));

    const rwBlocked = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--preset",
          "cloud-delegate",
          "--harness",
          "codex",
          "--dry-run",
          "--",
          "npx",
          "-y",
          "@melodic-software/cloud-delegate-mcp",
          "--allow-dispatch",
        ],
        rwBlocked.io,
      ),
      1,
    );
    assert.ok(rwBlocked.getStdout().includes("BLOCKED:"));

    const implicitBlocked = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "antigravity",
          "--name",
          "cloud-delegate",
          "--dry-run",
          "--",
          "npx",
          "-y",
          "@melodic-software/cloud-delegate-mcp",
          "--allow-dispatch",
        ],
        implicitBlocked.io,
      ),
      1,
    );
    assert.ok(implicitBlocked.getStdout().includes("BLOCKED:"));

    const directBinBlocked = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "codex",
          "--name",
          "cloud-delegate",
          "--dry-run",
          "--",
          "cloud-delegate-mcp",
          "--allow-dispatch",
        ],
        directBinBlocked.io,
      ),
      1,
    );
    assert.ok(directBinBlocked.getStdout().includes("BLOCKED:"));

    const presetArgBlocked = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "codex",
          "--preset",
          "cloud-delegate",
          "--arg=--allow-dispatch",
          "--dry-run",
        ],
        presetArgBlocked.io,
      ),
      1,
    );
    assert.ok(presetArgBlocked.getStdout().includes("BLOCKED:"));
    assert.equal(presetArgBlocked.getStderr(), "");

    const presetArgAllowed = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "claude-code",
          "--preset",
          "cloud-delegate",
          "--arg=--allow-dispatch",
          "--dry-run",
        ],
        presetArgAllowed.io,
      ),
      0,
    );
    assert.ok(presetArgAllowed.getStdout().includes("--allow-dispatch"));
  });

  it("enforces ADR 0002 interactive approval for miro-mcp and --preset miro on non-claude harnesses", async () => {
    const claudeCtx = makeIo();
    assert.equal(
      await runCli(
        [
          "register",
          "--harness",
          "claude-code",
          "--name",
          "miro",
          "--",
          "npx",
          "-y",
          "@melodic-software/miro-mcp",
        ],
        claudeCtx.io,
      ),
      0,
    );
    assert.equal(claudeCtx.getStderr(), "");
    assert.equal(claudeCtx.execCalls.length, 1);

    for (const harness of ["codex", "antigravity", "json"] as const) {
      const blocked = makeIo();
      assert.equal(
        await runCli(
          [
            "register",
            "--harness",
            harness,
            "--name",
            "miro",
            "--",
            "npx",
            "-y",
            "@melodic-software/miro-mcp",
          ],
          blocked.io,
        ),
        1,
      );
      assert.ok(blocked.getStderr().includes("--unsafe-allow-unverified-write"));
      assert.equal(blocked.execCalls.length, 0);
      assert.equal(blocked.files.size, 0);

      const allowed = makeIo();
      assert.equal(
        await runCli(
          [
            "register",
            "--harness",
            harness,
            "--name",
            "miro",
            "--unsafe-allow-unverified-write",
            "--",
            "npx",
            "-y",
            "@melodic-software/miro-mcp",
          ],
          allowed.io,
        ),
        0,
      );
      assert.ok(allowed.getStderr().includes("WARNING: Unsafe override"));
    }

    const directBinBlocked = makeIo();
    assert.equal(
      await runCli(
        ["register", "--harness", "codex", "--name", "miro", "--dry-run", "--", "miro-mcp"],
        directBinBlocked.io,
      ),
      1,
    );
    assert.ok(directBinBlocked.getStdout().includes("BLOCKED:"));

    const presetBlocked = makeIo();
    assert.equal(
      await runCli(
        ["register", "--preset", "miro", "--harness", "codex", "--dry-run"],
        presetBlocked.io,
      ),
      1,
    );
    assert.ok(presetBlocked.getStdout().includes("BLOCKED:"));

    const presetClaude = makeIo();
    assert.equal(
      await runCli(
        ["register", "--preset", "miro", "--harness", "claude-code", "--dry-run"],
        presetClaude.io,
      ),
      0,
    );
    assert.ok(presetClaude.getStdout().includes("@melodic-software/miro-mcp"));
  });
});
