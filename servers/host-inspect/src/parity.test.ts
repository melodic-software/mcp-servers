import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { CLI_VERSION, HELP_TEXT, runCli, WORKSPACE_PROBE_SCHEMA_VERSION } from "./cli.ts";
import type { ResolvedHostInspectConfig } from "./config.ts";
import { type ExecPort, formatExecError, runSshProbe } from "./exec.ts";
import type { GitWorkspacesResult } from "./probes/workspaces.ts";
import { createHostInspectServer } from "./server.ts";

const PACKAGE_JSON_PATH = fileURLToPath(new URL("../package.json", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("./server.ts", import.meta.url));
const EXPECTED_MAX_REPOS = 250;

function parityConfig(): ResolvedHostInspectConfig {
  return {
    source: "file",
    configPath: "/srv/targets.json",
    sshCommand: "ssh",
    defaultTimeoutMs: 5000,
    targets: [
      {
        name: "own-wsl",
        label: "Own (WSL)",
        transport: "wsl-exec",
        sshCommand: "ssh",
        wslDistro: "Ubuntu-26.04",
        wslCommand: "wsl.exe",
        os: "linux",
        reposRoot: "/srv/repos",
        worktreeRoots: ["/srv/worktrees"],
        timeoutMs: 5000,
      },
    ],
  };
}

describe("host-inspect CLI and MCP parity", () => {
  it("keeps package.json version/bin, HELP_TEXT flags, and server.ts workspace tool aligned", async () => {
    const [pkgRaw, serverSource] = await Promise.all([
      readFile(PACKAGE_JSON_PATH, "utf8"),
      readFile(SERVER_PATH, "utf8"),
    ]);
    const pkg = JSON.parse(pkgRaw) as { version?: string; bin?: Record<string, string> };

    assert.equal(CLI_VERSION, pkg.version);
    assert.equal(pkg.bin?.["host-inspect-cli"], "./dist/cli-bin.js");
    assert.equal(pkg.bin?.["host-inspect-mcp"], "./dist/index.js");
    assert.equal(WORKSPACE_PROBE_SCHEMA_VERSION, "preflight.workspace-probe.v1");

    assert.ok(serverSource.includes("host_inspect_get_git_workspaces"));
    assert.ok(serverSource.includes("includeClean"));
    assert.ok(serverSource.includes("maxRepos"));

    for (const flag of [
      "--config",
      "--version",
      "--help",
      "--format",
      "--target",
      "--repo-slug",
      "--include-clean",
      "--max-repos",
      "--timeout-ms",
    ]) {
      assert.ok(HELP_TEXT.includes(flag), `HELP_TEXT missing ${flag}`);
    }
  });

  it("produces identical workspace results between CLI --format json and MCP host_inspect_get_git_workspaces, and supports wsl-exec reachability", async () => {
    const calls: {
      file: string;
      args: readonly string[];
      env?: Readonly<Record<string, string>>;
    }[] = [];
    const exec: ExecPort = {
      async execFile(file, args, options) {
        calls.push({ file, args, ...(options.env === undefined ? {} : { env: options.env }) });
        const script = args.at(-1) ?? "";
        if (script.includes("host-inspect-ok")) {
          return { stdout: "host-inspect-ok\n", stderr: "", exitCode: 0, timedOut: false };
        }
        return {
          stdout: Array.from(
            { length: EXPECTED_MAX_REPOS + 1 },
            (_, i) =>
              `===REPO===\t/srv/repos/github.com/acme/widget-${i}\t0\tok\tfeat/parity\torigin/feat/parity\t2\t1\t3\t0\n`,
          ).join(""),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };
    const config = parityConfig();

    let cliStdout = "";
    const exitCode = await runCli(["workspaces", "--format", "json"], {
      config,
      exec,
      io: {
        stdout: (text) => {
          cliStdout += text;
        },
        stderr: () => {},
      },
    });
    assert.equal(exitCode, 0);
    const cliPayload = JSON.parse(cliStdout) as { results: GitWorkspacesResult[] };
    const [result] = cliPayload.results;
    assert.equal(result?.scannedCount, EXPECTED_MAX_REPOS);
    assert.equal(result.workspaces.length, EXPECTED_MAX_REPOS);
    assert.equal(result.truncated, true);
    assert.equal(result.partial, true);

    const server = createHostInspectServer({ config, exec });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "parity-test", version: "1.0.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const tool = (await client.listTools()).tools.find(
        (entry) => entry.name === "host_inspect_get_git_workspaces",
      );
      assert.match(tool?.description ?? "", /truncated/);
      assert.partialDeepStrictEqual(tool?.inputSchema.properties, {
        maxRepos: { default: EXPECTED_MAX_REPOS },
      });
      assert.partialDeepStrictEqual(tool?.outputSchema?.properties, {
        results: { items: { properties: { truncated: { type: "boolean" } } } },
      });
      assert.ok(HELP_TEXT.includes(String(EXPECTED_MAX_REPOS)));
      const mcpWs = await client.callTool({
        name: "host_inspect_get_git_workspaces",
        arguments: {},
      });
      const mcpWsText = (mcpWs.content as { type: string; text: string }[])[0]?.text ?? "";
      const mcpPayload = JSON.parse(mcpWsText) as { results: GitWorkspacesResult[] };

      const normalize = (rows: typeof cliPayload.results) =>
        rows.map((row) => ({ ...row, durationMs: 0 }));
      assert.deepEqual(normalize(cliPayload.results), normalize(mcpPayload.results));

      const mcpTargets = await client.callTool({
        name: "host_inspect_list_targets",
        arguments: { checkReachability: true },
      });
      const mcpTargetsText =
        (mcpTargets.content as { type: string; text: string }[])[0]?.text ?? "";
      const targetsPayload = JSON.parse(mcpTargetsText) as {
        targets: { name: string; reachable?: boolean }[];
      };
      assert.equal(targetsPayload.targets[0]?.name, "own-wsl");
      assert.equal(targetsPayload.targets[0]?.reachable, true);

      const [wslTarget] = config.targets;
      assert.ok(wslTarget !== undefined);
      const directProbe = await runSshProbe(exec, wslTarget, "echo host-inspect-ok");
      assert.equal(directProbe.exitCode, 0);
      assert.ok(calls.every((call) => call.file === "wsl.exe" && call.env?.WSL_UTF8 === "1"));

      assert.equal(
        formatExecError({
          stdout: "local\tcredential.helper=store\n",
          stderr: "",
          exitCode: 1,
          timedOut: false,
        }),
        "Probe exited with code 1.",
      );
      assert.equal(
        formatExecError(
          {
            stdout: "There is no distribution with the supplied name.\n",
            stderr: "",
            exitCode: 1,
            timedOut: false,
          },
          { includeStdoutFallback: true },
        ),
        "There is no distribution with the supplied name.",
      );
      const wslFailExec: ExecPort = {
        async execFile() {
          return {
            stdout: "There is no distribution with the supplied name.\n",
            stderr: "",
            exitCode: 1,
            timedOut: false,
          };
        },
      };
      const wslFailRes = await runSshProbe(wslFailExec, wslTarget, "echo host-inspect-ok");
      assert.equal(formatExecError(wslFailRes), "There is no distribution with the supplied name.");

      assert.equal(
        formatExecError({
          stdout: "",
          stderr: "",
          exitCode: null,
          timedOut: true,
          elapsedMs: 20_005,
          timeoutMs: 20_000,
        }),
        "Probe timed out before target responded (elapsedMs=20005, timeoutMs=20000).",
      );
      assert.equal(
        formatExecError(
          { stdout: "", stderr: "", exitCode: null, timedOut: true },
          { timeoutMs: 15_000 },
        ),
        "Probe timed out before target responded (timeoutMs=15000).",
      );
      const wslTimeoutExec: ExecPort = {
        async execFile() {
          return { stdout: "", stderr: "", exitCode: null, timedOut: true };
        },
      };
      const wslTimeoutRes = await runSshProbe(wslTimeoutExec, wslTarget, "sleep 30");
      assert.equal(wslTimeoutRes.timeoutMs, wslTarget.timeoutMs);
      assert.equal(typeof wslTimeoutRes.elapsedMs, "number");
      assert.match(
        formatExecError(wslTimeoutRes),
        new RegExp(`elapsedMs=\\d+, timeoutMs=${wslTarget.timeoutMs}`),
      );
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
