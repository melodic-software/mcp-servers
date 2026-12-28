import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { CampaignIssueNumberSchema, describeSchemaIssues, RepositoryNameSchema } from "./config.ts";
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
const MAX_CONNECTION_PAGES = 100;
const RUNS_PAGE_SIZE = 100;
const FILTERED_RUN_LIMIT = 1_000;
const OPEN_PULL_REQUEST_STATE = "OPEN";
const UNFINISHED_RUN_STATUSES = [
  "requested",
  "queued",
  "pending",
  "waiting",
  "in_progress",
] as const;
const ISSUE_TITLED_RUN_EVENTS: ReadonlySet<string> = new Set(["issues", "issue_comment"]);
const WORKFLOW_TITLED_RUN_EVENTS: ReadonlySet<string> = new Set([
  "workflow_dispatch",
  "repository_dispatch",
  "workflow_run",
]);
const ISSUE_REFERENCE = /(?<![\w/.-])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g;

const RepositorySchema = z.object({ nameWithOwner: RepositoryNameSchema });
const CountSchema = z.int32().nonnegative();
const NodeIdSchema = z.string().min(1);
const NoGraphQlErrors = z.array(z.unknown()).max(0).optional();
const LinkedIssueSchema = z.object({
  id: NodeIdSchema,
  number: CampaignIssueNumberSchema,
  state: z.enum(["OPEN", "CLOSED"]),
  repository: RepositorySchema,
});

function pageOf<T extends z.ZodType>(node: T) {
  return z.object({
    totalCount: CountSchema,
    pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().min(1).nullable() }),
    nodes: z.array(node.nullable()).max(PAGE_SIZE),
  });
}

const LINKED_ISSUE_FIELDS = "id number state repository{nameWithOwner}";
const CONNECTIONS = {
  labels: {
    fields: "id name",
    page: pageOf(z.object({ id: NodeIdSchema, name: z.string().min(1) })),
  },
  blockedBy: { fields: LINKED_ISSUE_FIELDS, page: pageOf(LinkedIssueSchema) },
  blocking: { fields: LINKED_ISSUE_FIELDS, page: pageOf(LinkedIssueSchema) },
  closedByPullRequestsReferences: {
    fields: "id url state",
    page: pageOf(
      z.object({
        id: NodeIdSchema,
        url: z.url(),
        state: z.enum([OPEN_PULL_REQUEST_STATE, "CLOSED", "MERGED"]),
      }),
    ),
  },
  linkedBranches: {
    fields: "id ref{name repository{nameWithOwner}}",
    page: pageOf(
      z.object({
        id: NodeIdSchema,
        ref: z.object({ name: z.string().min(1), repository: RepositorySchema }).nullable(),
      }),
    ),
  },
} as const;

const IssueSchema = LinkedIssueSchema.extend({
  title: z.string(),
  url: z.url(),
});
const SubIssueSchema = IssueSchema.extend({
  issueDependenciesSummary: z.object({
    totalBlockedBy: CountSchema,
    blockedBy: CountSchema,
    totalBlocking: CountSchema,
  }),
  labels: CONNECTIONS.labels.page,
  blockedBy: CONNECTIONS.blockedBy.page,
  blocking: CONNECTIONS.blocking.page,
  closedByPullRequestsReferences: CONNECTIONS.closedByPullRequestsReferences.page,
  linkedBranches: CONNECTIONS.linkedBranches.page,
});
const CampaignSchema = z.object({
  errors: NoGraphQlErrors,
  data: z.object({
    repository: z.object({
      issue: IssueSchema.extend({
        subIssuesSummary: z.object({ total: CountSchema }),
        subIssues: pageOf(SubIssueSchema),
      }),
    }),
  }),
});
const RunPagesSchema = z
  .array(
    z.object({
      total_count: CountSchema.lt(FILTERED_RUN_LIMIT),
      workflow_runs: z
        .array(
          z.object({
            id: z.int().positive(),
            display_title: z.string(),
            html_url: z.url(),
            status: z.enum(UNFINISHED_RUN_STATUSES),
            event: z.string().min(1),
            head_branch: z.string().nullable(),
            path: z.string().min(1),
          }),
        )
        .max(RUNS_PAGE_SIZE),
    }),
  )
  .min(1);

type RunNode = z.infer<typeof RunPagesSchema>[number]["workflow_runs"][number];

