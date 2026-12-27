import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SKILLS_EXTENSION_ID } from "@melodic-software/mcp-skills";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import type { ResolvedCloudDelegateConfig } from "./config.ts";
import type { GitHubPort } from "./port-types.ts";
import {
  createCloudDelegateDescriptor,
  createCloudDelegateServer,
  REQUIRES_USER_INTERACTION_KEY,
} from "./server.ts";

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

function createStubGitHub(capturedDispatches?: Record<string, string>[]): GitHubPort {
  return {
    async getRepositoryMetadata(req) {
      return {
        id: req.repository === "acme/lib-a" ? 801 : 800,
        visibility: "private",
        isPrivate: true,
      };
    },
    async dispatchWorkflow(req) {
      capturedDispatches?.push({ ...req.inputs });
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
        labelsTruncated: false,
        subIssues: [],
        subIssuesTruncated: false,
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
      return { timedOut: false, event: { source: "run-status-check", runId: req.runId } };
    },
    async listRunJobs() {
      return [];
    },
    async cancelRun() {},
    async deleteRun() {},
  };
}

async function connectServer(opts: {
  readonly allowDispatch?: boolean;
  readonly allowDelete?: boolean;
  readonly capturedDispatches?: Record<string, string>[];
}) {
  const logs: string[] = [];
  const server = createCloudDelegateServer({
    allowDispatch: opts.allowDispatch,
    allowDelete: opts.allowDelete,
    config: TEST_CONFIG,
    github: createStubGitHub(opts.capturedDispatches),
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
    const { client, logs, close } = await connectServer({});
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
        assert.equal(tool._meta?.[REQUIRES_USER_INTERACTION_KEY], undefined);
      }

      const resources = await client.listResources();
      assert.equal(resources.resources[0]?.uri, "skill://cloud-delegation/SKILL.md");

      const skills = await client.request(
        { method: "skills/list", params: {} },
        SkillsListResultSchema,
      );
      assert.equal(skills.skills[0]?.frontmatter.name, "cloud-delegation");
    } finally {
      await close();
    }
  });

  it("separates allowDispatch (8 tools) from destructive allowDelete (9 tools)", async () => {
    const dispatchOnly = await connectServer({ allowDispatch: true });
    try {
      const listed = await dispatchOnly.client.listTools();
      assert.equal(listed.tools.length, 8);
      assert.ok(listed.tools.some((t) => t.name === "dispatch_cloud_workflow"));
      assert.ok(listed.tools.some((t) => t.name === "delegate_cloud_issue"));
      assert.ok(listed.tools.some((t) => t.name === "cancel_cloud_run"));
      assert.equal(
        listed.tools.some((t) => t.name === "delete_cloud_run"),
        false,
      );
    } finally {
      await dispatchOnly.close();
    }

    const withDelete = await connectServer({ allowDispatch: true, allowDelete: true });
    try {
      const listed = await withDelete.client.listTools();
      assert.equal(listed.tools.length, 9);
      const delTool = listed.tools.find((t) => t.name === "delete_cloud_run");
      assert.ok(delTool !== undefined);
      assert.match(delTool.description ?? "", /IRREVERSIBLE/);
    } finally {
      await withDelete.close();
    }
  });

  it("attaches anthropic/requiresUserInteraction _meta to every non-read-only tool and omits it on read-only tools", async () => {
    const { client, close } = await connectServer({ allowDispatch: true, allowDelete: true });
    try {
      const listed = await client.listTools();
      const isReadOnly = (tool: (typeof listed.tools)[number]): boolean =>
        typeof tool.annotations?.readOnlyHint === "boolean" && tool.annotations.readOnlyHint;
      const mutating = listed.tools.filter((tool) => !isReadOnly(tool));
      const readOnly = listed.tools.filter((tool) => isReadOnly(tool));

      assert.deepEqual(
        mutating.map((tool) => tool.name).sort((a, b) => a.localeCompare(b)),
        ["cancel_cloud_run", "delegate_cloud_issue", "delete_cloud_run", "dispatch_cloud_workflow"],
      );
      assert.equal(readOnly.length, 5);

      for (const tool of mutating) {
        assert.strictEqual(
          tool._meta?.[REQUIRES_USER_INTERACTION_KEY],
          true,
          `${tool.name} must require interactive user approval`,
        );
      }
      for (const tool of readOnly) {
        assert.equal(
          tool._meta?.[REQUIRES_USER_INTERACTION_KEY],
          undefined,
          `${tool.name} is read-only and must not require user interaction`,
        );
      }
    } finally {
      await close();
    }
  });

  it("returns structured diagnostic JSON on allowlist denial", async () => {
    const { client, close } = await connectServer({});
    try {
      const result = await client.callTool({
        name: "get_cloud_status",
        arguments: { repository: "acme/not-configured", kind: "issue", id: 1 },
      });
      assert.equal(result.isError, true);
      const diag = parseToolJson(result);
      assert.equal(diag.code, "ALLOWLIST_DENIED");
      assert.ok(typeof diag.hint === "string" && diag.hint.length > 0);
    } finally {
      await close();
    }
  });

  it("exposes contextRepos and prefetchUrls on dispatch_cloud_workflow and resolves repo IDs", async () => {
    const capturedDispatches: Record<string, string>[] = [];
    const { client, close } = await connectServer({ allowDispatch: true, capturedDispatches });
    try {
      const tools = await client.listTools();
      const dispatchTool = tools.tools.find((t) => t.name === "dispatch_cloud_workflow");
      const props = (dispatchTool?.inputSchema.properties ?? {}) as Record<string, unknown>;
      assert.ok("contextRepos" in props);
      assert.ok("prefetchUrls" in props);

      const res = await client.callTool({
        name: "dispatch_cloud_workflow",
        arguments: {
          repository: "acme/demo-app",
          workflow: "on-ad-hoc-agent.yml",
          contextRepos: ["acme/lib-a"],
          prefetchUrls: ["https://docs.github.com/en/actions"],
        },
      });
      assert.equal(res.isError, undefined);
      assert.equal(capturedDispatches[0]?.context_repos, "acme/lib-a");
      assert.equal(capturedDispatches[0]?.context_repo_ids, "801");
      assert.equal(capturedDispatches[0]?.prefetch_urls, "https://docs.github.com/en/actions");
    } finally {
      await close();
    }
  });

  it("caps fetch_cloud_artifact responses via maxChars and exposes truncation metadata", async () => {
    const { client, close } = await connectServer({});
    try {
      const res = await client.callTool({
        name: "fetch_cloud_artifact",
        arguments: {
          repository: "acme/demo-app",
          kind: "issue",
          id: 42,
          artifactId: 1,
          maxChars: 4,
        },
      });
      assert.equal(res.isError, undefined);
      const payload = parseToolJson(res);
      assert.equal(payload.content, "# Su");
      assert.equal(payload.truncated, true);
      assert.equal(payload.totalChars, 9);
      assert.equal(payload.totalBytes, 9);
      assert.equal(payload.maxChars, 4);
      assert.match(String(payload.guidance), /truncated/i);
    } finally {
      await close();
    }
  });
});

