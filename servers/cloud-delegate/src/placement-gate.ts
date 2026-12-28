import {
  type AllowedVerifyMode,
  type BoundedRunSettings,
  MAX_COUNTED_RUNS,
  type ReadonlyRunSettings,
  type ResolvedCloudDelegateConfig,
  type WarningPort,
} from "./config.ts";
import { type BoundedRunKind, matchesBoundedRunMode } from "./dispatch-context.ts";
import { CloudDelegateError, formatDiagnosticError } from "./errors.ts";
import { isRunCompleted } from "./gh-run-status.ts";
import {
  type ActiveRunRef,
  findDraftPrRunRefusals,
  findOtherRunRefusals,
  findReadonlyRunRefusals,
  findReserveRefusals,
  NOT_ENABLED_REFUSAL,
  type Reading,
  type Refusal,
} from "./placement-policy.ts";
import type { ApiBudget, ClockPort, ExecPort, GitHubPort, ListedRun } from "./port-types.ts";
import { type RepositoryFacts, readRepositoryFacts } from "./repository-facts.ts";
import { createStartedRuns, type RunLocation } from "./started-runs.ts";

type GatedAction = BoundedRunKind | "otherRun" | "issue" | "cancelRun" | "deleteRun";

const ACTION_PHRASE: Readonly<Record<GatedAction, string>> = Object.freeze({
  readonlyRun: "start a read-only run",
  draftPrRun: "start a draft pull request run",
  otherRun: "start a workflow run",
  issue: "create an issue",
  cancelRun: "cancel a run",
  deleteRun: "delete a run",
});

interface RunTarget {
  readonly repository: string;
  readonly usesContextRepositories: boolean;
  readonly runTests?: boolean | undefined;
}

interface PlacementVerdict {
  readonly allowed: boolean;
  readonly reasons: readonly Refusal[];
}

export interface CloudTargetDescription extends Readonly<Record<BoundedRunKind, PlacementVerdict>> {
  readonly repository: string;
  readonly contextRepositoriesAllowed: boolean | null;
}

type AuthorizedBoundedRunSettings = BoundedRunSettings & {
  readonly verifyMode?: AllowedVerifyMode | undefined;
};

export interface PlacementGate {
  describe(repository: string): Promise<CloudTargetDescription>;
  authorizeBoundedRun(
    kind: BoundedRunKind,
    target: RunTarget,
  ): Promise<AuthorizedBoundedRunSettings>;
  /** Counts a started run against the limits until GitHub lists it as completed. */
  recordBoundedRun(kind: BoundedRunKind, location: RunLocation, runId: number | undefined): void;
  authorizeOtherRun(target: RunTarget): Promise<void>;
  authorizeIssue(repository: string): Promise<void>;
  authorizeCancel(repository: string): void;
  authorizeDelete(repository: string): void;
}

const READ_FAILURE = "The read failed.";
const MAX_ORG_RUN_READ_CONCURRENCY = 6;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index] as T);
      }
    }),
  );
  return results;
}

function describeWithCause(error: unknown): string {
  const { error: message } = formatDiagnosticError(error);
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? message : `${message} Cause: ${String(cause)}`;
}

function createDenial(
  action: GatedAction,
  repository: string,
  reasons: readonly Refusal[],
): CloudDelegateError {
  return new CloudDelegateError(
    "POLICY_DENIED",
    `Cannot ${ACTION_PHRASE[action]} on ${repository}.`,
    undefined,
    { reasons },
  );
}

function assertNoRefusals(
  action: GatedAction,
  repository: string,
  reasons: readonly Refusal[],
): void {
  if (reasons.length > 0) throw createDenial(action, repository, reasons);
}

function uniqueBoundedWorkflows(config: ResolvedCloudDelegateConfig): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const run of [config.readonlyRun, config.draftPrRun]) {
    if (run === undefined) continue;
    const key = run.workflow.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(run.workflow);
  }
  return out;
}

function dedupeRunIds(ids: readonly number[]): readonly number[] {
  return [...new Set(ids)];
}

