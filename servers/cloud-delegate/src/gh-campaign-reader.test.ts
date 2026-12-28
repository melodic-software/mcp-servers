import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CloudDelegateError } from "./errors.ts";
import { createGhGitHubPort } from "./github-port.ts";
import type { ExecPort } from "./port-types.ts";
import { TEST_CONFIG, TEST_CONTEXT_REPOSITORY, TEST_REPOSITORY } from "./test-support/config.ts";
import { connectCloudDelegate, parseToolJson } from "./test-support/mcp-client.ts";

const PARENT = {
  repository: TEST_REPOSITORY,
  number: 10,
  isRepositoryAllowed: (repository: string) => repository === TEST_REPOSITORY,
};

function page(nodes: readonly unknown[], next?: string, totalCount = nodes.length) {
  return {
    totalCount,
    pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null },
    nodes,
  };
}

function issueNode(number: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `I_${number}`,
    number,
    title: `Task ${number}`,
    url: `https://github.com/${TEST_REPOSITORY}/issues/${number}`,
    state: "OPEN",
    repository: { nameWithOwner: TEST_REPOSITORY },
    labels: page([]),
    blockedBy: page([]),
    blocking: page([]),
    closedByPullRequestsReferences: page([]),
    linkedBranches: page([]),
    issueDependenciesSummary: { totalBlockedBy: 0, blockedBy: 0, totalBlocking: 0 },
    ...overrides,
  };
}

const dependency = (number: number, state = "OPEN", repository = TEST_REPOSITORY) => ({
  id: `I_${repository}_${number}`,
  number,
  state,
  repository: { nameWithOwner: repository },
});

function parentDocument(subIssues: ReturnType<typeof page>, total = subIssues.totalCount) {
  const { id, number, title, url, state, repository } = issueNode(PARENT.number);
  const issue = {
    id,
    number,
    title,
    url,
    state,
    repository,
    subIssues,
    subIssuesSummary: { total },
  };
  return {
    data: { repository: { issue } },
  };
}

const fieldValue = (args: readonly string[], name: string) =>
  args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

function openReader(answers: readonly unknown[]) {
  const calls: (readonly string[])[] = [];
  const exec: ExecPort = {
    async execFile(_command, args) {
      const answer = answers[calls.length];
      calls.push(args);
      assert.notEqual(answer, undefined, `unexpected request ${calls.length}`);
      return { stdout: JSON.stringify(answer), stderr: "", exitCode: 0 };
    },
  };
  return { port: createGhGitHubPort({ exec }), calls };
}

const isUpstreamFailure = (error: unknown) =>
  error instanceof CloudDelegateError && error.code === "UPSTREAM_FAILED";

