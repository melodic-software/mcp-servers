import type { ApiBudget } from "./port-types.ts";
import {
  REPOSITORY_VISIBILITY,
  type RepositoryFacts,
  USAGE_ALLOWANCE,
} from "./repository-facts.ts";

export const DISPATCH_TOOL_NAME = "dispatch_cloud_workflow";

const REFUSAL_CODE = Object.freeze({
  notEnabled: "NOT_ENABLED",
  notInstalled: "NOT_INSTALLED",
  stateUnknown: "STATE_UNKNOWN",
  apiReserveReached: "API_RESERVE_REACHED",
  usageAllowanceExhausted: "USAGE_ALLOWANCE_EXHAUSTED",
  publicStartsOff: "PUBLIC_STARTS_OFF",
  contextRepositoriesOff: "CONTEXT_REPOSITORIES_OFF",
  runLimitReached: "RUN_LIMIT_REACHED",
  changesNotAllowed: "CHANGES_NOT_ALLOWED",
  changeLimitReached: "CHANGE_LIMIT_REACHED",
} as const);

type RefusalCode = (typeof REFUSAL_CODE)[keyof typeof REFUSAL_CODE];

export interface ActiveRunRef {
  readonly repository: string;
  readonly runId: number;
}

export interface Refusal {
  readonly code: RefusalCode;
  readonly message: string;
  readonly retryAt?: string | undefined;
  readonly activeRunIds?: readonly number[] | undefined;
  readonly activeRuns?: readonly ActiveRunRef[] | undefined;
}

export type Reading<T> =
  { readonly known: true; readonly value: T } | { readonly known: false; readonly detail: string };

interface ReserveRequest {
  readonly apiReserve: number;
  readonly apiBudget: Reading<ApiBudget> | undefined;
}

interface RunRequest extends ReserveRequest {
  readonly usesContextRepositories: boolean;
}

interface BoundedRunRequest extends RunRequest {
  readonly facts: Reading<RepositoryFacts>;
  readonly activeRuns: Reading<number | undefined>;
  readonly activeRunIds?: readonly number[] | undefined;
  readonly maxActiveRuns: number;
  readonly orgActiveRuns?: Reading<number> | undefined;
  readonly orgActiveRunRefs?: readonly ActiveRunRef[] | undefined;
  readonly orgActiveRunIds?: readonly number[] | undefined;
  readonly maxActiveTotal?: number | undefined;
  readonly publicStartsEnabled: boolean;
}

interface ReadonlyRunRequest extends BoundedRunRequest {
  readonly visibility: string | undefined;
}

interface DraftPrRunRequest extends BoundedRunRequest {
  readonly openChanges: Reading<number>;
  readonly startedDrafts: number;
}

interface OtherRunRequest extends RunRequest {
  readonly facts: Reading<RepositoryFacts> | undefined;
}

export const NOT_ENABLED_REFUSAL: Refusal = Object.freeze({
  code: REFUSAL_CODE.notEnabled,
  message: "This is turned off here. Work locally, or ask the operator.",
});

function stateUnknown(subject: string, detail: string): Refusal {
  return {
    code: REFUSAL_CODE.stateUnknown,
    message: `Could not read ${subject}. Work locally, or try again later. Cause: ${detail}`,
  };
}

function factsUnknown(detail: string): Refusal {
  return stateUnknown("this repository's rules", detail);
}

export function findReserveRefusals(request: ReserveRequest): readonly Refusal[] {
  const { apiBudget, apiReserve } = request;
  if (apiBudget === undefined) return [];
  if (!apiBudget.known) return [stateUnknown("the API budget", apiBudget.detail)];
  const { remaining, resetsAt } = apiBudget.value;
  if (remaining >= apiReserve) return [];
  return [
    {
      code: REFUSAL_CODE.apiReserveReached,
      message: `${remaining} API calls are left and ${apiReserve} are reserved. Work locally until the reset.`,
      retryAt: resetsAt,
    },
  ];
}

function findUsageRefusals(facts: RepositoryFacts): readonly Refusal[] {
  if (facts.visibility === REPOSITORY_VISIBILITY.public) return [];
  switch (facts.usageAllowance) {
    case USAGE_ALLOWANCE.available:
      return [];
    case USAGE_ALLOWANCE.exhausted:
      return [
        {
          code: REFUSAL_CODE.usageAllowanceExhausted,
          message: "The cloud budget for non-public repositories is used up. Work locally.",
        },
      ];
    case USAGE_ALLOWANCE.unknown:
      return [
        stateUnknown(
          "the cloud budget for non-public repositories",
          "The repository facts do not state it.",
        ),
      ];
  }
}

function findContextRefusals(
  facts: RepositoryFacts,
  usesContextRepositories: boolean,
): readonly Refusal[] {
  if (facts.crossRepositoryRead || !usesContextRepositories) return [];
  return [
    {
      code: REFUSAL_CODE.contextRepositoriesOff,
      message:
        "Runs on this repository may not read other repositories. Remove the context repositories, or work locally.",
    },
  ];
}

function findRepositoryRefusals(facts: RepositoryFacts, request: RunRequest): readonly Refusal[] {
  return [
    ...findUsageRefusals(facts),
    ...findContextRefusals(facts, request.usesContextRepositories),
  ];
}

function findPublicTargetRefusals(
  visibility: string | undefined,
  { publicStartsEnabled }: BoundedRunRequest,
): readonly Refusal[] {
  if (publicStartsEnabled || visibility !== REPOSITORY_VISIBILITY.public) return [];
  return [
    {
      code: REFUSAL_CODE.publicStartsOff,
      message: `This repository is public, so anyone can read the task and the result. Starts that no person approves are turned off for it. ${DISPATCH_TOOL_NAME} (CLI: dispatch), which a person approves, still works for this repository if it is turned on.`,
    },
  ];
}

