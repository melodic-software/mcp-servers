import { z } from "zod";

import { describeSchemaIssues } from "./config.ts";
import { CloudDelegateError } from "./errors.ts";
import { type GhRunner, parseExternalJson, splitRepo } from "./gh-cli-transport.ts";
import type {
  ActiveRun,
  ActiveRunsRequest,
  CampaignIssue,
  CampaignPort,
  LinkedIssue,
} from "./port-types.ts";

const PAGE_SIZE = 50;
const RUNS_PAGE_SIZE = 100;
const OPEN_PULL_REQUEST_STATE = "OPEN";
const UNFINISHED_RUN_STATUSES = ["requested", "queued", "pending", "waiting", "in_progress"];
const ISSUE_TITLED_RUN_EVENTS: ReadonlySet<string> = new Set(["issues", "issue_comment"]);
const WORKFLOW_TITLED_RUN_EVENTS: ReadonlySet<string> = new Set([
  "workflow_dispatch",
  "repository_dispatch",
  "workflow_run",
]);
const SAME_REPOSITORY_ISSUE_NUMBER = /(?<![\w/.-])#(\d+)\b/g;

const RepositorySchema = z.object({ nameWithOwner: z.string() });
const LinkedIssueSchema = z.object({
  number: z.number().int(),
  state: z.enum(["OPEN", "CLOSED"]),
  repository: RepositorySchema,
});

function pageOf<T extends z.ZodType>(node: T) {
  return z.object({
    totalCount: z.number().int(),
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
    nodes: z.array(node.nullable()),
  });
}

const LINKED_ISSUE_FIELDS = "number state repository{nameWithOwner}";
const CONNECTIONS = {
  labels: { fields: "name", page: pageOf(z.object({ name: z.string() })) },
  blockedBy: { fields: LINKED_ISSUE_FIELDS, page: pageOf(LinkedIssueSchema) },
  blocking: { fields: LINKED_ISSUE_FIELDS, page: pageOf(LinkedIssueSchema) },
  closedByPullRequestsReferences: {
    fields: "url state",
    page: pageOf(z.object({ url: z.string(), state: z.string() })),
  },
  linkedBranches: {
    fields: "ref{name repository{nameWithOwner}}",
    page: pageOf(
      z.object({ ref: z.object({ name: z.string(), repository: RepositorySchema }).nullable() }),
    ),
  },
} as const;

const IssueSchema = LinkedIssueSchema.extend({
  id: z.string(),
  title: z.string(),
  url: z.string(),
});
const SubIssueSchema = IssueSchema.extend({
  labels: CONNECTIONS.labels.page,
  blockedBy: CONNECTIONS.blockedBy.page,
  blocking: CONNECTIONS.blocking.page,
  closedByPullRequestsReferences: CONNECTIONS.closedByPullRequestsReferences.page,
  linkedBranches: CONNECTIONS.linkedBranches.page,
});
const CampaignSchema = z.object({
  data: z.object({
    repository: z.object({
      issue: IssueSchema.extend({ subIssues: pageOf(SubIssueSchema) }),
    }),
  }),
});
const RunPagesSchema = z.array(
  z.object({
    workflow_runs: z.array(
      z.object({
        id: z.number().int(),
        display_title: z.string(),
        html_url: z.string(),
        status: z.string(),
        event: z.string(),
        head_branch: z.string().nullable(),
        path: z.string(),
      }),
    ),
  }),
);

type RunNode = z.infer<typeof RunPagesSchema>[number]["workflow_runs"][number];

interface Page<T> {
  readonly totalCount: number;
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
  readonly nodes: readonly (T | null)[];
}

const ISSUE_FIELDS = `id title url ${LINKED_ISSUE_FIELDS}`;

function connectionQuery(name: keyof typeof CONNECTIONS, after = ""): string {
  return `${name}(first:${PAGE_SIZE}${after}){totalCount pageInfo{hasNextPage endCursor} nodes{${CONNECTIONS[name].fields}}}`;
}