describe("readCampaign over gh", () => {
  it("uses only a parameterized query and run list reads even with writes enabled", async () => {
    const calls: (readonly string[])[] = [];
    const exec: ExecPort = {
      async execFile(command, args) {
        assert.equal(command, "gh");
        calls.push(args);
        const answer =
          args[1] === "graphql"
            ? parentDocument(
                page([
                  issueNode(11),
                  issueNode(12, { repository: { nameWithOwner: "acme/unlisted" } }),
                ]),
              )
            : [{ total_count: 0, workflow_runs: [] }];
        return { stdout: JSON.stringify(answer), stderr: "", exitCode: 0 };
      },
    };
    const { client, close } = await connectCloudDelegate({
      config: TEST_CONFIG,
      exec,
      allowDispatch: true,
      allowDelete: true,
    });
    try {
      const result = await client.callTool({
        name: "get_campaign_status",
        arguments: { repository: TEST_REPOSITORY, issueNumber: PARENT.number },
      });
      assert.ok(!result.isError);
      const status = parseToolJson<{ blocked: { number: number }[] }>(result);
      assert.equal(status.blocked[0]?.number, 12);
    } finally {
      await close();
    }
    assert.equal(calls.length, 6);
    const [first, ...lists] = calls;
    const query = fieldValue(first ?? [], "query") ?? "";
    assert.match(query, /^query\(/);
    assert.doesNotMatch(query, /\bmutation\b/);
    assert.deepEqual(first, [
      "api",
      "graphql",
      "-H",
      "GraphQL-Features: sub_issues",
      "-f",
      `query=${query}`,
      "-f",
      "owner=acme",
      "-f",
      "name=demo-app",
      "-F",
      "num=10",
    ]);
    for (const args of lists) {
      assert.deepEqual(args.slice(0, -1), ["api", "--paginate", "--slurp"]);
      assert.match(
        args.at(-1) ?? "",
        /^\/repos\/acme\/demo-app\/actions\/runs\?status=\w+&per_page=100&exclude_pull_requests=true$/,
      );
    }
  });

  it("propagates a failed API call even with a valid body", async () => {
    const exec: ExecPort = {
      async execFile() {
        return {
          stdout: JSON.stringify(parentDocument(page([]))),
          stderr: "Unavailable",
          exitCode: 1,
        };
      },
    };
    await assert.rejects(
      () => createGhGitHubPort({ exec }).readCampaign(PARENT),
      isUpstreamFailure,
    );
  });

  it("reads every page of sub-issues in order", async () => {
    const { port, calls } = openReader([
      parentDocument(page([issueNode(11), issueNode(12)], "c1", 3)),
      parentDocument(page([issueNode(13)], undefined, 3)),
    ]);
    const { parent, subIssues, unreadableSubIssueCount } = await port.readCampaign(PARENT);
    assert.deepEqual(
      subIssues.map((issue) => issue.number),
      [11, 12, 13],
    );
    assert.equal(unreadableSubIssueCount, 0);
    assert.equal(parent.number, PARENT.number);
    assert.deepEqual(
      calls.map((args) => fieldValue(args, "after")),
      [undefined, "c1"],
    );
  });

  it("reads the remaining pages of one issue's dependencies", async () => {
    const { port, calls } = openReader([
      parentDocument(
        page([issueNode(11, { blockedBy: page([dependency(1, "CLOSED")], "d1", 2) })]),
      ),
      { data: { node: { id: "I_11", blockedBy: page([dependency(2)], undefined, 2) } } },
    ]);
    const { subIssues } = await port.readCampaign(PARENT);
    assert.deepEqual(subIssues[0]?.blockedBy, [
      { repository: TEST_REPOSITORY, number: 1, state: "CLOSED" },
      { repository: TEST_REPOSITORY, number: 2, state: "OPEN" },
    ]);
    assert.equal(subIssues[0]?.unreadableBlockerCount, 0);
    assert.equal(fieldValue(calls[1] ?? [], "id"), "I_11");
    assert.equal(fieldValue(calls[1] ?? [], "after"), "d1");
  });

  it("keeps the repository of a sub-issue and of a dependency in another repository", async () => {
    const { port } = openReader([
      parentDocument(
        page([
          issueNode(11, {
            repository: { nameWithOwner: TEST_CONTEXT_REPOSITORY },
            blockedBy: page([dependency(5, "OPEN", "acme/lib-b")]),
            blocking: page([dependency(6)]),
          }),
        ]),
      ),
    ]);
    const [issue] = (await port.readCampaign(PARENT)).subIssues;
    assert.equal(issue?.repository, TEST_CONTEXT_REPOSITORY);
    assert.equal(issue?.blockedBy[0]?.repository, "acme/lib-b");
    assert.equal(issue?.blocking[0]?.repository, TEST_REPOSITORY);
  });

  it("keeps open pull requests, labels, and branches of the issue's own repository", async () => {
    const branch = (name: string, repository = TEST_REPOSITORY) => ({
      id: name,
      ref: { name, repository: { nameWithOwner: repository } },
    });
    const { port } = openReader([
      parentDocument(
        page([
          issueNode(11, {
            labels: page([{ id: "L_1", name: "session-owned" }]),
            closedByPullRequestsReferences: page([
              { id: "P_1", url: "https://github.com/acme/demo-app/pull/1", state: "MERGED" },
              { id: "P_2", url: "https://github.com/acme/demo-app/pull/2", state: "OPEN" },
            ]),
            linkedBranches: page([
              branch("fix-11"),
              branch("other", "acme/lib-b"),
              { id: "B_3", ref: null },
            ]),
          }),
        ]),
      ),
    ]);
    const [issue] = (await port.readCampaign(PARENT)).subIssues;
    assert.deepEqual(issue?.openPullRequestUrls, ["https://github.com/acme/demo-app/pull/2"]);
    assert.deepEqual(issue?.labels, ["session-owned"]);
    assert.deepEqual(issue?.branches, ["fix-11"]);
  });

  it("counts what GitHub hides instead of dropping it", async () => {
    const { port } = openReader([
      parentDocument(
        page(
          [
            issueNode(11, {
              blockedBy: page([null, dependency(1, "CLOSED")]),
              closedByPullRequestsReferences: page([], undefined, 1),
            }),
            null,
          ],
          undefined,
          4,
        ),
      ),
    ]);
    const { subIssues, unreadableSubIssueCount } = await port.readCampaign(PARENT);
    assert.equal(unreadableSubIssueCount, 3);
    assert.equal(subIssues[0]?.unreadableBlockerCount, 1);
    assert.equal(subIssues[0]?.unreadablePullRequestCount, 1);
  });

  it("counts a sub-issue once when the list shifts between pages, and flags the lost one", async () => {
    const { port } = openReader([
      parentDocument(page([issueNode(11), issueNode(12)], "c1", 4)),
      parentDocument(page([issueNode(12), issueNode(13)], undefined, 4)),
    ]);
    const { subIssues, unreadableSubIssueCount } = await port.readCampaign(PARENT);
    assert.deepEqual(
      subIssues.map((issue) => issue.number),
      [11, 12, 13],
    );
    assert.equal(unreadableSubIssueCount, 1);
  });

  it("checks summary counts even when the connections report no missing nodes", async () => {
    const { port, calls } = openReader([
      parentDocument(
        page([
          issueNode(11, {
            issueDependenciesSummary: { totalBlockedBy: 2, blockedBy: 1, totalBlocking: 0 },
            blockedBy: page([dependency(1, "CLOSED")]),
          }),
        ]),
        3,
      ),
    ]);
    const result = await port.readCampaign(PARENT);
    assert.equal(result.unreadableSubIssueCount, 2);
    assert.equal(result.subIssues[0]?.unreadableBlockerCount, 1);
    const query = fieldValue(calls[0] ?? [], "query") ?? "";
    assert.match(query, /subIssuesSummary/);
    assert.match(query, /issueDependenciesSummary/);
  });

  it("does not count a repeated closed blocker twice across pages", async () => {
    const closed = dependency(2, "CLOSED");
    const { port } = openReader([
      parentDocument(page([issueNode(11, { blockedBy: page([closed], "next", 2) })])),
      { data: { node: { id: "I_11", blockedBy: page([closed], undefined, 2) } } },
    ]);
    const { subIssues } = await port.readCampaign(PARENT);
    assert.equal(subIssues[0]?.unreadableBlockerCount, 1);
  });

  it("refuses direct follow-up reads of unlisted sub-issues", async () => {
    const { port, calls } = openReader([
      parentDocument(
        page([
          issueNode(11, {
            repository: { nameWithOwner: "acme/outside" },
            blockedBy: page([dependency(1)], "next", 2),
          }),
        ]),
      ),
      { data: { node: { id: "I_11", blockedBy: page([dependency(2)], undefined, 2) } } },
    ]);
    await assert.rejects(() => port.readCampaign(PARENT), isUpstreamFailure);
    assert.equal(calls.length, 1);
  });

  it("stops when successive cursors exceed the page budget", async () => {
    const pages = Array.from({ length: 101 }, (_, i) =>
      parentDocument(page([issueNode(i + 11)], i === 100 ? undefined : String(i), 101)),
    );
    const { port, calls } = openReader(pages);
    await assert.rejects(() => port.readCampaign(PARENT), isUpstreamFailure);
    assert.ok(calls.length <= 100);
  });

  for (const name of ["labels", "linkedBranches", "blocking"]) {
    it(`fails on incomplete ${name}`, async () => {
      const { port } = openReader([
        parentDocument(page([issueNode(11, { [name]: page([null]) })])),
      ]);
      await assert.rejects(() => port.readCampaign(PARENT), isUpstreamFailure);
    });
  }

  for (const [name, answers] of [
    ["partial GraphQL data", [{ ...parentDocument(page([])), errors: [{ message: "partial" }] }]],
    [
      "partial nested data",
      [
        parentDocument(page([issueNode(11, { blockedBy: page([dependency(1)], "next", 2) })])),
        {
          errors: [{}],
          data: { node: { id: "I_11", blockedBy: page([dependency(2)], undefined, 2) } },
        },
      ],
    ],
    [
      "changed totals",
      [
        parentDocument(page([issueNode(11)], "c1", 3)),
        parentDocument(page([issueNode(12)], undefined, 2)),
      ],
    ],
    ["an impossible count", [parentDocument(page([issueNode(11)], undefined, 0))]],
    ["a negative count", [parentDocument(page([], undefined, -1))]],
    [
      "an invalid repository",
      [parentDocument(page([issueNode(11, { repository: { nameWithOwner: "acme/../other" } })]))],
    ],
    ["an invalid issue number", [parentDocument(page([issueNode(0)]))]],
    [
      "an unexpected parent",
      [
        {
          data: {
            repository: {
              issue: { ...parentDocument(page([])).data.repository.issue, number: 20 },
            },
          },
        },
      ],
    ],
    [
      "an unknown pull request state",
      [
        parentDocument(
          page([
            issueNode(11, {
              closedByPullRequestsReferences: page([
                { id: "P_1", url: "https://github.com/acme/demo-app/pull/1", state: "UNKNOWN" },
              ]),
            }),
          ]),
        ),
      ],
    ],
    [
      "a cursor that never advances",
      [
        parentDocument(page([issueNode(11)], "c1", 9)),
        parentDocument(page([issueNode(12)], "c1", 9)),
      ],
    ],
    ["an issue that does not exist", [{ data: { repository: { issue: null } } }]],
    ["an unknown issue state", [parentDocument(page([issueNode(11, { state: "LOCKED" })]))]],
  ] as const) {
    it(`fails on ${name}`, async () => {
      const { port } = openReader(answers);
      await assert.rejects(() => port.readCampaign(PARENT), isUpstreamFailure);
    });
  }
});

describe("findActiveRuns over gh", () => {
  const ISSUES = [
    { number: 11, title: "Fix the parser", branches: ["fix-11"] },
    { number: 12, title: "Write the docs", branches: [] },
  ];

  function runNode(id: number, overrides: Record<string, unknown> = {}) {
    return {
      id,
      display_title: "On Ad Hoc Agent",
      html_url: `https://github.com/${TEST_REPOSITORY}/actions/runs/${id}`,
      status: "in_progress",
      event: "workflow_dispatch",
      head_branch: "main",
      path: ".github/workflows/on-ad-hoc-agent.yml",
      ...overrides,
    };
  }

  async function findRuns(runsByStatus: Readonly<Record<string, readonly unknown[]>>) {
    const statuses: string[] = [];
    const exec: ExecPort = {
      async execFile(_command, args) {
        const url = args.find((arg) => arg.startsWith("/repos/")) ?? "";
        const status = new URLSearchParams(url.split("?")[1]).get("status") ?? "";
        statuses.push(status);
        const runs = runsByStatus[status] ?? [];
        const pages = [{ total_count: runs.length, workflow_runs: runs }];
        return { stdout: JSON.stringify(pages), stderr: "", exitCode: 0 };
      },
    };
    const found = await createGhGitHubPort({ exec }).findActiveRuns({
      repository: TEST_REPOSITORY,
      issues: ISSUES,
    });
    const ids = (runs: readonly { readonly id: number }[] = []) => runs.map((run) => run.id);
    return {
      statuses,
      found,
      of: (issueNumber: number) => ids(found.byIssue.get(issueNumber)),
      unattributed: ids(found.unattributed),
    };
  }

  const cases = [
    { name: "a linked branch", run: { event: "push", head_branch: "fix-11" }, issue: 11 },
    {
      name: "the title of the issue that triggered it",
      run: { event: "issues", display_title: "Write the docs" },
      issue: 12,
    },
    { name: "an issue number in its name", run: { display_title: "Implement #12" }, issue: 12 },
    {
      name: "a qualified local issue",
      run: { display_title: "Implement Acme/Demo-App#12" },
      issue: 12,
    },
    { name: "a longer number", run: { display_title: "Implement #120" }, issue: undefined },
    {
      name: "the same number in another repository",
      run: { display_title: "Implement acme/lib-a#12" },
      issue: undefined,
    },
    {
      name: "a number in a commit title",
      run: { event: "push", display_title: "Undo #12" },
      issue: undefined,
    },
    {
      name: "an issue title on a push",
      run: { event: "push", display_title: "Write the docs" },
      issue: undefined,
    },
  ];
  for (const { name, run, issue } of cases) {
    it(`${issue === undefined ? "does not attribute" : "attributes"} a run by ${name}`, async () => {
      const { of, unattributed } = await findRuns({ in_progress: [runNode(501, run)] });
      assert.deepEqual([...of(11), ...of(12)], issue === undefined ? [] : [501]);
      if (issue !== undefined) assert.deepEqual(of(issue), [501]);
      assert.deepEqual(unattributed, issue === undefined ? [501] : []);
    });
  }

  it("reads every unfinished status and counts a run once if its status changes meanwhile", async () => {
    const run = { display_title: "Implement #11" };
    const { statuses, of, found } = await findRuns({
      queued: [runNode(501, { ...run, status: "queued" })],
      in_progress: [runNode(501, run)],
      waiting: [runNode(502, { ...run, status: "waiting" })],
    });
    assert.deepEqual(
      new Set(statuses),
      new Set(["requested", "queued", "pending", "waiting", "in_progress"]),
    );
    assert.deepEqual(
      of(11).toSorted((a, b) => a - b),
      [501, 502],
    );
    assert.equal(found.byIssue.get(11)?.[0]?.workflow, "on-ad-hoc-agent.yml");
  });

  it("fails on a malformed list instead of reporting no active runs", async () => {
    const { port } = openReader(Array.from({ length: 5 }, () => [{ message: "moved" }]));
    await assert.rejects(
      () => port.findActiveRuns({ repository: TEST_REPOSITORY, issues: ISSUES }),
      isUpstreamFailure,
    );
  });

  it("rejects conflicting attributions when a run changes status between reads", async () => {
    await assert.rejects(
      () =>
        findRuns({
          queued: [runNode(501, { status: "queued", display_title: "Implement #11" })],
          in_progress: [runNode(501, { display_title: "Implement #12" })],
        }),
      isUpstreamFailure,
    );
  });

  for (const [name, pages] of [
    ["no pages", []],
    ["a missing count", [{ workflow_runs: [] }]],
    ["a truncated list", [{ total_count: 2, workflow_runs: [runNode(501)] }]],
    [
      "duplicate pages",
      Array.from({ length: 2 }, () => ({ total_count: 2, workflow_runs: [runNode(501)] })),
    ],
    [
      "a repeated run even when the distinct count matches",
      ["Implement #11", "Implement #12"].map((title) => ({
        total_count: 1,
        workflow_runs: [runNode(501, { display_title: title })],
      })),
    ],
    [
      "the filtered search limit",
      Array.from({ length: 10 }, (_, i) => ({
        total_count: 1000,
        workflow_runs: Array.from({ length: 100 }, (_, j) => runNode(i * 100 + j + 1)),
      })),
    ],
  ] as const) {
    it(`fails on ${name}`, async () => {
      const { port } = openReader(Array.from({ length: 5 }, () => pages));
      await assert.rejects(
        () => port.findActiveRuns({ repository: TEST_REPOSITORY, issues: ISSUES }),
        isUpstreamFailure,
      );
    });
  }
});