interface Page<T> {
  readonly totalCount: number;
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
  readonly nodes: readonly (T | null)[];
}

const ISSUE_FIELDS = `title url ${LINKED_ISSUE_FIELDS}`;

function connectionQuery(name: keyof typeof CONNECTIONS, after = ""): string {
  return `${name}(first:${PAGE_SIZE}${after}){totalCount pageInfo{hasNextPage endCursor} nodes{${CONNECTIONS[name].fields}}}`;
}

const CAMPAIGN_QUERY = `query($owner:String!,$name:String!,$num:Int!,$after:String){
  repository(owner:$owner,name:$name){
    issue(number:$num){
      ${ISSUE_FIELDS}
      subIssuesSummary{total}
      subIssues(first:${PAGE_SIZE},after:$after){
        totalCount pageInfo{hasNextPage endCursor}
        nodes{
          ${ISSUE_FIELDS}
          issueDependenciesSummary{totalBlockedBy blockedBy totalBlocking}
          ${connectionQuery("labels")}
          ${connectionQuery("blockedBy")}
          ${connectionQuery("blocking")}
          ${connectionQuery("closedByPullRequestsReferences")}
          ${connectionQuery("linkedBranches")}
        }
      }
    }
  }
}`;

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

function mergePageNodes<T extends { readonly id: string }>(items: Map<string, T>, page: Page<T>) {
  for (const item of page.nodes) {
    if (item === null) continue;
    if (items.has(item.id) && !isDeepStrictEqual(items.get(item.id), item)) {
      throw new CloudDelegateError("UPSTREAM_FAILED", "A GitHub node changed between pages.");
    }
    items.set(item.id, item);
  }
}

async function readAllPages<T extends { readonly id: string }>(
  first: Page<T>,
  readNext: (after: string) => Promise<Page<T>>,
): Promise<{ readonly items: readonly T[]; readonly totalCount: number }> {
  const items = new Map<string, T>();
  const usedCursors = new Set<string>();
  let page = first;
  let seen = 0;
  for (;;) {
    seen += page.nodes.length;
    if (page.totalCount !== first.totalCount || seen > first.totalCount) {
      throw new CloudDelegateError("UPSTREAM_FAILED", "Inconsistent GitHub page counts.");
    }
    mergePageNodes(items, page);
    if (!page.pageInfo.hasNextPage) break;
    if (usedCursors.size + 1 >= MAX_CONNECTION_PAGES) {
      throw new CloudDelegateError("UPSTREAM_FAILED", "GitHub connection exceeded the page limit.");
    }
    const after = page.pageInfo.endCursor;
    if (after === null || usedCursors.has(after) || seen >= first.totalCount) {
      throw new CloudDelegateError("UPSTREAM_FAILED", "GitHub paging did not advance.");
    }
    usedCursors.add(after);
    page = await readNext(after);
  }
  return { items: [...items.values()], totalCount: first.totalCount };
}

function readRunPages(raw: string): readonly RunNode[] {
  const pages = parseAnswer(raw, RunPagesSchema, "active workflow runs");
  const runs = pages.flatMap((page) => page.workflow_runs);
  const count = new Set(runs.map((run) => run.id)).size;
  if (count !== runs.length || pages.some((page) => page.total_count !== count)) {
    throw new CloudDelegateError("UPSTREAM_FAILED", "Incomplete GitHub workflow run list.");
  }
  return runs;
}

function toLinkedIssue(node: z.infer<typeof LinkedIssueSchema>): LinkedIssue {
  return { repository: node.repository.nameWithOwner, number: node.number, state: node.state };
}

