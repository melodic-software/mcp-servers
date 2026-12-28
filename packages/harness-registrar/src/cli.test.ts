import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createGenericJsonAdapter } from "./adapters/generic-json.ts";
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
    assert.match(ctx.getStdout(), /--emits-user-interaction-meta/);
    assert.match(ctx.getStdout(), /--env, --header, or --wrapper/);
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
      assert.match(blocked.getStderr(), /--emits-user-interaction-meta/);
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

  describe("server approval metadata", () => {
    const register = ["register", "--harness", "claude-code"];
    const flag = "--emits-user-interaction-meta";
    const fromStdin = [...register, "--descriptor", "-"];
    const withDescriptor = (
      emitsUserInteractionMeta?: boolean,
      requiresInteractiveApproval = true,
    ) =>
      makeIo({
        stdinText: JSON.stringify({
          name: "third-party",
          transport: { kind: "stdio", command: "node" },
          capabilities: { requiresInteractiveApproval, emitsUserInteractionMeta },
        }),
      });
    const attestation = /WARNING: .*attest.*_meta\["anthropic\/requiresUserInteraction"\]: true/i;

    for (const dryRun of [true, false]) {
      const args = dryRun ? [...register, "--dry-run"] : register;
      const mode = dryRun ? "plan" : "apply";

      it(`suggests metadata attestation for explicit approval on ${mode}`, async () => {
        const ctx = makeIo();
        assert.equal(
          await runCli(
            [...args, "--name", "custom", "--command", "node", "--requires-interactive-approval"],
            ctx.io,
          ),
          1,
        );
        const output = dryRun ? ctx.getStdout() : ctx.getStderr();
        assert.match(output, /--emits-user-interaction-meta/);
        assert.doesNotMatch(output, /--read-only/);
        assert.deepEqual(ctx.execCalls, []);
      });

      it(`omits attestation warnings for a read-only descriptor on ${mode}`, async () => {
        const ctx = withDescriptor(undefined, false);
        assert.equal(await runCli([...args, "--descriptor", "-", flag], ctx.io), 0);
        assert.doesNotMatch(ctx.getStdout() + ctx.getStderr(), /WARNING/);
      });
    }

    for (const [transport, option, value, forwarded] of [
      [{ kind: "stdio", command: "node" }, "--env", "MODE=write", "MODE=write"],
      [
        { kind: "http", url: "https://mcp.example.com/mcp" },
        "--header",
        "X-Mode=write",
        "X-Mode: write",
      ],
    ] as const) {
      const args = [...fromStdin, option, value];
      const overridden = (
        requiresInteractiveApproval: boolean,
        emitsUserInteractionMeta: boolean,
      ) =>
        makeIo({
          stdinText: JSON.stringify({
            name: "custom",
            transport,
            capabilities: { requiresInteractiveApproval, emitsUserInteractionMeta },
          }),
        });

      it(`requires approval after a descriptor ${option} override and refuses --read-only`, async () => {
        const ctx = overridden(false, true);
        assert.equal(
          await runCli(
            ["register", "--harness", "codex", "--descriptor", "-", option, value],
            ctx.io,
          ),
          1,
        );
        assert.match(ctx.getStderr(), /UNVERIFIED_WRITE_HARNESS/);
        assert.match(ctx.getStderr(), /Registration requires per-call interactive approval/);
        assert.doesNotMatch(ctx.getStderr(), /The descriptor sets/);
        assert.doesNotMatch(ctx.getStderr(), /--read-only/);
        assert.deepEqual(ctx.execCalls, []);

        const conflict = overridden(false, true);
        assert.equal(await runCli([...args, "--read-only"], conflict.io), 1);
        assert.match(conflict.getStderr(), /Cannot use --read-only when overriding/);
        assert.ok(conflict.getStderr().includes(option));
        assert.match(conflict.getStderr(), /Remove --read-only.*regenerate the descriptor/i);
        assert.match(conflict.getStderr(), /INVALID_OPTIONS/);
        assert.deepEqual(conflict.execCalls, []);
      });

      it(`requires fresh metadata attestation after a descriptor ${option} override`, async () => {
        for (const requiresApproval of [true, false]) {
          const ctx = overridden(requiresApproval, true);
          assert.equal(await runCli(args, ctx.io), 1);
          assert.match(ctx.getStderr(), /UNVERIFIED_WRITE_SERVER/);
          assert.match(ctx.getStderr(), /--emits-user-interaction-meta/);
          assert.doesNotMatch(ctx.getStderr(), /--read-only/);
          assert.deepEqual(ctx.execCalls, []);

          const claimed = overridden(requiresApproval, true);
          assert.equal(await runCli([...args, flag], claimed.io), 0, claimed.getStderr());
          assert.match(claimed.getStderr(), attestation);
          assert.ok(claimed.execCalls[0]?.args.includes(forwarded));
        }
      });

      it(`preserves explicit refusal of metadata after a descriptor ${option} override`, async () => {
        const ctx = overridden(true, false);
        assert.equal(await runCli([...args, flag], ctx.io), 1);
        assert.match(ctx.getStderr(), /emitsUserInteractionMeta: false.*INVALID_OPTIONS/);
        assert.deepEqual(ctx.execCalls, []);
      });
    }

    describe("descriptor wrappers", () => {
      const wrapper = ["--wrapper", "env CLOUD_DELEGATE_DISPATCH_ENABLED=true"];
      const wrapped = [...fromStdin, ...wrapper];
      const unsafe = "--unsafe-allow-unverified-write";

      function assertWrappedRefusal(ctx: ReturnType<typeof makeIo>, output: string) {
        assert.match(output, /--read-only/);
        assert.doesNotMatch(output, /explicitly declare capabilities\.requiresInteractiveApproval/);
        assert.deepEqual(ctx.execCalls, []);
        assert.equal(ctx.files.size, 0);
      }

      for (const harness of ["codex", "antigravity", "json", "claude-code"]) {
        const args = ["register", "--harness", harness, "--descriptor", "-"];
        const verified = harness === "claude-code";

        it(`marks the ${harness} plan blocked for inherited read-only and metadata claims`, async () => {
          const ctx = withDescriptor(true, false);
          assert.equal(await runCli([...args, ...wrapper, "--dry-run"], ctx.io), 1);
          assert.match(ctx.getStdout(), /BLOCKED:/);
          assertWrappedRefusal(ctx, ctx.getStdout());
        });

        it(`refuses to apply inherited read-only and metadata claims on ${harness}`, async () => {
          const ctx = withDescriptor(true, false);
          assert.equal(await runCli([...args, ...wrapper], ctx.io), 1);
          assert.match(
            ctx.getStderr(),
            verified ? /UNVERIFIED_WRITE_SERVER/ : /UNVERIFIED_WRITE_HARNESS/,
          );
          assert.equal(ctx.getStdout(), "");
          assertWrappedRefusal(ctx, ctx.getStderr());
        });

        it(`accepts a fresh read-only claim for a secret launcher on ${harness}`, async () => {
          const ctx = withDescriptor(undefined, false);
          const flags = ["--wrapper", "op run --", "--read-only"];
          assert.equal(await runCli([...args, ...flags], ctx.io), 0, ctx.getStderr());
          assert.equal(ctx.getStderr().includes("WARNING: Unverified read-only claim"), !verified);
        });

        it(`warns when overriding safety for a wrapped read-only descriptor on ${harness}`, async () => {
          const ctx = withDescriptor(true, false);
          assert.equal(await runCli([...args, ...wrapper, unsafe], ctx.io), 0, ctx.getStderr());
          assert.match(ctx.getStderr(), /WARNING: Unsafe override.*emitsUserInteractionMeta/);
        });
      }

      it("requires fresh metadata or a warned unsafe override for wrapped writes", async () => {
        const blocked = withDescriptor(true);
        assert.equal(await runCli(wrapped, blocked.io), 1);
        assert.match(blocked.getStderr(), /UNVERIFIED_WRITE_SERVER/);
        assert.match(blocked.getStderr(), /--emits-user-interaction-meta/);
        assert.doesNotMatch(blocked.getStderr(), /--read-only/);
        assert.deepEqual(blocked.execCalls, []);

        const claimed = withDescriptor(true);
        assert.equal(await runCli([...wrapped, flag], claimed.io), 0, claimed.getStderr());
        assert.match(claimed.getStderr(), attestation);
        assert.deepEqual(claimed.execCalls[0]?.args.slice(-3), [
          "env",
          "CLOUD_DELEGATE_DISPATCH_ENABLED=true",
          "node",
        ]);

        const overridden = withDescriptor(true);
        assert.equal(await runCli([...wrapped, unsafe], overridden.io), 0);
        assert.match(overridden.getStderr(), /WARNING: Unsafe override.*emitsUserInteractionMeta/);
        assert.equal(overridden.execCalls.length, 1);
      });

      it("preserves stricter declarations and the --env restriction", async () => {
        for (const extra of [[], [unsafe]]) {
          const write = withDescriptor(true);
          assert.equal(await runCli([...wrapped, "--read-only", ...extra], write.io), 1);
          assert.match(write.getStderr(), /requiresInteractiveApproval: true.*Remove --read-only/);
          assert.deepEqual(write.execCalls, []);
        }

        const noMeta = withDescriptor(false);
        assert.equal(await runCli([...wrapped, flag], noMeta.io), 1);
        assert.match(noMeta.getStderr(), /emitsUserInteractionMeta: false.*INVALID_OPTIONS/);
        assert.deepEqual(noMeta.execCalls, []);

        const env = withDescriptor(true, false);
        assert.equal(await runCli([...wrapped, "--env", "MODE=write", "--read-only"], env.io), 1);
        assert.match(env.getStderr(), /Cannot use --read-only when overriding stdio --env/);
        assert.deepEqual(env.execCalls, []);
      });

      it("ignores blank wrappers and resets claims for repeated wrapper tokens", async () => {
        const blank = withDescriptor(true);
        assert.equal(await runCli([...fromStdin, "--wrapper", "   "], blank.io), 0);
        assert.equal(blank.getStderr(), "");
        const repeated = withDescriptor(true, false);
        const args = [...fromStdin, "--wrapper", "env", "--wrapper", "MODE=write"];
        assert.equal(await runCli(args, repeated.io), 1);
        assert.match(repeated.getStderr(), /UNVERIFIED_WRITE_SERVER/);
        assert.deepEqual(repeated.execCalls, []);
      });
    });

    function assertUndeclaredWriteHints(output: string) {
      assert.match(output, /"claude-code".*"custom".*capabilities\.emitsUserInteractionMeta: true/);
      assert.match(output, /--read-only.*--emits-user-interaction-meta/);
    }

    for (const transport of [
      ["--command", "node"],
      ["--url", "https://mcp.example.com/mcp"],
    ]) {
      const args = [...register, "--name", "custom", ...transport];

      it(`shows safe next steps in blocked plans for undeclared ${transport[0]} writes`, async () => {
        const ctx = makeIo();
        assert.equal(await runCli([...args, "--dry-run"], ctx.io), 1);
        assert.match(ctx.getStdout(), /BLOCKED:/);
        assertUndeclaredWriteHints(ctx.getStdout());
        assert.deepEqual(ctx.execCalls, []);
      });

      it(`refuses undeclared ${transport[0]} writes on apply with safe next steps`, async () => {
        const ctx = makeIo();
        assert.equal(await runCli(args, ctx.io), 1);
        assert.match(ctx.getStderr(), /UNVERIFIED_WRITE_SERVER/);
        assertUndeclaredWriteHints(ctx.getStderr());
        assert.deepEqual(ctx.execCalls, []);
      });

      it(`warns about caller attestation for ${transport[0]} on plan and apply`, async () => {
        const dryRun = makeIo();
        assert.equal(await runCli([...args, flag, "--dry-run"], dryRun.io), 0);
        assert.match(dryRun.getStdout(), attestation);
        assert.deepEqual(dryRun.execCalls, []);
        const ctx = makeIo();
        assert.equal(await runCli([...args, flag], ctx.io), 0);
        assert.match(ctx.getStderr(), attestation);
        assert.equal(ctx.execCalls.length, 1);
      });
    }

    it("keeps the harness requirement when the caller attests metadata emission", async () => {
      const ctx = makeIo();
      const args = [
        "register",
        "--harness",
        "codex",
        "--name",
        "custom",
        "--command",
        "node",
        flag,
      ];
      assert.equal(await runCli(args, ctx.io), 1);
      assert.match(ctx.getStderr(), /harness "codex"/i);
      assert.match(ctx.getStderr(), /UNVERIFIED_WRITE_HARNESS/);
      assert.deepEqual(ctx.execCalls, []);
      const unsafe = makeIo();
      assert.equal(await runCli([...args, "--unsafe-allow-unverified-write"], unsafe.io), 0);
      assert.match(unsafe.getStderr(), /WARNING: Unsafe override/);
      assert.doesNotMatch(unsafe.getStderr(), attestation);
    });

    it("blocks missing or explicitly false emission without suggesting a read-only downgrade", async () => {
      for (const emission of [undefined, false]) {
        const ctx = withDescriptor(emission);
        assert.equal(await runCli(fromStdin, ctx.io), 1);
        assert.match(ctx.getStderr(), /server "third-party".*emitsUserInteractionMeta/);
        assert.match(ctx.getStderr(), /UNVERIFIED_WRITE_SERVER/);
        assert.doesNotMatch(ctx.getStderr(), /--read-only/);
        assert.equal(ctx.getStderr().includes(flag), emission === undefined);
        assert.deepEqual(ctx.execCalls, []);
      }
    });

    it("warns only when the caller supplies the missing declaration", async () => {
      const claimed = withDescriptor();
      assert.equal(await runCli([...fromStdin, flag], claimed.io), 0);
      assert.match(claimed.getStderr(), attestation);
      const verified = withDescriptor(true);
      assert.equal(await runCli([...fromStdin, flag], verified.io), 0);
      assert.equal(verified.getStderr(), "");
    });

    it("rejects conflicting read-only and metadata claims", async () => {
      const ctx = makeIo();
      assert.equal(
        await runCli(
          [...register, "--name", "demo", "--command", "node", "--read-only", flag],
          ctx.io,
        ),
        1,
      );
      assert.match(
        ctx.getStderr(),
        /Cannot combine --read-only with --emits-user-interaction-meta/,
      );
      assert.match(ctx.getStderr(), /INVALID_OPTIONS/);
      assert.deepEqual(ctx.execCalls, []);
    });

    it("rejects attestation over explicit false but permits a warned unsafe override", async () => {
      const ctx = withDescriptor(false);
      assert.equal(await runCli([...fromStdin, flag], ctx.io), 1);
      assert.match(
        ctx.getStderr(),
        /emitsUserInteractionMeta: false.*regenerate.*--unsafe-allow-unverified-write/i,
      );
      assert.match(ctx.getStderr(), /INVALID_OPTIONS/);
      assert.deepEqual(ctx.execCalls, []);
      const unsafe = withDescriptor(false);
      assert.equal(await runCli([...fromStdin, "--unsafe-allow-unverified-write"], unsafe.io), 0);
      assert.match(unsafe.getStderr(), /WARNING: Unsafe override.*emitsUserInteractionMeta/);
      assert.equal(unsafe.execCalls.length, 1);
    });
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
        emitsUserInteractionMeta: true,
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
      assert.match(downgrade.getStderr(), /Remove --read-only.*--unsafe-allow-unverified-write/);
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
          "--emits-user-interaction-meta",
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

  it("warns on --read-only when a JavaScript adapter claims approval with a string", async () => {
    const adapter = {
      ...createGenericJsonAdapter(),
      supportsInteractiveApproval: "false" as unknown as boolean,
    };
    const ctx = makeIo({ adapters: [adapter] });
    const code = await runCli(
      ["register", "--harness", adapter.id, "--name", "demo", "--read-only", "--", "node"],
      ctx.io,
    );
    assert.equal(code, 0, ctx.getStderr());
    assert.match(ctx.getStderr(), /WARNING: Unverified read-only claim/);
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
        "--emits-user-interaction-meta",
        "--",
        "node",
        "srv.js",
      ],
      ctx.io,
    );
    assert.equal(code, 0, ctx.getStderr());
    assert.equal(ctx.getStdout(), "acme:demo\n");
    assert.match(ctx.getStderr(), /WARNING: .*attest/i);
  });
});
