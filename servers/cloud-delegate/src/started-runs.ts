import type { BoundedRunKind } from "./dispatch-context.ts";
import { isRunCompleted } from "./gh-run-status.ts";
import type { ClockPort, ListedRun } from "./port-types.ts";
import { MS_PER_SECOND } from "./time-units.ts";

const MAX_UNLISTED_SECONDS = 120;

export interface RunLocation {
  readonly repository: string;
  readonly workflow: string;
}

interface StartedRun {
  readonly kind: BoundedRunKind;
  readonly runId: number | undefined;
  readonly startedAtMs: number;
}

/** Remembers the runs this process started until GitHub lists them as completed. */
export function createStartedRuns(clock: Pick<ClockPort, "now">) {
  const unfinishedByLocation = new Map<string, readonly StartedRun[]>();
  const toKey = ({ repository, workflow }: RunLocation) =>
    `${repository.toLowerCase()}/${workflow.toLowerCase()}`;

  return {
    record(location: RunLocation, run: Omit<StartedRun, "startedAtMs">): void {
      const key = toKey(location);
      const earlier = unfinishedByLocation.get(key) ?? [];
      unfinishedByLocation.set(key, [...earlier, { ...run, startedAtMs: clock.now() }]);
    },

    countUnfinished(location: RunLocation, listed: readonly ListedRun[]) {
      const key = toKey(location);
      const findListed = ({ runId }: StartedRun) =>
        runId === undefined ? undefined : listed.find((run) => run.id === runId);
      const unfinished = (unfinishedByLocation.get(key) ?? []).filter((started) => {
        const run = findListed(started);
        return run === undefined
          ? clock.now() - started.startedAtMs < MAX_UNLISTED_SECONDS * MS_PER_SECOND
          : !isRunCompleted(run);
      });
      unfinishedByLocation.set(key, unfinished);
      const unlistedRuns = unfinished.filter((started) => findListed(started) === undefined);
      const collectIds = (runs: readonly StartedRun[]): readonly number[] =>
        runs.flatMap((started) => (started.runId === undefined ? [] : [started.runId]));
      const recordedKindByRunId = new Map<number, BoundedRunKind>();
      for (const started of unfinished) {
        if (started.runId !== undefined) {
          recordedKindByRunId.set(started.runId, started.kind);
        }
      }
      const unlistedReadonly = unlistedRuns.filter(({ kind }) => kind === "readonlyRun");
      const unlistedDraft = unlistedRuns.filter(({ kind }) => kind === "draftPrRun");
      return {
        unlisted: unlistedRuns.length,
        unlistedForKind: {
          readonlyRun: unlistedReadonly.length,
          draftPrRun: unlistedDraft.length,
        },
        unlistedIds: collectIds(unlistedRuns),
        unlistedIdsForKind: {
          readonlyRun: collectIds(unlistedReadonly),
          draftPrRun: collectIds(unlistedDraft),
        },
        recordedKindByRunId,
        drafts: unfinished.filter(({ kind }) => kind === "draftPrRun").length,
      };
    },
  };
}
