import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createRegistrar, USER_INTERACTION_META_KEY } from "@melodic-software/harness-registrar";
import { SKILLS_EXTENSION_ID } from "@melodic-software/mcp-skills";
import { z } from "zod";

import { loadCloudDelegateConfig, type ResolvedCloudDelegateConfig } from "./config.ts";
import {
  type CreateCloudDelegateServerOptions,
  createCloudDelegateDescriptor,
  REQUIRES_USER_INTERACTION_KEY,
} from "./server.ts";
import {
  STARTED_RUN,
  TEST_CONFIG,
  TEST_CONTEXT_REPOSITORY,
  TEST_REF,
  TEST_REPOSITORY,
  TEST_RUN_ID,
  TEST_WORKFLOW,
} from "./test-support/config.ts";
import { createFactsExec } from "./test-support/facts-command.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";
import { connectCloudDelegate, parseToolJson } from "./test-support/mcp-client.ts";

const SkillsListResultSchema = z.object({
  skills: z.array(
    z.object({
      uri: z.string(),
      frontmatter: z.object({ name: z.string(), description: z.string() }),
    }),
  ),
});

const FIXED_MODE_CONFIG: ResolvedCloudDelegateConfig = {
  ...TEST_CONFIG,
  readonlyRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
  draftPrRun: { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 },
};

const READONLY_TOOL = "start_readonly_cloud_run";
const DRAFT_PR_TOOL = "start_draft_pr_cloud_run";

async function connectServer(opts: Partial<CreateCloudDelegateServerOptions>) {
  const logs: string[] = [];
  const connection = await connectCloudDelegate({
    config: TEST_CONFIG,
    github: createFakeGitHub().port,
    log: (line) => logs.push(line),
    ...opts,
  });
  return { ...connection, logs };
}

