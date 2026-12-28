import type { ResolvedCloudDelegateConfig } from "../config.ts";

export const TEST_REPOSITORY = "acme/demo-app";
export const TEST_CONTEXT_REPOSITORY = "acme/lib-a";
export const TEST_WORKFLOW = "on-ad-hoc-agent.yml";
export const TEST_REF = "main";
export const TEST_RUN_ID = 4001;
export const STARTED_RUN = {
  repository: TEST_REPOSITORY,
  runId: TEST_RUN_ID,
  url: `https://github.com/${TEST_REPOSITORY}/actions/runs/${TEST_RUN_ID}`,
};

export const TEST_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: [TEST_REPOSITORY],
  allowedWorkflows: [TEST_WORKFLOW],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
  apiReserve: 0,
  campaignExclusionLabels: ["session-owned"],
  publicStartsEnabled: true,
};
