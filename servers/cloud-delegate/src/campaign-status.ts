import type {
  ActiveRun,
  CampaignIssue,
  CampaignParent,
  CampaignPort,
  CampaignSnapshot,
  IssueRef,
  LinkedIssue,
} from "./port-types.ts";

export interface CampaignPolicy {
  /** Labels that mean someone already owns the issue. Compared without regard to case. */
  readonly exclusionLabels: readonly string[];
  /** Workflow filenames whose unattributed active runs are reported. */
  readonly cloudWorkflows: readonly string[];
  isRepositoryAllowed(repository: string): boolean;
}

export type BlockReason =
  | { readonly code: "OPEN_DEPENDENCY"; readonly issues: readonly string[] }
  | { readonly code: "DEPENDENCY_CYCLE"; readonly issues: readonly string[] }
  | { readonly code: "UNREADABLE_DEPENDENCY"; readonly count: number }
  | { readonly code: "REPOSITORY_NOT_ALLOWLISTED" };

export type InFlightReason =
  | { readonly code: "OPEN_PULL_REQUEST"; readonly urls: readonly string[] }
  | { readonly code: "UNREADABLE_PULL_REQUEST"; readonly count: number }
  | { readonly code: "ACTIVE_RUN"; readonly runs: readonly ActiveRun[] }
  | { readonly code: "EXCLUSION_LABEL"; readonly labels: readonly string[] };

export interface CampaignEntry extends IssueRef {
  readonly title: string;
  readonly url: string;
}

interface ReadyIssue extends CampaignEntry {
  readonly openDependents: readonly string[];
}

interface BlockedIssue extends CampaignEntry {
  readonly reasons: readonly BlockReason[];
}

interface InFlightIssue extends CampaignEntry {
  readonly reasons: readonly InFlightReason[];
  readonly blockedBy: readonly BlockReason[];
}

export interface CampaignStatus {
  readonly parent: CampaignParent;
  readonly readyToStart: readonly ReadyIssue[];
  readonly blocked: readonly BlockedIssue[];
  readonly inFlight: readonly InFlightIssue[];
  readonly done: readonly CampaignEntry[];
  readonly dependencyCycles: readonly (readonly string[])[];
  /** Sub-issues that GitHub counts but does not show. */
  readonly unreadableSubIssueCount: number;
  /** Active runs of configured cloud workflows that name no open sub-issue. */
  readonly unattributedRuns: readonly ActiveRun[];
}

type DependencyGraph = ReadonlyMap<string, ReadonlyMap<string, LinkedIssue>>;

export function formatIssueRef({ repository, number }: IssueRef): string {
  return `${repository}#${number}`;
}

function issueKey(issue: IssueRef): string {
  return formatIssueRef(issue).toLowerCase();
}

function isOpen(issue: LinkedIssue): boolean {
  return issue.state === "OPEN";
}

function collectEdges(
  subIssues: readonly CampaignIssue[],
  direction: "blockedBy" | "blocking",
): DependencyGraph {
  const members = new Map(subIssues.map((issue) => [issueKey(issue), issue]));
  const graph = new Map<string, Map<string, LinkedIssue>>();
  for (const issue of subIssues) {
    const edges = new Map<string, LinkedIssue>();
    for (const linked of issue[direction]) {
      const key = issueKey(linked);
      const member = members.get(key);
      edges.set(key, member && isOpen(member) ? member : linked);
    }
    graph.set(issueKey(issue), edges);
  }
  const reverse = direction === "blockedBy" ? "blocking" : "blockedBy";
  for (const issue of subIssues) {
    for (const linked of issue[reverse]) {
      const edges = graph.get(issueKey(linked));
      if (edges && !edges.has(issueKey(issue))) edges.set(issueKey(issue), issue);
    }
  }
  return graph;
}

function findUpstream(graph: DependencyGraph, start: string): ReadonlySet<string> {
  const reached = new Set<string>();
  const pending = [...(graph.get(start)?.keys() ?? [])];
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    if (reached.has(key)) continue;
    reached.add(key);
    pending.push(...(graph.get(key)?.keys() ?? []));
  }
  return reached;
}

function findCycles(
  subIssues: readonly CampaignIssue[],
  graph: DependencyGraph,
): readonly (readonly CampaignIssue[])[] {
  const upstream = new Map([...graph.keys()].map((key) => [key, findUpstream(graph, key)]));
  const waitsFor = (from: CampaignIssue, to: CampaignIssue) =>
    upstream.get(issueKey(from))?.has(issueKey(to)) ?? false;
  const assigned = new Set<CampaignIssue>();
  const cycles: (readonly CampaignIssue[])[] = [];
  for (const issue of subIssues) {
    if (assigned.has(issue) || !waitsFor(issue, issue)) continue;
    const members = subIssues.filter((other) => waitsFor(issue, other) && waitsFor(other, issue));
    for (const member of members) assigned.add(member);
    cycles.push(members);
  }
  return cycles;
}

