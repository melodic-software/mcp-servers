import type { ResolvedCloudDelegateConfig } from "../config.ts";

export const TEST_REPOSITORY = "acme/demo-app";
export const TEST_WORKFLOW = "on-ad-hoc-agent.yml";

export const TEST_CONFIG: ResolvedCloudDelegateConfig = {
  source: "file",
  configPath: "/var/configs/cloud-delegate.json",
  repositories: [TEST_REPOSITORY],
  allowedWorkflows: [TEST_WORKFLOW],
  ghCommand: "gh",
  defaultTimeoutMs: 30_000,
  apiReserve: 0,
};
