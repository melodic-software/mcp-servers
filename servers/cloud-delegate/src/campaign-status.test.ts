import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type CampaignPolicy, readCampaignStatus } from "./campaign-status.ts";
import type { ActiveRun, CampaignIssue, CampaignPort, CampaignSnapshot } from "./port-types.ts";
import {
  activeRun,
  campaignIssue,
  campaignSnapshot,
  linkedIssue,
  TEST_PARENT_NUMBER,
} from "./test-support/campaign.ts";
import { TEST_CONTEXT_REPOSITORY, TEST_REPOSITORY, TEST_WORKFLOW } from "./test-support/config.ts";

const UNLISTED_REPOSITORY = "other-owner/unlisted";
const POLICY: CampaignPolicy = {
  exclusionLabels: ["session-owned"],
  cloudWorkflows: [TEST_WORKFLOW],
  isRepositoryAllowed: (repository) => repository !== UNLISTED_REPOSITORY,
};

function fakePort(
  snapshot: CampaignSnapshot,
  runs: {
    readonly byIssue?: Readonly<Record<string, readonly ActiveRun[]>>;
    readonly unattributed?: readonly ActiveRun[];
  } = {},
) {
  const searched: { readonly repository: string; readonly numbers: readonly number[] }[] = [];
  const port: CampaignPort = {
    async readCampaign() {
      return snapshot;
    },
    async findActiveRuns({ repository, issues }) {
      searched.push({ repository, numbers: issues.map((issue) => issue.number) });
      const byIssue = new Map<number, readonly ActiveRun[]>();
      for (const { number } of issues) {
        const found = runs.byIssue?.[`${repository}#${number}`];
        if (found !== undefined) byIssue.set(number, found);
      }
      return { byIssue, unattributed: runs.unattributed ?? [] };
    },
  };
  return { port, searched };
}

async function readStatus(
  subIssues: readonly CampaignIssue[],
  options: {
    readonly runs?: Parameters<typeof fakePort>[1];
    readonly policy?: Partial<CampaignPolicy>;
    readonly snapshot?: Partial<CampaignSnapshot>;
  } = {},
) {
  const { port, searched } = fakePort(campaignSnapshot(subIssues, options.snapshot), options.runs);
  const status = await readCampaignStatus(
    port,
    { repository: TEST_REPOSITORY, number: TEST_PARENT_NUMBER },
    { ...POLICY, ...options.policy },
  );
  const numbers = (issues: readonly { readonly number: number }[]) => issues.map((i) => i.number);
  return {
    status,
    searched,
    partition: {
      readyToStart: numbers(status.readyToStart),
      blocked: numbers(status.blocked),
      inFlight: numbers(status.inFlight),
      done: numbers(status.done),
    },
  };
}

const NOTHING = { readyToStart: [], blocked: [], inFlight: [], done: [] };
const ref = (number: number, repository = TEST_REPOSITORY) => `${repository}#${number}`;