describe("createCloudDelegateDescriptor", () => {
  it("enforces requiresInteractiveApproval for allowDispatch, allowDelete, env, and custom args", () => {
    assert.equal(createCloudDelegateDescriptor().capabilities?.requiresInteractiveApproval, false);
    assert.equal(
      createCloudDelegateDescriptor({ allowDispatch: true }).capabilities
        ?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ allowDelete: true }).capabilities
        ?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_DISPATCH_ENABLED: "true" } })
        .capabilities?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_DELETE_ENABLED: "true" } }).capabilities
        ?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_DISPATCH_ENABLED: "TRUE" } })
        .capabilities?.requiresInteractiveApproval,
      false,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_DISPATCH_ENABLED: "1" } }).capabilities
        ?.requiresInteractiveApproval,
      false,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_ALLOW_DISPATCH: "true" } }).capabilities
        ?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_ALLOW_DISPATCH: " TRUE " } })
        .capabilities?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_ALLOW_DELETE: "true" } }).capabilities
        ?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({ env: { CLOUD_DELEGATE_ALLOW_DELETE: "True" } }).capabilities
        ?.requiresInteractiveApproval,
      true,
    );
    assert.equal(
      createCloudDelegateDescriptor({
        env: {
          CLOUD_DELEGATE_DISPATCH_ENABLED: "false",
          CLOUD_DELEGATE_ALLOW_DISPATCH: "true",
        },
      }).capabilities?.requiresInteractiveApproval,
      false,
    );
    assert.equal(
      createCloudDelegateDescriptor({
        env: {
          CLOUD_DELEGATE_DELETE_ENABLED: "false",
          CLOUD_DELEGATE_ALLOW_DELETE: "true",
        },
      }).capabilities?.requiresInteractiveApproval,
      false,
    );
    assert.equal(
      createCloudDelegateDescriptor({
        args: ["-y", "@melodic-software/cloud-delegate-mcp", "--allow-delete"],
      }).capabilities?.requiresInteractiveApproval,
      true,
    );
  });
});