function dedupeRunRefs(refs: readonly ActiveRunRef[]): readonly ActiveRunRef[] {
  const seen = new Set<string>();
  const out: ActiveRunRef[] = [];
  for (const ref of refs) {
    const key = `${ref.repository.toLowerCase()}#${ref.runId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

interface OrgActiveStatus {
  readonly orgActiveRuns: Reading<number>;
  readonly orgActiveRunIds: readonly number[];
  readonly orgActiveRunRefs: readonly ActiveRunRef[];
}

function collectLocationActiveRefs(
  repository: string,
  activeListed: readonly ListedRun[],
  unlistedIds: readonly number[],
): readonly ActiveRunRef[] {
  const listedRefs = activeListed.flatMap((run) =>
    run.id === undefined ? [] : [{ repository, runId: run.id }],
  );
  const unlistedRefs = unlistedIds.map((runId) => ({ repository, runId }));
  return [...listedRefs, ...unlistedRefs];
}

function summarizeOrgActiveRuns(
  results: readonly {
    readonly location: RunLocation;
    readonly reading: Reading<readonly ListedRun[] | undefined>;
  }[],
  startedRuns: ReturnType<typeof createStartedRuns>,
  maxActiveTotal: number,
): OrgActiveStatus {
  let total = 0;
  let truncated = false;
  const refs: ActiveRunRef[] = [];
  for (const { location, reading } of results) {
    if (!reading.known) {
      return { orgActiveRuns: reading, orgActiveRunIds: [], orgActiveRunRefs: [] };
    }
    if (reading.value === undefined) continue;
    const activeListed = reading.value.filter((run) => !isRunCompleted(run));
    if (activeListed.length >= MAX_COUNTED_RUNS) truncated = true;
    const started = startedRuns.countUnfinished(location, reading.value);
    total += activeListed.length + started.unlisted;
    refs.push(...collectLocationActiveRefs(location.repository, activeListed, started.unlistedIds));
  }
  if (truncated && total < maxActiveTotal) {
    return {
      orgActiveRuns: {
        known: false,
        detail: `A repository returned ${MAX_COUNTED_RUNS} active runs, so the total active run count may be incomplete.`,
      },
      orgActiveRunIds: [],
      orgActiveRunRefs: [],
    };
  }
  const orgActiveRunRefs = dedupeRunRefs(refs);
  return {
    orgActiveRuns: { known: true, value: total },
    orgActiveRunIds: dedupeRunIds(orgActiveRunRefs.map((ref) => ref.runId)),
    orgActiveRunRefs,
  };
}

export function createPlacementGate(options: {
  readonly config: ResolvedCloudDelegateConfig;
  readonly allowDispatch: boolean;
  readonly allowDelete: boolean;
  readonly github: Pick<
    GitHubPort,
    "getRepositoryMetadata" | "getApiBudget" | "listRecentRuns" | "countOpenPullRequests"
  >;
  readonly exec: ExecPort;
  readonly log?: WarningPort | undefined;
  readonly clock?: Pick<ClockPort, "now"> | undefined;
}): PlacementGate {
  const { config, github, exec, allowDispatch, allowDelete, log } = options;
  const startedRuns = createStartedRuns(options.clock ?? { now: Date.now });

  async function toReading<T>(
    read: () => Promise<T>,
    describeFailure: (error: unknown) => string = () => READ_FAILURE,
  ): Promise<Reading<T>> {
    try {
      return { known: true, value: await read() };
    } catch (error) {
      const detail = describeFailure(error);
      const rawCause = describeWithCause(error);
      if (rawCause !== detail) log?.(`A cloud-delegate read failed: ${rawCause}`);
      return { known: false, detail };
    }
  }

  async function readApiBudget(): Promise<Reading<ApiBudget> | undefined> {
    return config.apiReserve === 0 ? undefined : toReading(() => github.getApiBudget());
  }

  function readFacts(repository: string): Promise<Reading<RepositoryFacts>> {
    return toReading(
      () =>
        readRepositoryFacts({
          repository,
          command: config.factsCommand,
          timeoutMs: config.defaultTimeoutMs,
          exec,
        }),
      (error) => (error instanceof CloudDelegateError ? error.message : READ_FAILURE),
    );
  }

  async function readVisibility(
    repository: string,
    facts: Reading<RepositoryFacts>,
  ): Promise<string | undefined> {
    if (facts.known) return facts.value.visibility;
    const metadata = await toReading(() => github.getRepositoryMetadata({ repository }));
    return metadata.known ? metadata.value.visibility : undefined;
  }

  async function readOpenChanges(
    repository: string,
    facts: Reading<RepositoryFacts>,
  ): Promise<Reading<number>> {
    return facts.known && facts.value.changeLimit !== null
      ? toReading(() => github.countOpenPullRequests({ repository }))
      : { known: false, detail: "No known change limit applies." };
  }

  function startReading(repository: string) {
    const recentRuns = new Map<string, Promise<Reading<readonly ListedRun[] | undefined>>>();
    let apiBudget: ReturnType<typeof readApiBudget> | undefined;
    let orgActivePromise: Promise<OrgActiveStatus> | undefined;

    function recentRunsFor(
      repo: string,
      workflow: string,
    ): Promise<Reading<readonly ListedRun[] | undefined>> {
      const key = `${repo.toLowerCase()}/${workflow.toLowerCase()}`;
      const existing = recentRuns.get(key);
      if (existing !== undefined) return existing;
      const reading = toReading(() => github.listRecentRuns({ repository: repo, workflow }));
      recentRuns.set(key, reading);
      return reading;
    }

    function orgActive(): Promise<OrgActiveStatus> | undefined {
      if (config.maxActiveTotal === undefined) return undefined;
      orgActivePromise ??= (async () => {
        const workflows = uniqueBoundedWorkflows(config);
        const pairs = config.repositories.flatMap((repo) =>
          workflows.map((workflow) => ({ repository: repo, workflow })),
        );
        const results = await mapWithConcurrency(
          pairs,
          MAX_ORG_RUN_READ_CONCURRENCY,
          async (location) => ({
            location,
            reading: await recentRunsFor(location.repository, location.workflow),
          }),
        );
        return summarizeOrgActiveRuns(results, startedRuns, config.maxActiveTotal ?? 0);
      })();
      return orgActivePromise;
    }

    return {
      repository,
      apiBudget(): ReturnType<typeof readApiBudget> {
        apiBudget ??= readApiBudget();
        return apiBudget;
      },
      facts: readFacts(repository),
      recentRuns(workflow: string): Promise<Reading<readonly ListedRun[] | undefined>> {
        return recentRunsFor(repository, workflow);
      },
      orgActive,
    };
  }

  function countRuns(
    kind: BoundedRunKind,
    location: RunLocation,
    recentRuns: Reading<readonly ListedRun[] | undefined>,
    settings: BoundedRunSettings | ReadonlyRunSettings,
  ): {
    readonly activeRuns: Reading<number | undefined>;
    readonly activeRunIds: readonly number[];
    readonly startedDrafts: number;
  } {
    if (!recentRuns.known) return { activeRuns: recentRuns, activeRunIds: [], startedDrafts: 0 };
    const listed = recentRuns.value;
    if (listed === undefined) {
      return { activeRuns: { known: true, value: undefined }, activeRunIds: [], startedDrafts: 0 };
    }
    const started = startedRuns.countUnfinished(location, listed);
    const allActiveListed = listed.filter((run) => !isRunCompleted(run));
    const activeListed = allActiveListed.filter((run) =>
      matchesBoundedRunMode({
        kind,
        title: run.title,
        recordedKind: run.id === undefined ? undefined : started.recordedKindByRunId.get(run.id),
      }),
    );
    const count = activeListed.length + started.unlistedForKind[kind];
    if (allActiveListed.length >= MAX_COUNTED_RUNS && count < settings.maxActivePerRepository) {
      return {
        activeRuns: {
          known: false,
          detail: `The newest ${MAX_COUNTED_RUNS} runs are all active, so active runs for this mode may be incomplete.`,
        },
        activeRunIds: [],
        startedDrafts: started.drafts,
      };
    }
    const activeRunIds = dedupeRunIds([
      ...activeListed.flatMap((run) => (run.id === undefined ? [] : [run.id])),
      ...started.unlistedIdsForKind[kind],
    ]);
    return {
      activeRuns: { known: true, value: count },
      activeRunIds,
      startedDrafts: started.drafts,
    };
  }

  async function findBoundedRunRefusals(
    kind: BoundedRunKind,
    settings: BoundedRunSettings | ReadonlyRunSettings,
    readings: ReturnType<typeof startReading>,
    usesContextRepositories: boolean,
  ): Promise<readonly Refusal[]> {
    const { repository } = readings;
    const { workflow } = settings;
    const [apiBudget, facts, recentRuns, orgStatus] = await Promise.all([
      readings.apiBudget(),
      readings.facts,
      readings.recentRuns(workflow),
      readings.orgActive(),
    ]);
    const { activeRuns, activeRunIds, startedDrafts } = countRuns(
      kind,
      { repository, workflow },
      recentRuns,
      settings,
    );
    const request = {
      usesContextRepositories,
      apiReserve: config.apiReserve,
      apiBudget,
      facts,
      activeRuns,
      activeRunIds,
      maxActiveRuns: settings.maxActivePerRepository,
      ...(orgStatus === undefined
        ? {}
        : {
            orgActiveRuns: orgStatus.orgActiveRuns,
            orgActiveRunIds: orgStatus.orgActiveRunIds,
            orgActiveRunRefs: orgStatus.orgActiveRunRefs,
            maxActiveTotal: config.maxActiveTotal,
          }),
      publicStartsEnabled: config.publicStartsEnabled,
    };
    switch (kind) {
      case "readonlyRun":
        return findReadonlyRunRefusals({
          ...request,
          visibility: await readVisibility(repository, facts),
        });
      case "draftPrRun":
        return findDraftPrRunRefusals({
          ...request,
          openChanges: await readOpenChanges(repository, facts),
          startedDrafts,
        });
    }
  }

  function assertOptedIn(action: GatedAction, repository: string, optedIn: boolean): void {
    assertNoRefusals(action, repository, optedIn ? [] : [NOT_ENABLED_REFUSAL]);
  }

  return {
    async describe(repository) {
      const readings = startReading(repository);
      const judge = async (kind: BoundedRunKind): Promise<PlacementVerdict> => {
        const settings = config[kind];
        const reasons =
          settings === undefined
            ? [NOT_ENABLED_REFUSAL]
            : await findBoundedRunRefusals(kind, settings, readings, false);
        return { allowed: reasons.length === 0, reasons };
      };
      const [facts, readonlyRun, draftPrRun] = await Promise.all([
        readings.facts,
        judge("readonlyRun"),
        judge("draftPrRun"),
      ]);
      return {
        repository,
        contextRepositoriesAllowed: facts.known ? facts.value.crossRepositoryRead : null,
        readonlyRun,
        draftPrRun,
      };
    },

    async authorizeBoundedRun(kind, { repository, usesContextRepositories, runTests }) {
      const settings = config[kind];
      if (settings === undefined) {
        throw createDenial(kind, repository, [NOT_ENABLED_REFUSAL]);
      }
      if (
        kind === "readonlyRun" &&
        runTests &&
        !("verifyMode" in settings && settings.verifyMode !== undefined)
      ) {
        throw createDenial(kind, repository, [NOT_ENABLED_REFUSAL]);
      }
      const readings = startReading(repository);
      assertNoRefusals(
        kind,
        repository,
        await findBoundedRunRefusals(kind, settings, readings, usesContextRepositories),
      );
      return settings;
    },

    recordBoundedRun(kind, location, runId) {
      startedRuns.record(location, { kind, runId });
    },

    async authorizeOtherRun({ repository, usesContextRepositories }) {
      assertOptedIn("otherRun", repository, allowDispatch);
      const [apiBudget, facts] = await Promise.all([readApiBudget(), readFacts(repository)]);
      assertNoRefusals(
        "otherRun",
        repository,
        findOtherRunRefusals({
          usesContextRepositories,
          apiReserve: config.apiReserve,
          apiBudget,
          facts: config.factsCommand === undefined ? undefined : facts,
        }),
      );
    },

    async authorizeIssue(repository) {
      assertOptedIn("issue", repository, allowDispatch);
      const apiBudget = await readApiBudget();
      assertNoRefusals(
        "issue",
        repository,
        findReserveRefusals({ apiReserve: config.apiReserve, apiBudget }),
      );
    },

    authorizeCancel(repository) {
      assertOptedIn("cancelRun", repository, allowDispatch);
    },

    authorizeDelete(repository) {
      assertOptedIn("deleteRun", repository, allowDelete);
    },
  };
}
