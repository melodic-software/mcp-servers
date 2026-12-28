import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SKILLS_EXTENSION_ID } from "@melodic-software/mcp-skills";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import type { ResolvedHostInspectConfig } from "./config.ts";
import type { ExecPort, ExecResult } from "./exec.ts";
import { createHostInspectDescriptor, createHostInspectServer } from "./server.ts";

const SkillsListResultSchema = z.object({
  skills: z.array(
    z.object({
      uri: z.string(),
      frontmatter: z.object({ name: z.string(), description: z.string() }),
    }),
  ),
});

const TEST_CONFIG: ResolvedHostInspectConfig = {
  source: "file",
  configPath: "/srv/targets.json",
  sshCommand: "/usr/bin/ssh",
  defaultTimeoutMs: 5000,
  targets: [
    {
      name: "box-online",
      label: "Online Box",
      transport: "ssh",
      sshHost: "box-online",
      sshCommand: "/usr/bin/ssh",
      os: "linux",
      reposRoot: "/srv/repos",
      worktreeRoots: [],
      timeoutMs: 5000,
    },
    {
      name: "box-offline",
      label: "Offline Box",
      transport: "ssh",
      sshHost: "box-offline",
      sshCommand: "/usr/bin/ssh",
      os: "linux",
      worktreeRoots: [],
      timeoutMs: 5000,
    },
    {
      name: "win-interop",
      label: "Windows Host",
      transport: "wsl-interop",
      sshCommand: "/usr/bin/ssh",
      os: "windows",
      reposRoot: "X:\\workspace",
      worktreeRoots: [],
      timeoutMs: 5000,
    },
  ],
};

function okExec(stdout: string): ExecResult {
  return { stdout, stderr: "", exitCode: 0, timedOut: false };
}

function handleFakePwshExec(args: readonly string[]): ExecResult {
  const encoded = args[args.indexOf("-EncodedCommand") + 1] ?? "";
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  if (script.includes("host-inspect-ok")) {
    return okExec("host-inspect-ok\n");
  }
  if (script.includes("Win32_OperatingSystem")) {
    return okExec(
      JSON.stringify({
        hostname: "WIN-HOST",
        osCaption: "Microsoft Windows 11 Pro",
        osVersion: "10.0.26100",
        uptimeSeconds: 9000,
        cpuCount: 16,
        cpuLoadPercent: 8,
        memTotalMb: 32768,
        memAvailableMb: 20480,
        disks: [{ mount: "C:", totalGb: 900, availableGb: 500, usedPercent: 44.4 }],
        battery: null,
      }),
    );
  }
  if (script.includes("Get-ScheduledTask")) {
    return okExec(
      JSON.stringify({
        vhdx: [{ label: "Ubuntu", fileName: "ext4.vhdx", sizeGb: 24.5, sparse: true }],
        scheduledTasks: {
          available: true,
          totalCount: 2,
          runningCount: 0,
          unhealthyCount: 0,
          tasks: [],
          note: null,
        },
      }),
    );
  }
  if (script.includes("Walk-HygieneDir")) {
    return okExec(
      JSON.stringify({
        scannedCount: 1,
        totalGoneBranches: 2,
        skippedCount: 0,
        accessDeniedCount: 0,
        failedCount: 0,
        unavailableRoot: null,
        repos: [{ path: "X:\\workspace\\demo", goneCount: 2 }],
      }),
    );
  }
  return okExec("===REPO===\tX:\\workspace\\demo\t0\tok\tmain\torigin/main\t0\t0\t0\t2\n");
}

function handleFakeSshExec(args: readonly string[]): ExecResult {
  const hostIndex = args.indexOf("--");
  const host = hostIndex >= 0 ? args[hostIndex + 1] : args.at(-2);
  if (host === "box-offline") {
    return { stdout: "", stderr: "Connection refused", exitCode: 255, timedOut: false };
  }
  const cmd = args.at(-1) ?? "";
  if (cmd.includes("echo host-inspect-ok")) {
    return okExec("host-inspect-ok\n");
  }
  if (cmd.includes("MEM_TOTAL_KB")) {
    return okExec(
      [
        "HOSTNAME=box-online",
        "UNAME=Linux 6.6.0 x86_64",
        "UPTIME=3600.0 7200.0",
        "LOADAVG=0.10 0.20 0.30 1/100 42",
        "CPUS=8",
        "MEM_TOTAL_KB=16384000",
        "MEM_AVAIL_KB=8192000",
        "DISK_ROOT=500000000 100000000 400000000 20%",
      ].join("\n"),
    );
  }
  if (cmd.includes("ps -eo")) {
    return okExec("100 node 12.3 131072 00:10:00\n");
  }
  const b64Match = /printf %s ([A-Za-z0-9+/=]+)/.exec(cmd);
  const decoded = b64Match?.[1] ? Buffer.from(b64Match[1], "base64").toString("utf8") : "";
  if (decoded.includes("SYSTEMD_AVAIL")) {
    const unitTypesMatch = /===SYSTEMD_UNIT_TYPES===\\t%s\\n" '([^']+)'/.exec(decoded);
    const unitTypes = unitTypesMatch?.[1] ?? "service,timer";
    return okExec(
      [
        "===SYSTEMD_AVAIL===\t1",
        `===SYSTEMD_UNIT_TYPES===\t${unitTypes}`,
        "===SYSTEMD_TIMERS===\t3",
        "===GONE===\t/srv/repos/demo\tok\t1",
      ].join("\n"),
    );
  }
  return okExec("===REPO===\t/srv/repos/demo\t0\tok\tfeat/test\t\t1\t0\t0\t1\n");
}

