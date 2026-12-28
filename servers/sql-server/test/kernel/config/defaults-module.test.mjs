import assert from "node:assert/strict";
import { describe, it } from "node:test";

import * as defaults from "#src/kernel/config/defaults.mjs";

import { chosen } from "../../support/chosen-defaults.mjs";

describe("kernel/config/defaults.mjs owns every default", () => {
  it("holds every default at its chosen row, with no default or row left over", () => {
    const owned = Object.entries(defaults).flatMap(([name, value]) => {
      if (typeof value === "function") return [];
      if (name === "DEFAULT_LIMITS") return Object.entries(value);
      return [[name === "ISOLATION_LEVEL" ? "isolation" : name, value]];
    });
    assert.deepEqual(
      Object.fromEntries(owned.map(([name, value]) => [name, String(value)])),
      chosen,
    );
  });

  it("fills each limit a registration leaves out from the defaults", () => {
    assert.deepEqual(defaults.withDefaultLimits({ rowCap: 5 }), {
      requestTimeoutMs: Number(chosen.requestTimeoutMs),
      lockTimeoutMs: Number(chosen.lockTimeoutMs),
      rowCap: 5,
    });
  });

  it("keeps an unset lockTimeoutMs at half a requestTimeoutMs at or below twice the default, so lock-timeout can still fire", () => {
    assert.equal(defaults.withDefaultLimits({ requestTimeoutMs: 5000 }).lockTimeoutMs, 2500);
    assert.equal(defaults.withDefaultLimits({ requestTimeoutMs: 9000 }).lockTimeoutMs, 4500);
    assert.equal(
      defaults.withDefaultLimits({ requestTimeoutMs: 60_000 }).lockTimeoutMs,
      defaults.DEFAULT_LIMITS.lockTimeoutMs,
    );
    assert.equal(
      defaults.withDefaultLimits({ requestTimeoutMs: 5000, lockTimeoutMs: 4000 }).lockTimeoutMs,
      4000,
    );
  });
});
