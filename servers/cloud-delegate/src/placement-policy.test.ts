import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  findDraftPrRunRefusals,
  findOtherRunRefusals,
  findReadonlyRunRefusals,
  findReserveRefusals,
  type Refusal,
} from "./placement-policy.ts";
import { PUBLIC_FACTS } from "./test-support/facts-command.ts";

const PRIVATE_FACTS = { ...PUBLIC_FACTS, visibility: "private" } as const;
const RESET = "2030-01-01T00:00:00.000Z";

function known<T>(value: T) {
  return { known: true, value } as const;
}

const UNKNOWN = { known: false, detail: "HTTP 502" } as const;

const READONLY = {
  usesContextRepositories: false,
  apiReserve: 500,
  apiBudget: known({ remaining: 500, resetsAt: RESET }),
  facts: known(PUBLIC_FACTS),
  visibility: "public",
  activeRuns: known(0),
  maxActiveRuns: 1,
  publicStartsEnabled: true,
};
const DRAFT_PR = { ...READONLY, openChanges: known(0), startedDrafts: 0 };
const OTHER = {
  usesContextRepositories: false,
  apiReserve: 500,
  apiBudget: READONLY.apiBudget,
  facts: READONLY.facts,
};

type ReadonlyRequest = Parameters<typeof findReadonlyRunRefusals>[0];
type DraftPrRequest = Parameters<typeof findDraftPrRunRefusals>[0];
type OtherRequest = Parameters<typeof findOtherRunRefusals>[0];

function codes(refusals: readonly Refusal[]): string[] {
  return refusals.map((refusal) => refusal.code);
}

const readonlyCodes = (change: Partial<ReadonlyRequest>) =>
  codes(findReadonlyRunRefusals({ ...READONLY, ...change }));
const draftPrCodes = (change: Partial<DraftPrRequest>) =>
  codes(findDraftPrRunRefusals({ ...DRAFT_PR, ...change }));
const otherCodes = (change: Partial<OtherRequest>) =>
  codes(findOtherRunRefusals({ ...OTHER, ...change }));

describe("rules shared by every kind of run", () => {
  const kinds = [
    { name: "read-only", find: readonlyCodes },
    { name: "draft pull request", find: draftPrCodes },
    { name: "other", find: otherCodes },
  ];
  for (const { name, find } of kinds) {
    it(`allows a ${name} run when nothing stands in the way`, () => {
      assert.deepEqual(find({}), []);
      assert.deepEqual(find({ facts: known(PRIVATE_FACTS), visibility: "private" }), []);
    });

    it(`keeps the API reserve for a ${name} run`, () => {
      const left = (remaining: number) => ({
        apiBudget: known({ remaining, resetsAt: RESET }),
      });
      assert.deepEqual(find(left(501)), []);
      assert.deepEqual(find(left(500)), []);
      assert.deepEqual(find(left(499)), ["API_RESERVE_REACHED"]);
      assert.deepEqual(find({ apiBudget: UNKNOWN }), ["STATE_UNKNOWN"]);
      assert.deepEqual(find({ apiBudget: undefined }), []);
    });

    it(`needs the usage allowance for a ${name} run on a non-public repository`, () => {
      const allowance = (usageAllowance: "exhausted" | "unknown") => [
        find({ facts: known({ ...PRIVATE_FACTS, usageAllowance }) }),
        find({ facts: known({ ...PRIVATE_FACTS, visibility: "internal", usageAllowance }) }),
        find({ facts: known({ ...PUBLIC_FACTS, usageAllowance }) }),
      ];
      assert.deepEqual(allowance("exhausted"), [
        ["USAGE_ALLOWANCE_EXHAUSTED"],
        ["USAGE_ALLOWANCE_EXHAUSTED"],
        [],
      ]);
      assert.deepEqual(allowance("unknown"), [["STATE_UNKNOWN"], ["STATE_UNKNOWN"], []]);
    });

    it(`refuses context repositories for a ${name} run where they are off, even on a public target`, () => {
      const facts = known({ ...PUBLIC_FACTS, crossRepositoryRead: false });
      assert.deepEqual(find({ facts, usesContextRepositories: true }), [
        "CONTEXT_REPOSITORIES_OFF",
      ]);
      assert.deepEqual(find({ facts }), []);
    });
  }

  it("names the reset time when the reserve is reached", () => {
    const [refusal] = findReserveRefusals({
      apiReserve: 500,
      apiBudget: known({ remaining: 12, resetsAt: RESET }),
    });
    assert.equal(refusal?.retryAt, RESET);
    assert.match(refusal?.message ?? "", /^12 API calls are left and 500 are reserved\./);
  });

  it("returns every reason at once", () => {
    assert.deepEqual(
      draftPrCodes({
        apiBudget: known({ remaining: 0, resetsAt: RESET }),
        usesContextRepositories: true,
        facts: known({
          ...PRIVATE_FACTS,
          usageAllowance: "exhausted",
          crossRepositoryRead: false,
          changesAllowed: false,
          changeLimit: 1,
        }),
        openChanges: known(1),
        activeRuns: known(1),
      }),
      [
        "API_RESERVE_REACHED",
        "USAGE_ALLOWANCE_EXHAUSTED",
        "CONTEXT_REPOSITORIES_OFF",
        "CHANGES_NOT_ALLOWED",
        "CHANGE_LIMIT_REACHED",
        "RUN_LIMIT_REACHED",
      ],
    );
  });
});

