import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SKILLS_EXTENSION_ID } from "@melodic-software/mcp-skills";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import type { GitHubPort } from "./ports.ts";
import { createCloudDelegateDescriptor, createCloudDelegateServer } from "./server.ts";

const SkillsListResultSchema = z.object({
  skills: z.array(
    z.object({
      uri: z.string(),
      frontmatter: z.object({ name: z.string(), description: z.string() }),
    }),
  ),
});

const TEST_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: ["acme/demo-app"],
  allowedWorkflows: ["on-ad-hoc-agent.yml"],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
};

function createStubGitHub(): GitHubPort {
  return {
    async dispatchWorkflow() {
      return { workflowRunId: 7777, via: "github" };
    },
    async createIssue() {
      return { number: 42, url: "https://github.com/acme/demo-app/issues/42" };
    },
    async linkSubIssue() {},
    async addIssueLabels() {},
    async getIssueStatus() {
      return {
        number: 42,
        title: "Demo Issue",
        state: "OPEN",
        url: "https://github.com/acme/demo-app/issues/42",
        labels: [],
        subIssues: [],
      };
    },
    async getRunStatus() {
      return {
        id: 7777,
        name: "Agent Run",
        status: "completed",
        conclusion: "success",
        htmlUrl: "https://github.com/acme/demo-app/actions/runs/7777",
        jobs: [],
      };
    },
    async getPrStatus() {
      return {
        number: 5,
        title: "Demo PR",
        state: "OPEN",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        url: "https://github.com/acme/demo-app/pull/5",
      };
    },
    async listIssueArtifacts() {
      return [{ kind: "issue", id: "1", name: "explore.md" }];
    },
    async viewIssueArtifact() {
      return "# Summary";
    },
    async listPrArtifacts() {
      return [];
    },
    async viewPrArtifact() {
      return "";
    },
    async listRunArtifacts() {
      return [];
    },
    async awaitEvent() {
      return { timedOut: false, event: { type: "com.github.pull_request.review.submitted.v1" } };
    },
    async watchRun(req) {
      return { timedOut: false, event: { source: "gh-run-watch", runId: req.runId } };
    },
    async cancelRun() {},
    async deleteRun() {},
  };
}

async function connectServer(allowDispatch: boolean) {
  const logs: string[] = [];
  const server = createCloudDelegateServer({
    allowDispatch,
    config: TEST_CONFIG,
    github: createStubGitHub(),
    log: (line) => logs.push(line),
  });
  const client = new Client({ name: "cloud-delegate-test", version: "0.0.0" });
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

function parseToolJson(result: Awaited<ReturnType<Client["callTool"]>>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }>;
  assert.equal(content[0]?.type, "text");
  return JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("createCloudDelegateServer", () => {
  it("exposes only 5 read-only tools by default and bundles SEP-2640 skill", async () => {
    const { client, logs, close } = await connectServer(false);
    try {
      assert.deepEqual(logs, []);
      const caps = client.getServerCapabilities();
      assert.deepEqual(caps?.extensions?.[SKILLS_EXTENSION_ID], {});

      const listed = await client.listTools();
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort((a, b) => a.localeCompare(b)),
        [
          "await_cloud_event",
          "fetch_cloud_artifact",
          "get_cloud_status",
          "list_cloud_artifacts",
          "list_cloud_targets",
        ],
      );
      for (const tool of listed.tools) {
        assert.equal(tool.annotations?.readOnlyHint, true);
      }

      const resources = await client.listResources();
      assert.equal(resources.resources[0]?.uri, "skill://cloud-delegation/SKILL.md");

      const skills = await client.request(
        { method: "skills/list", params: {} },
        SkillsListResultSchema,
      );
      assert.equal(skills.skills[0]?.frontmatter.name, "cloud-delegation");

      const targets = parseToolJson(
        await client.callTool({ name: "list_cloud_targets", arguments: {} }),
      );
      assert.equal(targets.allowDispatch, false);
      assert.deepEqual(targets.repositories, ["acme/demo-app"]);
    } finally {
      await close();
    }
  });

  it("exposes all 9 tools when allowDispatch is explicitly enabled", async () => {
    const { client, close } = await connectServer(true);
    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, 9);
      assert.ok(listed.tools.some((t) => t.name === "dispatch_cloud_workflow"));
      assert.ok(listed.tools.some((t) => t.name === "delegate_cloud_issue"));
      assert.ok(listed.tools.some((t) => t.name === "cancel_cloud_run"));
      assert.ok(listed.tools.some((t) => t.name === "delete_cloud_run"));

      const dispatched = parseToolJson(
        await client.callTool({
          name: "dispatch_cloud_workflow",
          arguments: {
            repository: "acme/demo-app",
            workflow: "on-ad-hoc-agent.yml",
          },
        }),
      );
      assert.equal(dispatched.workflowRunId, 7777);
    } finally {
      await close();
    }
  });

  it("returns MCP error response when repository is outside allowlist", async () => {
    const { client, close } = await connectServer(false);
    try {
      const result = await client.callTool({
        name: "get_cloud_status",
        arguments: { repository: "acme/not-configured", kind: "issue", id: 1 },
      });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result.content), /allowlist/i);
    } finally {
      await close();
    }
  });
});

describe("createCloudDelegateDescriptor", () => {
  it("omits requiresInteractiveApproval in read-only mode and enforces it when allowDispatch is true", () => {
    const ro = createCloudDelegateDescriptor();
    assert.equal(ro.name, "cloud-delegate");
    assert.equal(ro.capabilities?.requiresInteractiveApproval, undefined);
    assert.equal(ro.capabilities?.eagerContextWarning, true);

    const rw = createCloudDelegateDescriptor({ allowDispatch: true });
    assert.equal(rw.capabilities?.requiresInteractiveApproval, true);
    assert.equal(rw.capabilities?.eagerContextWarning, true);
    assert.equal(rw.transport.kind, "stdio");
    if (rw.transport.kind === "stdio") {
      assert.ok(rw.transport.args.includes("--allow-dispatch"));
    }

    const envRw = createCloudDelegateDescriptor({
      env: { CLOUD_DELEGATE_ALLOW_DISPATCH: "true" },
    });
    assert.equal(envRw.capabilities?.requiresInteractiveApproval, true);

    const argsRw = createCloudDelegateDescriptor({
      args: ["-y", "@melodic-software/cloud-delegate-mcp", "--allow-dispatch"],
    });
    assert.equal(argsRw.capabilities?.requiresInteractiveApproval, true);
  });
});