function attributeRun(run: RunNode, { repository, issues }: ActiveRunsRequest): readonly number[] {
  const named = WORKFLOW_TITLED_RUN_EVENTS.has(run.event)
    ? [...run.display_title.matchAll(ISSUE_REFERENCE)]
        .filter(
          ([, ownerName]) =>
            ownerName === undefined || ownerName.toLowerCase() === repository.toLowerCase(),
        )
        .map((match) => Number(match[2]))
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
    const query = `query($id:ID!,$after:String!){node(id:$id){id ... on Issue{${connectionQuery(name, ",after:$after")}}}}`;
    const schema = z.object({
      errors: NoGraphQlErrors,
      data: z.object({
        node: z.object({ id: z.literal(issue.id), [name]: CONNECTIONS[name].page }),
      }),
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
    const summary = node.issueDependenciesSummary;
    if (
      labels.items.length < labels.totalCount ||
      branches.items.length < branches.totalCount ||
      blocking.items.length < Math.max(blocking.totalCount, summary.totalBlocking)
    ) {
      throw new CloudDelegateError(
        "UPSTREAM_FAILED",
        "Incomplete labels, linked branches or dependents.",
      );
    }
    const openBlockers = blockedBy.items.filter((issue) => issue.state === "OPEN");
    return {
      ...toLinkedIssue(node),
      title: node.title,
      url: node.url,
      labels: labels.items.map((label) => label.name),
      blockedBy: blockedBy.items.map(toLinkedIssue),
      unreadableBlockerCount: Math.max(
        Math.max(blockedBy.totalCount, summary.totalBlockedBy) - blockedBy.items.length,
        summary.blockedBy - openBlockers.length,
      ),
      blocking: blocking.items.map(toLinkedIssue),
      openPullRequestUrls: pullRequests.items
        .filter((pullRequest) => pullRequest.state === OPEN_PULL_REQUEST_STATE)
        .map((pullRequest) => pullRequest.url),
      unreadablePullRequestCount: pullRequests.totalCount - pullRequests.items.length,
      branches: branches.items
        .map((branch) => branch.ref)
        .filter((ref) => ref !== null)
        .filter((ref) => ref.repository.nameWithOwner.toLowerCase() === nameWithOwner.toLowerCase())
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
        const issue = parseAnswer(raw, CampaignSchema, "parent issue").data.repository.issue;
        if (
          issue.repository.nameWithOwner.toLowerCase() !== parent.repository.toLowerCase() ||
          issue.number !== parent.number
        ) {
          throw new CloudDelegateError(
            "UPSTREAM_FAILED",
            "GitHub returned a different parent issue.",
          );
        }
        return issue;
      };
      const issue = await readPage();
      const { items, totalCount } = await readAllPages(issue.subIssues, async (after) => {
        const next = await readPage(after);
        if (next.id !== issue.id || next.subIssuesSummary.total !== issue.subIssuesSummary.total) {
          throw new CloudDelegateError("UPSTREAM_FAILED", "Parent issue changed between pages.");
        }
        return next.subIssues;
      });
      const subIssues: CampaignIssue[] = [];
      for (const node of items) {
        if (
          !parent.isRepositoryAllowed(node.repository.nameWithOwner) &&
          Object.keys(CONNECTIONS).some(
            (name) => node[name as keyof typeof CONNECTIONS].pageInfo.hasNextPage,
          )
        ) {
          throw new CloudDelegateError(
            "UPSTREAM_FAILED",
            "Cannot page a sub-issue outside the repository allowlist.",
          );
        }
        subIssues.push(await readSubIssue(node));
      }
      return {
        parent: { ...toLinkedIssue(issue), title: issue.title, url: issue.url },
        subIssues,
        unreadableSubIssueCount: Math.max(issue.subIssuesSummary.total, totalCount) - items.length,
      };
    },

    async findActiveRuns(request) {
      const lists = await Promise.all(
        UNFINISHED_RUN_STATUSES.map(async (status) => {
          const raw = await runner.runGh([
            "api",
            "--paginate",
            "--slurp",
            `/repos/${request.repository}/actions/runs?status=${status}&per_page=${RUNS_PAGE_SIZE}&exclude_pull_requests=true`,
          ]);
          return readRunPages(raw);
        }),
      );
      const runs = new Map<number, RunNode>();
      for (const run of lists.flat()) {
        const previous = runs.get(run.id);
        if (previous && !isDeepStrictEqual({ ...previous, status: run.status }, run)) {
          throw new CloudDelegateError(
            "UPSTREAM_FAILED",
            "Run details changed between status reads.",
          );
        }
        runs.set(run.id, run);
      }
      const byIssue = new Map<number, ActiveRun[]>();
      const unattributed: ActiveRun[] = [];
      for (const run of runs.values()) {
        const numbers = attributeRun(run, request);
        if (numbers.length === 0) unattributed.push(toActiveRun(run));
        for (const number of numbers) {
          byIssue.set(number, [...(byIssue.get(number) ?? []), toActiveRun(run)]);
        }
      }
      return { byIssue, unattributed };
    },
  };
}