function findBoundedRepositoryRefusals(
  facts: RepositoryFacts,
  request: BoundedRunRequest,
): readonly Refusal[] {
  return [
    ...findPublicTargetRefusals(facts.visibility, request),
    ...findRepositoryRefusals(facts, request),
  ];
}

function toNonEmptyRunIds(runIds: readonly number[] | undefined): readonly number[] | undefined {
  return runIds !== undefined && runIds.length > 0 ? runIds : undefined;
}

function findActiveRunRefusals(request: BoundedRunRequest): readonly Refusal[] {
  const { activeRuns, maxActiveRuns } = request;
  if (!activeRuns.known) return [stateUnknown("the active runs", activeRuns.detail)];
  if (activeRuns.value === undefined) {
    return [
      {
        code: REFUSAL_CODE.notInstalled,
        message: "This repository has no workflow installed for this kind of run. Work locally.",
      },
    ];
  }
  if (activeRuns.value < maxActiveRuns) return [];
  const activeRunIds = toNonEmptyRunIds(request.activeRunIds);
  return [
    {
      code: REFUSAL_CODE.runLimitReached,
      message: `${activeRuns.value} of ${maxActiveRuns} runs are active on this repository. Wait for an active run to finish before starting another.`,
      ...(activeRunIds === undefined ? {} : { activeRunIds }),
    },
  ];
}

function toNonEmptyRunRefs(
  refs: readonly ActiveRunRef[] | undefined,
): readonly ActiveRunRef[] | undefined {
  return refs !== undefined && refs.length > 0 ? refs : undefined;
}

function findOrgActiveRunRefusals(request: BoundedRunRequest): readonly Refusal[] {
  const { maxActiveTotal, orgActiveRuns } = request;
  if (maxActiveTotal === undefined || orgActiveRuns === undefined) return [];
  if (!orgActiveRuns.known) {
    return [stateUnknown("the active runs across allowlisted repositories", orgActiveRuns.detail)];
  }
  if (orgActiveRuns.value < maxActiveTotal) return [];
  const activeRunIds = toNonEmptyRunIds(request.orgActiveRunIds);
  const activeRuns = toNonEmptyRunRefs(request.orgActiveRunRefs);
  return [
    {
      code: REFUSAL_CODE.runLimitReached,
      message: `${orgActiveRuns.value} of ${maxActiveTotal} runs are active across allowlisted repositories. Wait for an active run to finish before starting another.`,
      ...(activeRunIds === undefined ? {} : { activeRunIds }),
      ...(activeRuns === undefined ? {} : { activeRuns }),
    },
  ];
}

function findChangeLimitRefusals(
  facts: RepositoryFacts,
  openChanges: Reading<number>,
  startedDrafts: number,
): readonly Refusal[] {
  if (facts.changeLimit === null) return [];
  if (!openChanges.known) return [stateUnknown("the open pull requests", openChanges.detail)];
  if (openChanges.value + startedDrafts < facts.changeLimit) return [];
  const expected =
    startedDrafts === 0 ? "" : `, and ${startedDrafts} unfinished runs may open more`;
  return [
    {
      code: REFUSAL_CODE.changeLimitReached,
      message: `${openChanges.value} of ${facts.changeLimit} pull requests are open on this repository${expected}. Finish or close one first.`,
    },
  ];
}

function findChangePermissionRefusals(facts: RepositoryFacts): readonly Refusal[] {
  if (facts.changesAllowed ?? true) return [];
  return [
    {
      code: REFUSAL_CODE.changesNotAllowed,
      message: "This repository does not allow cloud runs to change it. Work locally.",
    },
  ];
}

function findReadonlyFactsRefusals(request: ReadonlyRunRequest): readonly Refusal[] {
  const { facts, usesContextRepositories, visibility } = request;
  if (facts.known) return findBoundedRepositoryRefusals(facts.value, request);
  const needsNoRules = visibility === REPOSITORY_VISIBILITY.public && !usesContextRepositories;
  return [
    ...findPublicTargetRefusals(visibility, request),
    ...(needsNoRules ? [] : [factsUnknown(facts.detail)]),
  ];
}

function findDraftPrFactsRefusals(request: DraftPrRunRequest): readonly Refusal[] {
  const { facts, openChanges, startedDrafts } = request;
  if (!facts.known) return [factsUnknown(facts.detail)];
  return [
    ...findBoundedRepositoryRefusals(facts.value, request),
    ...findChangePermissionRefusals(facts.value),
    ...findChangeLimitRefusals(facts.value, openChanges, startedDrafts),
  ];
}

function findOtherRunFactsRefusals(request: OtherRunRequest): readonly Refusal[] {
  const { facts } = request;
  if (facts === undefined) return [];
  if (!facts.known) return [factsUnknown(facts.detail)];
  return findRepositoryRefusals(facts.value, request);
}

export function findReadonlyRunRefusals(request: ReadonlyRunRequest): readonly Refusal[] {
  return [
    ...findReserveRefusals(request),
    ...findReadonlyFactsRefusals(request),
    ...findActiveRunRefusals(request),
    ...findOrgActiveRunRefusals(request),
  ];
}

export function findDraftPrRunRefusals(request: DraftPrRunRequest): readonly Refusal[] {
  return [
    ...findReserveRefusals(request),
    ...findDraftPrFactsRefusals(request),
    ...findActiveRunRefusals(request),
    ...findOrgActiveRunRefusals(request),
  ];
}

export function findOtherRunRefusals(request: OtherRunRequest): readonly Refusal[] {
  return [...findReserveRefusals(request), ...findOtherRunFactsRefusals(request)];
}