const CAMPAIGN_QUERY = `query($owner:String!,$name:String!,$num:Int!,$after:String){repository(owner:$owner,name:$name){issue(number:$num){${ISSUE_FIELDS} subIssues(first:${PAGE_SIZE},after:$after){totalCount pageInfo{hasNextPage endCursor} nodes{${ISSUE_FIELDS} ${connectionQuery("labels")} ${connectionQuery("blockedBy")} ${connectionQuery("blocking")} ${connectionQuery("closedByPullRequestsReferences")} ${connectionQuery("linkedBranches")}}}}}}`;

function parseAnswer<T extends z.ZodType>(raw: string, schema: T, label: string): z.infer<T> {
  const parsed = schema.safeParse(parseExternalJson(raw, label));
  if (!parsed.success) {
    throw new CloudDelegateError(
      "UPSTREAM_FAILED",
      `Unexpected answer for the ${label}: ${describeSchemaIssues(parsed.error)}`,
    );
  }
  return parsed.data;
}

async function readAllPages<T>(
  first: Page<T>,
  readNext: (after: string) => Promise<Page<T>>,
): Promise<{ readonly items: readonly T[]; readonly totalCount: number }> {
  const items: (T | null)[] = [...first.nodes];
  const usedCursors = new Set<string>();
  let page = first;
  while (page.pageInfo.hasNextPage) {
    const after = page.pageInfo.endCursor;
    if (after === null || usedCursors.has(after)) {
      throw new CloudDelegateError("UPSTREAM_FAILED", "GitHub paging did not advance.");
    }
    usedCursors.add(after);
    page = await readNext(after);
    items.push(...page.nodes);
  }
  return { items: items.filter((item) => item !== null), totalCount: page.totalCount };
}

function countHidden(readable: readonly unknown[], totalCount: number): number {
  return Math.max(totalCount - readable.length, 0);
}

function toLinkedIssue(node: z.infer<typeof LinkedIssueSchema>): LinkedIssue {
  return { repository: node.repository.nameWithOwner, number: node.number, state: node.state };
}

function attributeRun(run: RunNode, issues: ActiveRunsRequest["issues"]): readonly number[] {
  const named = WORKFLOW_TITLED_RUN_EVENTS.has(run.event)
    ? [...run.display_title.matchAll(SAME_REPOSITORY_ISSUE_NUMBER)].map((match) => Number(match[1]))
    : [];
  return issues
    .filter(
      (issue) =>
        named.includes(issue.number) ||
        (run.head_branch !== null && issue.branches.includes(run.head_branch)) ||
        (ISSUE_TITLED_RUN_EVENTS.has(run.event) && run.display_title === issue.title),
    )
    .map((issue) => issue.number);
}

