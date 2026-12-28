import { isRunCompleted } from "./gh-run-status.ts";
import type { ClockPort, ListedRun } from "./port-types.ts";
import { MS_PER_SECOND } from "./time-units.ts";

const MAX_UNLISTED_SECONDS = 120;

export interface RunLocation {
  readonly repository: string;
  readonly workflow: string;
}

interface StartedRun {
  readonly runId: number | undefined;
  readonly startedAtMs: number;
}

/** Remembers the runs this process started until GitHub lists them as completed. */
export function createStartedRuns(clock: Pick<ClockPort, "now">) {
  const unfinishedByLocation = new Map<string, readonly StartedRun[]>();
  const toKey = ({ repository, workflow }: RunLocation) => `${repository}/${workflow}`;

  return {
    record(location: RunLocation, runId: number | undefined): void {
      const key = toKey(location);
      const earlier = unfinishedByLocation.get(key) ?? [];
      unfinishedByLocation.set(key, [...earlier, { runId, startedAtMs: clock.now() }]);
    },

    countUnlisted(location: RunLocation, listed: readonly ListedRun[]): number {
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
      return unfinished.filter((started) => findListed(started) === undefined).length;
    },
  };
}
