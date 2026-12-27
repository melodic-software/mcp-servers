import type { BoundedRunSettings, ResolvedCloudDelegateConfig, WarningPort } from "./config.ts";
import type { BoundedRunKind } from "./dispatch-context.ts";
import { CloudDelegateError, formatDiagnosticError } from "./errors.ts";
import { isRunCompleted } from "./gh-run-status.ts";
import {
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
}

interface PlacementVerdict {
  readonly allowed: boolean;
  readonly reasons: readonly Refusal[];
}

export interface CloudTargetDescription extends Readonly<Record<BoundedRunKind, PlacementVerdict>> {
  readonly repository: string;
  readonly contextRepositoriesAllowed: boolean | null;
}

export interface PlacementGate {
  describe(repository: string): Promise<CloudTargetDescription>;
  authorizeBoundedRun(kind: BoundedRunKind, target: RunTarget): Promise<BoundedRunSettings>;
  /** Counts a started run against the limits until GitHub lists it as completed. */
  recordBoundedRun(kind: BoundedRunKind, location: RunLocation, runId: number | undefined): void;
  authorizeOtherRun(target: RunTarget): Promise<void>;
  authorizeIssue(repository: string): Promise<void>;
  authorizeCancel(repository: string): void;
  authorizeDelete(repository: string): void;
}

const READ_FAILURE = "The read failed.";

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
    return {
      repository,
      apiBudget(): ReturnType<typeof readApiBudget> {
        apiBudget ??= readApiBudget();
        return apiBudget;
      },
      facts: readFacts(repository),
      recentRuns(workflow: string): Promise<Reading<readonly ListedRun[] | undefined>> {
        const reading =
          recentRuns.get(workflow) ??
          toReading(() => github.listRecentRuns({ repository, workflow }));
        recentRuns.set(workflow, reading);
        return reading;
      },
    };
  }

  function countRuns(
    location: RunLocation,
    recentRuns: Reading<readonly ListedRun[] | undefined>,
  ): { readonly activeRuns: Reading<number | undefined>; readonly startedDrafts: number } {
    if (!recentRuns.known) return { activeRuns: recentRuns, startedDrafts: 0 };
    const listed = recentRuns.value;
    if (listed === undefined) {
      return { activeRuns: { known: true, value: undefined }, startedDrafts: 0 };
    }
    const started = startedRuns.countUnfinished(location, listed);
    const active = listed.filter((run) => !isRunCompleted(run)).length;
    return {
      activeRuns: { known: true, value: active + started.unlisted },
      startedDrafts: started.drafts,
    };
  }

  async function findBoundedRunRefusals(
    kind: BoundedRunKind,
    settings: BoundedRunSettings,
    readings: ReturnType<typeof startReading>,
    usesContextRepositories: boolean,
  ): Promise<readonly Refusal[]> {
    const { repository } = readings;
    const { workflow } = settings;
    const [apiBudget, facts, recentRuns] = await Promise.all([
      readings.apiBudget(),
      readings.facts,
      readings.recentRuns(workflow),
    ]);
    const { activeRuns, startedDrafts } = countRuns({ repository, workflow }, recentRuns);
    const request = {
      usesContextRepositories,
      apiReserve: config.apiReserve,
      apiBudget,
      facts,
      activeRuns,
      maxActiveRuns: settings.maxActivePerRepository,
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

    async authorizeBoundedRun(kind, { repository, usesContextRepositories }) {
      const settings = config[kind];
      if (settings === undefined) {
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
          openChanges: await readOpenChanges(repository, facts),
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