function toActiveRun(run: RunNode): ActiveRun {
  return {
    id: run.id,
    title: run.display_title,
    url: run.html_url,
    status: run.status,
    workflow: run.path.replace(/@.*$/, "").replace(/^.*\//, ""),
  };
}

export function createGhCampaignReader(runner: GhRunner): CampaignPort {
  async function queryGraphQl(query: string, fields: readonly string[]): Promise<string> {
    return runner.runGh([
      "api",
      "graphql",
      "-H",
      "GraphQL-Features: sub_issues",
      "-f",
      `query=${query}`,
      ...fields,
    ]);
  }

  async function readConnection<K extends keyof typeof CONNECTIONS>(
    issue: z.infer<typeof SubIssueSchema>,
    name: K,
  ) {
    type Node = NonNullable<z.infer<(typeof CONNECTIONS)[K]["page"]>["nodes"][number]>;
    const query = `query($id:ID!,$after:String!){node(id:$id){... on Issue{${connectionQuery(name, ",after:$after")}}}}`;
    const schema = z.object({
      data: z.object({ node: z.object({ [name]: CONNECTIONS[name].page }) }),
    });
    return readAllPages(issue[name] as Page<Node>, async (after) => {
      const raw = await queryGraphQl(query, ["-f", `id=${issue.id}`, "-f", `after=${after}`]);
      return parseAnswer(raw, schema, `${name} of an issue`).data.node[name] as Page<Node>;
    });
  }

  async function readSubIssue(node: z.infer<typeof SubIssueSchema>): Promise<CampaignIssue> {
    const [labels, blockedBy, blocking, pullRequests, branches] = await Promise.all([
      readConnection(node, "labels"),
      readConnection(node, "blockedBy"),
      readConnection(node, "blocking"),
      readConnection(node, "closedByPullRequestsReferences"),
      readConnection(node, "linkedBranches"),
    ]);
    const { nameWithOwner } = node.repository;
    return {
      ...toLinkedIssue(node),
      title: node.title,
      url: node.url,
      labels: labels.items.map((label) => label.name),
      blockedBy: blockedBy.items.map(toLinkedIssue),
      unreadableBlockerCount: countHidden(blockedBy.items, blockedBy.totalCount),
      blocking: blocking.items.map(toLinkedIssue),
      openPullRequestUrls: pullRequests.items
        .filter((pullRequest) => pullRequest.state === OPEN_PULL_REQUEST_STATE)
        .map((pullRequest) => pullRequest.url),
      unreadablePullRequestCount: countHidden(pullRequests.items, pullRequests.totalCount),
      branches: branches.items
        .map((branch) => branch.ref)
        .filter((ref) => ref !== null)
        .filter((ref) => ref.repository.nameWithOwner === nameWithOwner)
        .map((ref) => ref.name),
    };
  }

  return {
    async readCampaign(parent) {
      const { owner, name } = splitRepo(parent.repository);
      const readPage = async (after?: string) => {
        const raw = await queryGraphQl(CAMPAIGN_QUERY, [
          "-f",
          `owner=${owner}`,
          "-f",
          `name=${name}`,
          "-F",
          `num=${parent.number}`,
          ...(after === undefined ? [] : ["-f", `after=${after}`]),
        ]);
        return parseAnswer(raw, CampaignSchema, "parent issue").data.repository.issue;
      };
      const issue = await readPage();
      const { items, totalCount } = await readAllPages(
        issue.subIssues,
        async (after) => (await readPage(after)).subIssues,
      );
      const nodes = [...new Map(items.map((node) => [node.id, node])).values()];
      return {
        parent: { ...toLinkedIssue(issue), title: issue.title, url: issue.url },
        subIssues: await Promise.all(nodes.map(readSubIssue)),
        unreadableSubIssueCount: countHidden(nodes, totalCount),
      };
    },

    async findActiveRuns({ repository, issues }) {
      const lists = await Promise.all(
        UNFINISHED_RUN_STATUSES.map(async (status) => {
          const raw = await runner.runGh([
            "api",
            "--paginate",
            "--slurp",
            `/repos/${repository}/actions/runs?status=${status}&per_page=${RUNS_PAGE_SIZE}&exclude_pull_requests=true`,
          ]);
          return parseAnswer(raw, RunPagesSchema, "active workflow runs");
        }),
      );
      const runs = new Map(
        lists.flat().flatMap((page) => page.workflow_runs.map((run) => [run.id, run] as const)),
      );
      const byIssue = new Map<number, ActiveRun[]>();
      const unattributed: ActiveRun[] = [];
      for (const run of runs.values()) {
        const numbers = attributeRun(run, issues);
        if (numbers.length === 0) unattributed.push(toActiveRun(run));
        for (const number of numbers) {
          byIssue.set(number, [...(byIssue.get(number) ?? []), toActiveRun(run)]);
        }
      }
      return { byIssue, unattributed };
    },
  };
}