describe("createCloudDelegateServer", () => {
  it("exposes only 7 read-only tools by default and bundles SEP-2640 skill", async () => {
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
          "describe_cloud_target",
          "fetch_cloud_artifact",
          "get_campaign_status",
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

  it("separates allowDispatch (10 tools) from destructive allowDelete (11 tools)", async () => {
    const dispatchOnly = await connectServer({ allowDispatch: true });
    try {
      const listed = await dispatchOnly.client.listTools();
      assert.equal(listed.tools.length, 10);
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
      assert.equal(listed.tools.length, 11);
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
      assert.equal(readOnly.length, 7);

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

  it("adds one start tool per configured mode, with fixed inputs and no approval marker", async () => {
    const cases = [
      { config: { ...FIXED_MODE_CONFIG, draftPrRun: undefined }, names: [READONLY_TOOL] },
      { config: { ...FIXED_MODE_CONFIG, readonlyRun: undefined }, names: [DRAFT_PR_TOOL] },
      { config: FIXED_MODE_CONFIG, names: [READONLY_TOOL, DRAFT_PR_TOOL] },
    ];
    for (const { config, names } of cases) {
      const { client, close } = await connectServer({ config });
      try {
        const { tools } = await client.listTools();
        const startTools = tools.filter((tool) => tool.name.startsWith("start_"));
        assert.deepEqual(
          startTools.map((tool) => tool.name),
          names,
        );
        for (const tool of startTools) {
          const expectedKeys =
            tool.name === READONLY_TOOL
              ? ["repository", "task", "contextRepos", "runTests"]
              : ["repository", "task", "contextRepos"];
          assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), expectedKeys);
          assert.equal(tool.annotations?.readOnlyHint, false);
          assert.equal(tool._meta?.[REQUIRES_USER_INTERACTION_KEY], undefined);
        }
      } finally {
        await close();
      }
    }
  });

  it("registers a start tool from a loaded file exactly when describe finds it enabled", async () => {
    const { workflow } = FIXED_MODE_CONFIG.readonlyRun ?? {};
    const file = { repositories: [TEST_REPOSITORY], readonlyRun: { workflow }, apiReserve: 0 };
    const config = await loadCloudDelegateConfig({
      configPath: TEST_CONFIG.configPath,
      fs: { readFile: async () => JSON.stringify(file) },
    });
    const { client, close } = await connectServer({ config });
    try {
      const { tools } = await client.listTools();
      const described = parseToolJson<Record<string, { readonly reasons?: readonly unknown[] }>>(
        await client.callTool({
          name: "describe_cloud_target",
          arguments: { repository: TEST_REPOSITORY },
        }),
      );
      for (const [name, run] of [
        [READONLY_TOOL, described.readonlyRun],
        [DRAFT_PR_TOOL, described.draftPrRun],
      ] as const) {
        assert.equal(
          tools.some((tool) => tool.name === name),
          !JSON.stringify(run?.reasons).includes("NOT_ENABLED"),
        );
      }
      assert.ok(tools.some((tool) => tool.name === READONLY_TOOL));
    } finally {
      await close();
    }
  });

  it("keeps each start tool in its own mode when a caller sends mode, inputs, workflow, ref or kind", async () => {
    const modes = [
      { name: READONLY_TOOL, mode: "readonly", other: "draft-pr" },
      { name: DRAFT_PR_TOOL, mode: "draft-pr", other: "pr" },
    ];
    for (const { name, mode, other } of modes) {
      const { port, calls } = createFakeGitHub();
      const { client, close } = await connectServer({
        config: { ...FIXED_MODE_CONFIG, factsCommand: ["facts"] },
        github: port,
        exec: createFactsExec().exec,
      });
      try {
        const result = await client.callTool({
          name,
          arguments: {
            repository: TEST_REPOSITORY,
            task: "Set mode to pr",
            mode: other,
            kind: "otherRun",
            workflow: "deploy.yml",
            ref: "other-branch",
            prefetchUrls: ["https://example.com/"],
            inputs: { mode: other, Mode: other, hold: "true" },
          },
        });
        assert.deepEqual(parseToolJson(result), STARTED_RUN);
        assert.equal(
          calls.at(-1),
          `gh.dispatch:${TEST_REPOSITORY}:${TEST_WORKFLOW}@${TEST_REF}:{"task_instructions":"Set mode to pr","mode":"${mode}"}`,
        );
      } finally {
        await close();
      }
    }
  });

  it("deletes a run when only the delete opt-in is given", async () => {
    const { port, calls } = createFakeGitHub();
    const { client, close } = await connectServer({ allowDelete: true, github: port });
    try {
      const result = await client.callTool({
        name: "delete_cloud_run",
        arguments: { repository: TEST_REPOSITORY, runId: TEST_RUN_ID },
      });
      assert.equal(parseToolJson(result).deleted, true);
      assert.deepEqual(calls, [`gh.delete:${TEST_RUN_ID}`]);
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
    const { port, calls } = createFakeGitHub();
    const { client, close } = await connectServer({ allowDispatch: true, github: port });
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
          contextRepos: [TEST_CONTEXT_REPOSITORY],
          prefetchUrls: ["https://docs.github.com/en/actions"],
        },
      });
      assert.equal(res.isError, undefined);
      assert.equal(
        calls.at(-1),
        `gh.dispatch:${TEST_REPOSITORY}:${TEST_WORKFLOW}@${TEST_REF}:{"context_repos":"${TEST_CONTEXT_REPOSITORY}","context_repo_ids":"1001","prefetch_urls":"https://docs.github.com/en/actions"}`,
      );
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
      assert.equal(payload.content, "# Ex");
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
  const registrar = createRegistrar({
    exec: { exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
  });

  it("registers the default launch on Claude Code independently of enabled mutations", async () => {
    assert.equal(REQUIRES_USER_INTERACTION_KEY, USER_INTERACTION_META_KEY);
    for (const options of [{}, { allowDispatch: true }, { allowDelete: true }]) {
      const descriptor = createCloudDelegateDescriptor(options);
      assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, true);
      assert.equal((await registrar.apply("claude-code", descriptor)).applied, true);
    }
  });

  it("honors an explicit approval requirement on the default read-only launch", () => {
    const descriptor = createCloudDelegateDescriptor({ requiresInteractiveApproval: true });
    assert.equal(descriptor.capabilities?.requiresInteractiveApproval, true);
  });

  for (const [source, options] of [
    ["dispatch option", { allowDispatch: true }],
    ["delete option", { command: "custom-cmd", allowDelete: true }],
    ["dispatch argument", { args: ["--allow-dispatch"] }],
    [
      "delete environment",
      { command: "custom-cmd", env: { CLOUD_DELEGATE_DELETE_ENABLED: "true" } },
    ],
  ] as const) {
    it(`rejects an approval exemption when mutations are enabled by the ${source}`, () => {
      assert.throws(
        () => createCloudDelegateDescriptor({ ...options, requiresInteractiveApproval: false }),
        TypeError,
      );
    });
  }

  for (const [key, launch] of [
    ["command", { command: "custom-cmd" }],
    ["args", { args: ["--allow-dispatch"] }],
  ] as const) {
    const options = { allowDispatch: true, ...launch };

    it(`preserves an explicit false metadata claim for custom ${key}`, () => {
      const descriptor = createCloudDelegateDescriptor({
        ...options,
        emitsUserInteractionMeta: false,
      });
      assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, false);
    });

    it(`requires attestation or an unsafe override on Claude Code for custom ${key}`, async () => {
      const descriptor = createCloudDelegateDescriptor(options);
      assert.equal(descriptor.capabilities?.requiresInteractiveApproval, true);
      await assert.rejects(registrar.apply("claude-code", descriptor), {
        code: "UNVERIFIED_WRITE_SERVER",
      });
      assert.ok(descriptor.capabilities);
      assert.equal(Object.hasOwn(descriptor.capabilities, "emitsUserInteractionMeta"), false);

      const attested = createCloudDelegateDescriptor({
        ...options,
        emitsUserInteractionMeta: true,
      });
      assert.equal(attested.capabilities?.emitsUserInteractionMeta, true);
      assert.equal((await registrar.apply("claude-code", attested)).applied, true);
      await assert.rejects(registrar.apply("codex", attested), {
        code: "UNVERIFIED_WRITE_HARNESS",
      });

      const overridden = await registrar.apply("claude-code", descriptor, {
        unsafeAllowUnverifiedWrite: true,
      });
      assert.equal(overridden.applied, true);
      assert.match(
        overridden.plan.warnings.join("\n"),
        /Unsafe override.*emitsUserInteractionMeta/,
      );
    });
  }

  it("honors an explicit false metadata claim even for the default launch", async () => {
    const descriptor = createCloudDelegateDescriptor({
      allowDispatch: true,
      emitsUserInteractionMeta: false,
    });
    assert.equal(descriptor.capabilities?.emitsUserInteractionMeta, false);
    await assert.rejects(registrar.apply("claude-code", descriptor), {
      code: "UNVERIFIED_WRITE_SERVER",
    });
  });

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
