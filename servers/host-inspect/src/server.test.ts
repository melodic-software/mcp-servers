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
  ],
};

function createFakeExec(): ExecPort {
  const ok = (stdout: string): ExecResult => ({
    stdout,
    stderr: "",
    exitCode: 0,
    timedOut: false,
  });
  return {
    async execFile(_file, args) {
      const hostIndex = args.indexOf("--");
      const host = hostIndex >= 0 ? args[hostIndex + 1] : args.at(-2);
      if (host === "box-offline") {
        return { stdout: "", stderr: "Connection refused", exitCode: 255, timedOut: false };
      }
      const cmd = args.at(-1) ?? "";
      if (cmd.includes("echo host-inspect-ok")) {
        return ok("host-inspect-ok\n");
      }
      if (cmd.includes("MEM_TOTAL_KB")) {
        return ok(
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
        return ok("100 node 12.3 131072 00:10:00\n");
      }
      return ok("===REPO===\t/srv/repos/demo\t0\tok\tfeat/test\t\t1\t0\t0\t\n");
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
  it("registers all 4 read-only tools, SEP-2640 skill, and skill:// resource", async () => {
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
        ["get_active_processes", "get_git_workspaces", "get_host_health", "list_targets"],
      );
      for (const tool of listed.tools) {
        assert.equal(tool.annotations?.readOnlyHint, true);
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
        name: "list_targets",
        arguments: { checkReachability: true },
      });
      assert.equal(targetsResult.isError ?? false, false);
      const targetsJson = parseToolJson(targetsResult) as {
        targets: Array<{ name: string; reachable?: boolean }>;
      };
      assert.equal(targetsJson.targets.find((t) => t.name === "box-online")?.reachable, true);
      assert.equal(targetsJson.targets.find((t) => t.name === "box-offline")?.reachable, false);

      const healthJson = await callToolJson<{
        results: Array<{ target: string; online: boolean }>;
      }>(client, "get_host_health", {});
      assert.equal(healthJson.results.length, 2);
      assert.equal(healthJson.results[0]?.online, true);
      assert.equal(healthJson.results[1]?.online, false);

      const procJson = await callToolJson<{
        results: Array<{ processes: Array<{ name: string }> }>;
      }>(client, "get_active_processes", { target: "box-online" });
      assert.equal(procJson.results[0]?.processes[0]?.name, "node");

      const wsJson = await callToolJson<{
        results: Array<{ workspaces: Array<{ branch: string }> }>;
      }>(client, "get_git_workspaces", { target: "box-online" });
      assert.equal(wsJson.results[0]?.workspaces[0]?.branch, "feat/test");
    } finally {
      await close();
    }
  });

  it("returns an actionable error for unknown target names", async () => {
    const { client, close } = await connectTestServer();
    try {
      const result = await client.callTool({
        name: "get_host_health",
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
  it("builds a read-only stdio descriptor without requiresInteractiveApproval", () => {
    const descriptor = createHostInspectDescriptor();
    assert.equal(descriptor.name, "host-inspect");
    assert.equal(descriptor.transport.kind, "stdio");
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, undefined);
    assert.equal(descriptor.capabilities?.eagerContextWarning, true);
  });
});
