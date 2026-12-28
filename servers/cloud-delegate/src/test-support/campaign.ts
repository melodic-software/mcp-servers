import type { ActiveRun, CampaignIssue, CampaignSnapshot, LinkedIssue } from "../port-types.ts";
import { TEST_REPOSITORY, TEST_WORKFLOW } from "./config.ts";

export const TEST_PARENT_NUMBER = 10;

export function linkedIssue(number: number, overrides: Partial<LinkedIssue> = {}): LinkedIssue {
  return { repository: TEST_REPOSITORY, number, state: "OPEN", ...overrides };
}

export function campaignIssue(
  number: number,
  overrides: Partial<CampaignIssue> = {},
): CampaignIssue {
  const repository = overrides.repository ?? TEST_REPOSITORY;
  return {
    ...linkedIssue(number),
    title: `Task ${number}`,
    url: `https://github.com/${repository}/issues/${number}`,
    labels: [],
    blockedBy: [],
    unreadableBlockerCount: 0,
    blocking: [],
    openPullRequestUrls: [],
    unreadablePullRequestCount: 0,
    branches: [],
    ...overrides,
  };
}

export function campaignSnapshot(
  subIssues: readonly CampaignIssue[],
  overrides: Partial<CampaignSnapshot> = {},
): CampaignSnapshot {
  return {
    parent: {
      ...linkedIssue(TEST_PARENT_NUMBER),
      title: "Campaign",
      url: `https://github.com/${TEST_REPOSITORY}/issues/${TEST_PARENT_NUMBER}`,
    },
    subIssues,
    unreadableSubIssueCount: 0,
    ...overrides,
  };
}

export function activeRun(id: number, overrides: Partial<ActiveRun> = {}): ActiveRun {
  return {
    id,
    title: `Run ${id}`,
    url: `https://github.com/${TEST_REPOSITORY}/actions/runs/${id}`,
    status: "in_progress",
    workflow: TEST_WORKFLOW,
    ...overrides,
  };
}