describe("rules for runs with a fixed mode", () => {
  const off = { publicStartsEnabled: false };

  it("refuses starts on a public repository when they are off, and names the approved tool", () => {
    for (const find of [findReadonlyRunRefusals, findDraftPrRunRefusals]) {
      const [refusal, ...others] = find({ ...DRAFT_PR, ...off });
      assert.equal(refusal?.code, "PUBLIC_STARTS_OFF");
      assert.match(refusal?.message ?? "", /dispatch_cloud_workflow .* still works/);
      assert.deepEqual(others, []);
    }
    assert.deepEqual(readonlyCodes({ ...off, facts: UNKNOWN }), ["PUBLIC_STARTS_OFF"]);
    assert.deepEqual(readonlyCodes({ ...off, facts: UNKNOWN, usesContextRepositories: true }), [
      "PUBLIC_STARTS_OFF",
      "STATE_UNKNOWN",
    ]);
  });

  it("takes the visibility from the facts, and leaves other targets unchanged", () => {
    for (const visibility of ["private", "internal"] as const) {
      const facts = known({ ...PUBLIC_FACTS, visibility });
      assert.deepEqual(readonlyCodes({ ...off, facts }), []);
      assert.deepEqual(draftPrCodes({ ...off, facts }), []);
    }
  });

  it("refuses an unknown visibility whether public starts are on or off", () => {
    for (const publicStartsEnabled of [true, false]) {
      const request = { publicStartsEnabled, facts: UNKNOWN, visibility: undefined };
      assert.deepEqual(readonlyCodes(request), ["STATE_UNKNOWN"]);
      assert.deepEqual(draftPrCodes(request), ["STATE_UNKNOWN"]);
    }
  });

  for (const { name, find } of [
    { name: "read-only", find: readonlyCodes },
    { name: "draft pull request", find: draftPrCodes },
  ]) {
    it(`limits active ${name} runs and needs their workflow`, () => {
      const active = (count: number | undefined) =>
        find({ activeRuns: known(count), maxActiveRuns: 2 });
      assert.deepEqual(active(1), []);
      assert.deepEqual(active(2), ["RUN_LIMIT_REACHED"]);
      assert.deepEqual(active(3), ["RUN_LIMIT_REACHED"]);
      assert.deepEqual(active(undefined), ["NOT_INSTALLED"]);
      assert.deepEqual(find({ activeRuns: UNKNOWN }), ["STATE_UNKNOWN"]);
    });
  }
});

describe("rules for changes", () => {
  it("limits open pull requests only for draft pull request runs", () => {
    const facts = known({ ...PUBLIC_FACTS, changeLimit: 2 });
    assert.deepEqual(draftPrCodes({ facts, openChanges: known(1) }), []);
    assert.deepEqual(draftPrCodes({ facts, openChanges: known(2) }), ["CHANGE_LIMIT_REACHED"]);
    assert.deepEqual(draftPrCodes({ facts, openChanges: known(3) }), ["CHANGE_LIMIT_REACHED"]);
    assert.deepEqual(draftPrCodes({ facts, openChanges: UNKNOWN }), ["STATE_UNKNOWN"]);
    assert.deepEqual(draftPrCodes({ openChanges: known(99) }), []);
    const full = known({ ...PUBLIC_FACTS, changeLimit: 0 });
    assert.deepEqual(readonlyCodes({ facts: full }), []);
    assert.deepEqual(otherCodes({ facts: full }), []);
  });

  it("refuses only draft pull request runs where changes are not allowed, and lets the cloud decide when that is not stated", () => {
    const changes = (changesAllowed: boolean | null) => ({
      facts: known({ ...PUBLIC_FACTS, changesAllowed }),
    });
    assert.deepEqual(draftPrCodes(changes(false)), ["CHANGES_NOT_ALLOWED"]);
    assert.deepEqual(draftPrCodes(changes(null)), []);
    assert.deepEqual(readonlyCodes(changes(false)), []);
    assert.deepEqual(otherCodes(changes(false)), []);
  });
});

describe("rules when the repository facts are unknown", () => {
  it("allows a read-only run only on a public target without context repositories", () => {
    assert.deepEqual(readonlyCodes({ facts: UNKNOWN }), []);
    assert.deepEqual(readonlyCodes({ facts: UNKNOWN, usesContextRepositories: true }), [
      "STATE_UNKNOWN",
    ]);
    assert.deepEqual(readonlyCodes({ facts: UNKNOWN, visibility: "private" }), ["STATE_UNKNOWN"]);
    assert.deepEqual(readonlyCodes({ facts: UNKNOWN, visibility: undefined }), ["STATE_UNKNOWN"]);
  });

  it("refuses a draft pull request run, and an other run whose facts source failed", () => {
    assert.deepEqual(draftPrCodes({ facts: UNKNOWN }), ["STATE_UNKNOWN"]);
    assert.deepEqual(otherCodes({ facts: UNKNOWN }), ["STATE_UNKNOWN"]);
  });

  it("applies no repository rule to an other run without a facts source", () => {
    assert.deepEqual(otherCodes({ facts: undefined, usesContextRepositories: true }), []);
  });
});