describe("campaign status", () => {
  it("puts every sub-issue in exactly one group and keeps the parent's order", async () => {
    const { partition } = await readStatus([
      campaignIssue(14, { blockedBy: [linkedIssue(12)] }),
      campaignIssue(13),
      campaignIssue(12, { openPullRequestUrls: ["https://github.com/acme/demo-app/pull/90"] }),
      campaignIssue(11, { state: "CLOSED" }),
      campaignIssue(9),
    ]);
    assert.deepEqual(partition, {
      readyToStart: [13, 9],
      blocked: [14],
      inFlight: [12],
      done: [11],
    });
  });

  it("returns four empty groups for a parent without sub-issues", async () => {
    const { partition, searched } = await readStatus([]);
    assert.deepEqual(partition, NOTHING);
    assert.deepEqual(searched, []);
  });

  describe("dependencies", () => {
    it("makes an issue ready once every issue it waits for is closed", async () => {
      const { partition } = await readStatus([
        campaignIssue(11, {
          blockedBy: [
            linkedIssue(1, { state: "CLOSED" }),
            linkedIssue(2, { state: "CLOSED", repository: TEST_CONTEXT_REPOSITORY }),
          ],
        }),
      ]);
      assert.deepEqual(partition, { ...NOTHING, readyToStart: [11] });
    });

    it("names only the open issues that block, including one in another repository", async () => {
      const { status } = await readStatus([
        campaignIssue(11, {
          blockedBy: [
            linkedIssue(1, { state: "CLOSED" }),
            linkedIssue(2),
            linkedIssue(3, { repository: TEST_CONTEXT_REPOSITORY }),
          ],
        }),
      ]);
      assert.deepEqual(status.blocked[0]?.reasons, [
        { code: "OPEN_DEPENDENCY", issues: [ref(2), ref(3, TEST_CONTEXT_REPOSITORY)] },
      ]);
    });

    it("honors an edge that only the blocking issue reports", async () => {
      const { status } = await readStatus([
        campaignIssue(11, { blocking: [linkedIssue(12)] }),
        campaignIssue(12),
      ]);
      assert.deepEqual(status.blocked[0]?.reasons, [
        { code: "OPEN_DEPENDENCY", issues: [ref(11)] },
      ]);
      assert.deepEqual(status.readyToStart[0]?.openDependents, [ref(12)]);
    });

    it("lists open dependents even when only the dependent reports the edge", async () => {
      const { status } = await readStatus([
        campaignIssue(11),
        campaignIssue(12, { blockedBy: [linkedIssue(11)] }),
        campaignIssue(13, { state: "CLOSED", blockedBy: [linkedIssue(11)] }),
      ]);
      assert.deepEqual(status.readyToStart[0]?.openDependents, [ref(12)]);
    });

    it("keeps a blocker open when the edge and the issue disagree", async () => {
      const { partition } = await readStatus([
        campaignIssue(11, { blockedBy: [linkedIssue(12, { state: "CLOSED" })] }),
        campaignIssue(12),
      ]);
      assert.deepEqual(partition, { ...NOTHING, readyToStart: [12], blocked: [11] });
    });

    it("blocks an issue when some of what it waits for cannot be read", async () => {
      const { status } = await readStatus([campaignIssue(11, { unreadableBlockerCount: 2 })]);
      assert.deepEqual(status.blocked[0]?.reasons, [{ code: "UNREADABLE_DEPENDENCY", count: 2 }]);
    });
  });

  describe("cycles", () => {
    it("blocks every member, names the cycle once and leaves issues outside it alone", async () => {
      const { status, partition } = await readStatus([
        campaignIssue(11, { blockedBy: [linkedIssue(13)] }),
        campaignIssue(12, { blockedBy: [linkedIssue(11)] }),
        campaignIssue(13, { blockedBy: [linkedIssue(12)] }),
        campaignIssue(14, { blockedBy: [linkedIssue(13)] }),
        campaignIssue(15),
      ]);
      const cycle = [ref(11), ref(12), ref(13)];
      assert.deepEqual(status.dependencyCycles, [cycle]);
      assert.deepEqual(partition, {
        ...NOTHING,
        readyToStart: [15],
        blocked: [11, 12, 13, 14],
      });
      assert.deepEqual(status.blocked[0]?.reasons, [
        { code: "OPEN_DEPENDENCY", issues: [ref(13)] },
        { code: "DEPENDENCY_CYCLE", issues: cycle },
      ]);
      assert.deepEqual(status.blocked[3]?.reasons, [
        { code: "OPEN_DEPENDENCY", issues: [ref(13)] },
      ]);
    });

    it("tells separate cycles apart, even when one waits for the other", async () => {
      const { status } = await readStatus([
        campaignIssue(11, { blockedBy: [linkedIssue(12)] }),
        campaignIssue(12, { blockedBy: [linkedIssue(11)] }),
        campaignIssue(13, { blockedBy: [linkedIssue(14), linkedIssue(12)] }),
        campaignIssue(14, { blockedBy: [linkedIssue(13)] }),
      ]);
      assert.deepEqual(status.dependencyCycles, [
        [ref(11), ref(12)],
        [ref(13), ref(14)],
      ]);
    });

    it("reports an issue that waits for itself", async () => {
      const { status } = await readStatus([campaignIssue(11, { blockedBy: [linkedIssue(11)] })]);
      assert.deepEqual(status.dependencyCycles, [[ref(11)]]);
      assert.deepEqual(status.readyToStart, []);
    });

    it("still blocks the open member of a cycle whose other member is closed", async () => {
      const { status, partition } = await readStatus([
        campaignIssue(11, { blockedBy: [linkedIssue(12, { state: "CLOSED" })] }),
        campaignIssue(12, { state: "CLOSED", blockedBy: [linkedIssue(11)] }),
      ]);
      assert.deepEqual(partition, { ...NOTHING, blocked: [11], done: [12] });
      assert.deepEqual(status.blocked[0]?.reasons, [
        { code: "DEPENDENCY_CYCLE", issues: [ref(11), ref(12)] },
      ]);
    });

    it("matches the same repository written in another case", async () => {
      const { status } = await readStatus([
        campaignIssue(11, { blockedBy: [linkedIssue(12, { repository: "Acme/Demo-App" })] }),
        campaignIssue(12, { blockedBy: [linkedIssue(11)] }),
      ]);
      assert.deepEqual(status.dependencyCycles, [[ref(11), ref(12)]]);
    });
  });

  describe("work in flight", () => {
    it("excludes an issue that carries an exclusion label, in any case", async () => {
      const { status } = await readStatus([
        campaignIssue(11, { labels: ["bug", "Session-Owned"] }),
        campaignIssue(12, { labels: ["bug"] }),
      ]);
      assert.deepEqual(status.inFlight[0]?.reasons, [
        { code: "EXCLUSION_LABEL", labels: ["Session-Owned"] },
      ]);
      assert.deepEqual(
        status.readyToStart.map((issue) => issue.number),
        [12],
      );
    });

    it("uses the configured exclusion labels instead of the default", async () => {
      const { partition } = await readStatus(
        [campaignIssue(11, { labels: ["session-owned"] }), campaignIssue(12, { labels: ["hold"] })],
        { policy: { exclusionLabels: ["hold"] } },
      );
      assert.deepEqual(partition, { ...NOTHING, readyToStart: [11], inFlight: [12] });
    });

    it("gives every reason, and what the issue still waits for", async () => {
      const pullRequest = "https://github.com/acme/demo-app/pull/90";
      const run = activeRun(501);
      const { status } = await readStatus(
        [
          campaignIssue(11, {
            labels: ["session-owned"],
            openPullRequestUrls: [pullRequest],
            blockedBy: [linkedIssue(2)],
          }),
        ],
        { runs: { byIssue: { [ref(11)]: [run] } } },
      );
      assert.deepEqual(status.blocked, []);
      assert.deepEqual(status.inFlight[0]?.reasons, [
        { code: "OPEN_PULL_REQUEST", urls: [pullRequest] },
        { code: "ACTIVE_RUN", runs: [run] },
        { code: "EXCLUSION_LABEL", labels: ["session-owned"] },
      ]);
      assert.deepEqual(status.inFlight[0]?.blockedBy, [
        { code: "OPEN_DEPENDENCY", issues: [ref(2)] },
      ]);
    });

    it("treats an active run alone as work in flight", async () => {
      const { partition } = await readStatus([campaignIssue(11), campaignIssue(12)], {
        runs: { byIssue: { [ref(12)]: [activeRun(501)] } },
      });
      assert.deepEqual(partition, { ...NOTHING, readyToStart: [11], inFlight: [12] });
    });

    it("does not start an issue whose linked pull request cannot be read", async () => {
      const { status } = await readStatus([campaignIssue(11, { unreadablePullRequestCount: 1 })]);
      assert.deepEqual(status.inFlight[0]?.reasons, [
        { code: "UNREADABLE_PULL_REQUEST", count: 1 },
      ]);
    });

    it("lists unattributed runs of configured cloud workflows only", async () => {
      const cloudRun = activeRun(501, { workflow: TEST_WORKFLOW.toUpperCase() });
      const { status } = await readStatus([campaignIssue(11)], {
        runs: { unattributed: [cloudRun, activeRun(502, { workflow: "ci.yml" })] },
      });
      assert.deepEqual(status.unattributedRuns, [cloudRun]);
    });
  });

  describe("sub-issues in other repositories", () => {
    it("keeps issues with the same number apart and searches runs in each repository", async () => {
      const { status, searched } = await readStatus(
        [
          campaignIssue(11),
          campaignIssue(11, { repository: TEST_CONTEXT_REPOSITORY }),
          campaignIssue(12, { state: "CLOSED" }),
        ],
        { runs: { byIssue: { [ref(11, TEST_CONTEXT_REPOSITORY)]: [activeRun(501)] } } },
      );
      assert.deepEqual(searched, [
        { repository: TEST_REPOSITORY, numbers: [11] },
        { repository: TEST_CONTEXT_REPOSITORY, numbers: [11] },
      ]);
      assert.equal(status.readyToStart[0]?.repository, TEST_REPOSITORY);
      assert.equal(status.inFlight[0]?.repository, TEST_CONTEXT_REPOSITORY);
    });

    it("blocks an issue outside the allowlist and never reads its repository", async () => {
      const { status, searched } = await readStatus([
        campaignIssue(11, { repository: UNLISTED_REPOSITORY }),
      ]);
      assert.deepEqual(status.blocked[0]?.reasons, [{ code: "REPOSITORY_NOT_ALLOWLISTED" }]);
      assert.deepEqual(searched, []);
    });

    it("reports sub-issues that GitHub counts but does not show", async () => {
      const { status } = await readStatus([], { snapshot: { unreadableSubIssueCount: 3 } });
      assert.equal(status.unreadableSubIssueCount, 3);
    });
  });
});