function createFakeExec(): ExecPort {
  return {
    async execFile(file, args) {
      return file === "pwsh.exe" ? handleFakePwshExec(args) : handleFakeSshExec(args);
    },
  };
}

async function connectTestServer() {
  const logs: string[] = [];
  const server = createHostInspectServer({
    config: TEST_CONFIG,
    exec: createFakeExec(),
    log: (line) => logs.push(line),
  });
  const client = new Client({ name: "host-inspect-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    logs,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
    },
  };
}

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): unknown {
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.equal(content[0]?.type, "text");
  return JSON.parse(content[0]?.text ?? "null");
}

async function callToolJson<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  return parseToolJson(await client.callTool({ name, arguments: args })) as T;
}

describe("createHostInspectServer", () => {
  it("registers all 5 read-only tools, SEP-2640 skill, and skill:// resource", async () => {
    const { client, logs, close } = await connectTestServer();
    try {
      assert.deepEqual(logs, []);
      const caps = client.getServerCapabilities();
      assert.ok(caps?.tools !== undefined);
      assert.ok(caps?.resources !== undefined);
      assert.deepEqual(caps?.extensions?.[SKILLS_EXTENSION_ID], {});

      const listed = await client.listTools();
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort((a, b) => a.localeCompare(b)),
        [
          "host_inspect_get_active_processes",
          "host_inspect_get_git_workspaces",
          "host_inspect_get_health",
          "host_inspect_get_hygiene",
          "host_inspect_list_targets",
        ],
      );
      for (const tool of listed.tools) {
        assert.equal(tool.annotations?.readOnlyHint, true);
        assert.ok(tool.outputSchema !== undefined, `expected outputSchema on ${tool.name}`);
      }

      const resources = await client.listResources();
      assert.equal(resources.resources[0]?.uri, "skill://host-inspect/SKILL.md");

      const skills = await client.request(
        { method: "skills/list", params: {} },
        SkillsListResultSchema,
      );
      assert.equal(skills.skills[0]?.frontmatter.name, "host-inspect");
    } finally {
      await close();
    }
  });

  it("queries all targets concurrently and fails soft on offline hosts", async () => {
    const { client, close } = await connectTestServer();
    try {
      const targetsResult = await client.callTool({
        name: "host_inspect_list_targets",
        arguments: { checkReachability: true },
      });
      assert.equal(targetsResult.isError ?? false, false);
      assert.ok(targetsResult.structuredContent !== undefined);
      const targetsJson = parseToolJson(targetsResult) as {
        targets: Array<{ name: string; reachable?: boolean }>;
      };
      assert.equal(targetsJson.targets.find((t) => t.name === "box-online")?.reachable, true);
      assert.equal(targetsJson.targets.find((t) => t.name === "box-offline")?.reachable, false);
      assert.equal(targetsJson.targets.find((t) => t.name === "win-interop")?.reachable, true);

      const healthJson = await callToolJson<{
        results: Array<{ target: string; online: boolean }>;
      }>(client, "host_inspect_get_health", {});
      assert.equal(healthJson.results.length, 3);
      assert.equal(healthJson.results[0]?.online, true);
      assert.equal(healthJson.results[1]?.online, false);
      assert.equal(healthJson.results[2]?.online, true);

      const procJson = await callToolJson<{
        results: Array<{ processes: Array<{ name: string }> }>;
      }>(client, "host_inspect_get_active_processes", { target: "box-online" });
      assert.equal(procJson.results[0]?.processes[0]?.name, "node");

      const wsJson = await callToolJson<{
        results: Array<{ workspaces: Array<{ branch: string; goneBranchCount?: number }> }>;
      }>(client, "host_inspect_get_git_workspaces", { target: "box-online" });
      assert.equal(wsJson.results[0]?.workspaces[0]?.branch, "feat/test");
      assert.equal(wsJson.results[0]?.workspaces[0]?.goneBranchCount, 1);

      const hygieneJson = await callToolJson<{
        results: Array<{
          target: string;
          online: boolean;
          systemdUser?: { totalTimers: number; unitTypes?: readonly string[] };
          vhdx?: { totalCount: number };
          goneBranches?: { totalGoneBranches: number };
        }>;
      }>(client, "host_inspect_get_hygiene", {});
      assert.equal(hygieneJson.results.length, 3);
      assert.equal(hygieneJson.results[0]?.systemdUser?.totalTimers, 3);
      assert.deepEqual(hygieneJson.results[0]?.systemdUser?.unitTypes, ["service", "timer"]);
      assert.equal(hygieneJson.results[0]?.goneBranches?.totalGoneBranches, 1);
      assert.equal(hygieneJson.results[1]?.online, false);
      assert.equal(hygieneJson.results[2]?.vhdx?.totalCount, 1);
      assert.equal(hygieneJson.results[2]?.goneBranches?.totalGoneBranches, 2);

      const scopedHygieneJson = await callToolJson<{
        results: Array<{
          target: string;
          systemdUser?: { unitTypes?: readonly string[] };
        }>;
      }>(client, "host_inspect_get_hygiene", {
        target: "box-online",
        systemdUnitTypes: ["scope", "service", "timer"],
      });
      assert.deepEqual(scopedHygieneJson.results[0]?.systemdUser?.unitTypes, [
        "service",
        "timer",
        "scope",
      ]);

      const invalidUnitTypeResult = await client.callTool({
        name: "host_inspect_get_hygiene",
        arguments: { target: "box-online", systemdUnitTypes: ["invalid-type"] },
      });
      assert.equal(invalidUnitTypeResult.isError, true);

      const emptyUnitTypesResult = await client.callTool({
        name: "host_inspect_get_hygiene",
        arguments: { target: "box-online", systemdUnitTypes: [] },
      });
      assert.equal(emptyUnitTypesResult.isError, true);
    } finally {
      await close();
    }
  });

  it("bounds maxDirtyPaths and threads includeDirtyPaths to the workspace probe", async () => {
    const { client, close } = await connectTestServer();
    try {
      const call = (args: Record<string, unknown>) =>
        client.callTool({
          name: "host_inspect_get_git_workspaces",
          arguments: { target: "box-online", ...args },
        });
      for (const maxDirtyPaths of [0, 101, 1.5]) {
        const result = await call({ includeDirtyPaths: true, maxDirtyPaths });
        assert.equal(result.isError, true, `expected rejection of ${maxDirtyPaths}`);
      }
      const json = parseToolJson(await call({ includeDirtyPaths: true, maxDirtyPaths: 100 })) as {
        results: Array<{ workspaces: Array<{ dirtyPaths?: string[] }> }>;
      };
      assert.ok(Array.isArray(json.results[0]?.workspaces[0]?.dirtyPaths));
    } finally {
      await close();
    }
  });

  it("returns an actionable error for unknown target names", async () => {
    const { client, close } = await connectTestServer();
    try {
      const result = await client.callTool({
        name: "host_inspect_get_health",
        arguments: { target: "unknown-host" },
      });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /unknown target/i);
    } finally {
      await close();
    }
  });
});

describe("createHostInspectDescriptor", () => {
  it("builds a read-only stdio descriptor with requiresInteractiveApproval false", () => {
    const descriptor = createHostInspectDescriptor();
    assert.equal(descriptor.name, "host-inspect");
    assert.equal(descriptor.transport.kind, "stdio");
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, false);
    assert.ok(descriptor.capabilities);
    assert.equal(Object.hasOwn(descriptor.capabilities, "emitsUserInteractionMeta"), false);
    assert.equal(descriptor.capabilities?.eagerContextWarning, true);
  });

  it("honors an explicit approval requirement on the default launch", () => {
    const descriptor = createHostInspectDescriptor({ requiresInteractiveApproval: true });
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, true);
    assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, undefined);
  });

  it("treats even an empty argument override as a custom launch", () => {
    const descriptor = createHostInspectDescriptor({ args: [], emitsUserInteractionMeta: true });
    assert.ok(descriptor.capabilities);
    assert.equal(Object.hasOwn(descriptor.capabilities, "requiresInteractiveApproval"), false);
    assert.equal(descriptor.capabilities.emitsUserInteractionMeta, true);
  });
});