function findBlockReasons(
  issue: CampaignIssue,
  graph: DependencyGraph,
  cycles: readonly (readonly CampaignIssue[])[],
  policy: CampaignPolicy,
): readonly BlockReason[] {
  const reasons: BlockReason[] = [];
  const openBlockers = [...(graph.get(issueKey(issue))?.values() ?? [])].filter(isOpen);
  if (openBlockers.length > 0) {
    reasons.push({ code: "OPEN_DEPENDENCY", issues: openBlockers.map(formatIssueRef) });
  }
  const cycle = cycles.find((members) => members.includes(issue));
  if (cycle !== undefined) {
    reasons.push({ code: "DEPENDENCY_CYCLE", issues: cycle.map(formatIssueRef) });
  }
  if (issue.unreadableBlockerCount > 0) {
    reasons.push({ code: "UNREADABLE_DEPENDENCY", count: issue.unreadableBlockerCount });
  }
  if (!policy.isRepositoryAllowed(issue.repository)) {
    reasons.push({ code: "REPOSITORY_NOT_ALLOWLISTED" });
  }
  return reasons;
}

function findInFlightReasons(
  issue: CampaignIssue,
  runs: readonly ActiveRun[],
  policy: CampaignPolicy,
): readonly InFlightReason[] {
  const reasons: InFlightReason[] = [];
  if (issue.openPullRequestUrls.length > 0) {
    reasons.push({ code: "OPEN_PULL_REQUEST", urls: issue.openPullRequestUrls });
  }
  if (issue.unreadablePullRequestCount > 0) {
    reasons.push({ code: "UNREADABLE_PULL_REQUEST", count: issue.unreadablePullRequestCount });
  }
  if (runs.length > 0) reasons.push({ code: "ACTIVE_RUN", runs });
  const exclusions = new Set(policy.exclusionLabels.map((label) => label.toLowerCase()));
  const labels = issue.labels.filter((label) => exclusions.has(label.toLowerCase()));
  if (labels.length > 0) reasons.push({ code: "EXCLUSION_LABEL", labels });
  return reasons;
}

async function findRuns(
  port: CampaignPort,
  subIssues: readonly CampaignIssue[],
  policy: CampaignPolicy,
) {
  const openByRepository = Map.groupBy(
    subIssues.filter((issue) => isOpen(issue) && policy.isRepositoryAllowed(issue.repository)),
    (issue) => issue.repository,
  );
  const cloudWorkflows = new Set(policy.cloudWorkflows.map((name) => name.toLowerCase()));
  const byIssue = new Map<string, readonly ActiveRun[]>();
  const unattributed: ActiveRun[] = [];
  for (const [repository, issues] of openByRepository) {
    const found = await port.findActiveRuns({ repository, issues });
    for (const [number, runs] of found.byIssue) byIssue.set(issueKey({ repository, number }), runs);
    unattributed.push(
      ...found.unattributed.filter((run) => cloudWorkflows.has(run.workflow.toLowerCase())),
    );
  }
  return { byIssue, unattributed };
}

function partition(
  snapshot: CampaignSnapshot,
  runs: Awaited<ReturnType<typeof findRuns>>,
  policy: CampaignPolicy,
): CampaignStatus {
  const { parent, subIssues, unreadableSubIssueCount } = snapshot;
  const graph = collectEdges(subIssues, "blockedBy");
  const dependents = collectEdges(subIssues, "blocking");
  const cycles = findCycles(subIssues, graph);
  const readyToStart: ReadyIssue[] = [];
  const blocked: BlockedIssue[] = [];
  const inFlight: InFlightIssue[] = [];
  const done: CampaignEntry[] = [];

  for (const issue of subIssues) {
    const { repository, number, title, url } = issue;
    const entry: CampaignEntry = { repository, number, title, url };
    if (!isOpen(issue)) {
      done.push(entry);
      continue;
    }
    const blockReasons = findBlockReasons(issue, graph, cycles, policy);
    const issueRuns = runs.byIssue.get(issueKey(issue)) ?? [];
    const inFlightReasons = findInFlightReasons(issue, issueRuns, policy);
    if (inFlightReasons.length > 0) {
      inFlight.push({ ...entry, reasons: inFlightReasons, blockedBy: blockReasons });
    } else if (blockReasons.length > 0) {
      blocked.push({ ...entry, reasons: blockReasons });
    } else {
      const openDependents = [...(dependents.get(issueKey(issue))?.values() ?? [])]
        .filter(isOpen)
        .map(formatIssueRef);
      readyToStart.push({ ...entry, openDependents });
    }
  }

  return {
    parent,
    readyToStart,
    blocked,
    inFlight,
    done,
    dependencyCycles: cycles.map((members) => members.map(formatIssueRef)),
    unreadableSubIssueCount,
    unattributedRuns: runs.unattributed,
  };
}

/** Reads a parent issue and sorts its direct sub-issues by whether work on them can start. */
export async function readCampaignStatus(
  port: CampaignPort,
  parent: IssueRef,
  policy: CampaignPolicy,
): Promise<CampaignStatus> {
  const snapshot = await port.readCampaign({
    ...parent,
    isRepositoryAllowed: (repository) => policy.isRepositoryAllowed(repository),
  });
  return partition(snapshot, await findRuns(port, snapshot.subIssues, policy), policy);
}
