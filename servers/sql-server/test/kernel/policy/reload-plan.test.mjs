import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { effectiveSettings } from "#src/kernel/config/defaults.mjs";
import { mergeDefaults } from "#src/kernel/config/merge.mjs";
import { bindRegistration, bindReload } from "#src/kernel/config/registration.mjs";
import { writeMustNameDatabase } from "#src/kernel/policy/access-decision.mjs";
import { classifyConfigDiff, planReload } from "#src/kernel/policy/config-diff.mjs";
import { compileAllowList, isPattern } from "#src/kernel/policy/patterns.mjs";

import { problemOf as validate } from "../../support/config-schema.mjs";
import { READER, WRITER } from "../../support/logins.mjs";
import { mulberry32, mutate, PROPERTY_BASE } from "./config-edits.mjs";

const A = "/environments/alpha";
// cant-fail-ok: each reason is the user-facing text an environment-closed refusal names (reference/config.md "Config reload"), so its words are the contract.
const LIST_REPLACED =
  "a config reload replaced its databases list with one that keeps no database already listed, so removing the old names would leave none";
const ENVIRONMENTS_REPLACED =
  "a config reload names no environment already served, so removing the old ones would leave none";

const base = () => ({
  schemaVersion: 1,
  environments: {
    alpha: {
      server: "db.example.test",
      databases: ["app", "reporting", "sales"],
      auth: structuredClone(READER),
      limits: { rowCap: 100, requestTimeoutMs: 20_000 },
    },
    beta: {
      server: "db.example.test",
      databases: ["shop_*"],
      defaultDatabase: "shop_main",
      auth: structuredClone(READER),
    },
  },
});
const edited = (edit, from = base()) => {
  const copy = structuredClone(from);
  edit(copy);
  return copy;
};
const pointersOf = (changes) => changes.map(({ pointer }) => pointer);
const rulesOf = (changes) => changes.map(({ pointer, rule }) => [pointer, rule]);

describe("planReload", () => {
  it("puts the new config in force whole when nothing widens", () => {
    const next = edited((c) => (c.environments.alpha.limits.rowCap = 50));
    const plan = planReload(base(), next, validate);
    assert.equal(plan.config, next);
    assert.deepEqual(pointersOf(plan.applied), [`${A}/limits/rowCap`]);
    assert.deepEqual([plan.widening, plan.held], [[], []]);
  });

  it("applies each narrowing key of a mixed change and keeps each widening key at its value in force", () => {
    const previous = base();
    const next = edited((c) => {
      c.environments.alpha.limits.rowCap = 50;
      c.environments.alpha.databases = ["app", "reporting", "extra"];
      delete c.environments.beta;
      c.environments.alpha.server = "other.example.test";
    });
    const plan = planReload(previous, next, validate);
    assert.deepEqual(pointersOf(plan.applied), [
      `${A}/databases`,
      `${A}/limits/rowCap`,
      "/environments/beta",
    ]);
    assert.deepEqual(pointersOf(plan.widening), [`${A}/databases`, `${A}/server`]);
    assert.deepEqual(
      plan.config,
      edited((c) => {
        c.environments.alpha.limits.rowCap = 50;
        c.environments.alpha.databases = ["app", "reporting"];
        delete c.environments.beta;
      }),
      "the removed database is gone and the added one waits",
    );
    assert.deepEqual(previous, base(), "the config in force is never changed in place");
  });

  it("applies a removal that moves the default database, and a defaultDatabase the removal forces", () => {
    const previous = edited((c) => (c.environments.alpha.defaultDatabase = "app"));
    const next = edited((c) => {
      c.environments.alpha.databases = ["reporting", "sales"];
      c.environments.alpha.defaultDatabase = "sales";
    }, previous);
    const plan = planReload(previous, next, validate);
    assert.equal(plan.config, next);
    assert.deepEqual(rulesOf(plan.applied), [
      [`${A}/databases`, "database-removed"],
      [`${A}/defaultDatabase`, "default-database-removed"],
    ]);
  });

  it("drops a defaultDatabase that names an added database while the removal applies and the addition waits", () => {
    const previous = edited((c) => (c.environments.alpha.defaultDatabase = "app"));
    const next = edited((c) => {
      c.environments.alpha.databases = ["reporting", "extra"];
      c.environments.alpha.defaultDatabase = "extra";
    }, previous);
    const plan = planReload(previous, next, validate);
    assert.deepEqual(plan.config.environments.alpha.databases, ["reporting"]);
    assert.equal(Object.hasOwn(plan.config.environments.alpha, "defaultDatabase"), false);
    assert.deepEqual(
      plan.applied.map(({ pointer, kind }) => [pointer, kind]),
      [
        [`${A}/databases`, "changed"],
        [`${A}/defaultDatabase`, "removed"],
      ],
    );
    assert.deepEqual(rulesOf(plan.widening), [
      [`${A}/databases`, "database-added"],
      [`${A}/defaultDatabase`, "widening-default"],
    ]);
  });

  it("lowers one environment's limits on the next call while another environment's raise waits", () => {
    const previous = edited((c) => {
      c.environments.alpha.limits.lockTimeoutMs = 10_000;
      c.environments.beta.limits = { lockTimeoutMs: 1_000 };
    });
    const next = edited((c) => {
      c.environments.alpha.limits.requestTimeoutMs = 8_000;
      c.environments.alpha.limits.lockTimeoutMs = 5_000;
      c.environments.alpha.limits.rowCap = 50;
      c.environments.beta.limits.lockTimeoutMs = 2_000;
    }, previous);
    const plan = planReload(previous, next, validate);
    assert.deepEqual(pointersOf(plan.applied), [
      `${A}/limits/lockTimeoutMs`,
      `${A}/limits/requestTimeoutMs`,
      `${A}/limits/rowCap`,
    ]);
    assert.deepEqual(pointersOf(plan.widening), ["/environments/beta/limits/lockTimeoutMs"]);
    assert.deepEqual(plan.held, []);
    assert.deepEqual(plan.config.environments.alpha.limits, next.environments.alpha.limits);
    assert.equal(plan.config.environments.beta.limits.lockTimeoutMs, 1_000);
  });

  it("applies a lowered defaults limit whose raise for another environment rests on a held override", () => {
    const previous = edited((c) => {
      c.defaults = { limits: { rowCap: 800 } };
      c.environments.beta.limits = { rowCap: 100 };
    });
    const next = edited((c) => {
      c.defaults.limits.rowCap = 300;
      delete c.environments.beta.limits;
    }, previous);
    assert.deepEqual(
      pointersOf(classifyConfigDiff(previous, next).widening),
      ["/defaults/limits/rowCap", "/environments/beta/limits/rowCap"],
      "the classifier calls both widening",
    );
    const plan = planReload(previous, next, validate);
    assert.deepEqual(rulesOf(plan.applied), [["/defaults/limits/rowCap", "limit-lowered"]]);
    assert.deepEqual(pointersOf(plan.widening), ["/environments/beta/limits/rowCap"]);
    assert.equal(plan.config.environments.beta.limits.rowCap, 100);
  });

  it("holds a narrowing key that widens once a held key is left out, and names why", () => {
    const previous = edited((c) => (c.environments.alpha.limits.wallClockMs = 30_000));
    const next = edited((c) => {
      delete c.environments.alpha.limits.wallClockMs;
      c.environments.alpha.connection = { connectTimeoutMs: 5_000 };
      c.environments.alpha.limits.rowCap = 50;
    }, previous);
    assert.deepEqual(
      pointersOf(classifyConfigDiff(previous, next).narrowing),
      [`${A}/limits/rowCap`, `${A}/limits/wallClockMs`],
      "the classifier calls both narrowing",
    );
    const plan = planReload(previous, next, validate);
    assert.deepEqual(pointersOf(plan.applied), [`${A}/limits/rowCap`]);
    assert.deepEqual(pointersOf(plan.held), [`${A}/limits/wallClockMs`]);
    assert.deepEqual(pointersOf(plan.widening), [`${A}/connection/connectTimeoutMs`]);
    assert.match(plan.reason, /each would widen access/);
    assert.equal(plan.config.environments.alpha.limits.wallClockMs, 30_000);
  });

  it("applies a narrowing key that is safe only after a later one applies", () => {
    const previous = edited((c) => {
      c.defaults = { limits: { wallClockMs: 40_000 } };
      c.environments.beta.limits = { requestTimeoutMs: 30_000 };
    });
    const next = edited((c) => {
      delete c.defaults;
      c.environments.beta.limits.requestTimeoutMs = 10_000;
      c.environments.alpha.server = "other.example.test";
    }, previous);
    const plan = planReload(previous, next, validate);
    assert.deepEqual(pointersOf(plan.applied), [
      "/defaults/limits/wallClockMs",
      "/environments/beta/limits/requestTimeoutMs",
    ]);
    assert.deepEqual(plan.held, []);
    assert.equal(Object.hasOwn(plan.config, "defaults"), false);
  });

  it("closes the environment of a databases list that keeps no name already listed and applies the rest of the change, a revocation in another environment included", () => {
    const previous = edited(
      (c) => (c.environments.beta.write = { auth: structuredClone(WRITER), mode: "off" }),
    );
    const next = edited((c) => {
      c.environments.alpha.databases = ["extra"];
      c.environments.alpha.limits.rowCap = 50;
      delete c.environments.beta.write;
    }, previous);
    const plan = planReload(previous, next, validate);
    assert.deepEqual(rulesOf(plan.applied), [
      [`${A}/databases`, "environment-closed"],
      [`${A}/limits/rowCap`, "limit-lowered"],
      ["/environments/beta/write", "write-block-removed"],
    ]);
    assert.deepEqual(plan.held, []);
    assert.deepEqual(rulesOf(plan.widening), [[`${A}/databases`, "database-added"]]);
    assert.deepEqual(plan.closed, [{ environment: "alpha", reason: LIST_REPLACED }]);
    assert.deepEqual(
      plan.config,
      edited((c) => {
        c.environments.alpha.limits.rowCap = 50;
        delete c.environments.beta.write;
      }, previous),
      "alpha's list keeps its value in force, since the closure refuses every call to it",
    );
    assert.equal(Object.hasOwn(plan, "reason"), false);
  });

  it("closes the environment of a renamed single database and of a pattern narrowed to a name while the rest applies", () => {
    for (const [from, to] of [
      [["app"], ["app2"]],
      [["app*"], ["app"]],
    ]) {
      const previous = edited((c) => (c.environments.alpha.databases = from));
      const next = edited((c) => {
        c.environments.alpha.databases = to;
        c.environments.alpha.limits.rowCap = 50;
      }, previous);
      const plan = planReload(previous, next, validate);
      assert.deepEqual(
        rulesOf(plan.applied),
        [
          [`${A}/databases`, "environment-closed"],
          [`${A}/limits/rowCap`, "limit-lowered"],
        ],
        to[0],
      );
      assert.deepEqual([plan.held, pointersOf(plan.widening)], [[], [`${A}/databases`]], to[0]);
      assert.deepEqual(
        plan.closed.map(({ environment }) => environment),
        ["alpha"],
        to[0],
      );
      assert.deepEqual(plan.config.environments.alpha.databases, from, to[0]);
    }
  });

  it("closes the environment when the replaced list is all the change holds", () => {
    const previous = base();
    const plan = planReload(
      previous,
      edited((c) => (c.environments.alpha.databases = ["extra"])),
      validate,
    );
    assert.deepEqual(plan.config, previous);
    assert.deepEqual(rulesOf(plan.applied), [[`${A}/databases`, "environment-closed"]]);
    assert.deepEqual([plan.held, pointersOf(plan.widening)], [[], [`${A}/databases`]]);
    assert.deepEqual(plan.closed, [{ environment: "alpha", reason: LIST_REPLACED }]);
  });

  it("closes each environment when an edit replaces every environment's databases list", () => {
    const next = edited((c) => {
      c.environments.alpha.databases = ["extra"];
      c.environments.beta.databases = ["shop_main"];
    });
    const plan = planReload(base(), next, validate);
    assert.deepEqual(
      plan.closed.map(({ environment }) => environment),
      ["alpha", "beta"],
    );
    assert.deepEqual(plan.config.environments, base().environments);
    assert.deepEqual(pointersOf(plan.widening), [`${A}/databases`, "/environments/beta/databases"]);
  });

  it("closes every environment an edit replaces, applies the rest, and holds the added one", () => {
    const previous = edited((c) => (c.defaults = { limits: { rowCap: 500 } }));
    const next = edited((c) => {
      c.defaults.limits.rowCap = 50;
      c.environments = { gamma: c.environments.beta };
    }, previous);
    const plan = planReload(previous, next, validate);
    assert.deepEqual(rulesOf(plan.applied), [
      ["/defaults/limits/rowCap", "limit-lowered"],
      [A, "environment-closed"],
      ["/environments/beta", "environment-closed"],
    ]);
    assert.deepEqual(plan.held, []);
    assert.deepEqual(rulesOf(plan.widening), [["/environments/gamma", "environment-added"]]);
    assert.deepEqual(plan.closed, [
      { environment: "alpha", reason: ENVIRONMENTS_REPLACED },
      { environment: "beta", reason: ENVIRONMENTS_REPLACED },
    ]);
    assert.deepEqual(
      plan.config,
      edited((c) => (c.defaults.limits.rowCap = 50), previous),
    );
    assert.equal(validate(plan.config), undefined);
  });

  it("removes an environment, closing none, while another stays served", () => {
    const plan = planReload(
      base(),
      edited((c) => {
        c.environments = { alpha: c.environments.alpha, gamma: c.environments.beta };
      }),
      validate,
    );
    assert.deepEqual(rulesOf(plan.applied), [["/environments/beta", "environment-removed"]]);
    assert.deepEqual(plan.closed, []);
    assert.equal(Object.hasOwn(plan.config.environments, "beta"), false);
  });

  it("holds the whole change when the config built from its narrowing keys breaks a rule, naming the problem", () => {
    const previous = base();
    const next = edited((c) => {
      c.environments.alpha.limits.rowCap = 50;
      c.environments.alpha.server = "other.example.test";
    });
    const plan = planReload(previous, next, (config) =>
      config === previous ? undefined : `${A}/limits/rowCap: a rule the built config breaks`,
    );
    assert.equal(plan.config, previous);
    assert.deepEqual(plan.applied, []);
    assert.deepEqual(plan.closed, []);
    assert.deepEqual(rulesOf(plan.held), [[`${A}/limits/rowCap`, "limit-lowered"]]);
    assert.deepEqual(rulesOf(plan.widening), [[`${A}/server`, "endpoint-changed"]]);
    assert.equal(
      plan.reason,
      `the narrowing keys applied alone do not make a valid config: ${A}/limits/rowCap: a rule the built config breaks`,
    );
  });

  it("holds the whole change when its narrowing keys alone leave a lockTimeoutMs at or above requestTimeoutMs, under the real parser", () => {
    const previous = edited((c) => {
      c.defaults = { limits: { requestTimeoutMs: 10_000 } };
      c.environments.alpha.limits.lockTimeoutMs = 12_000;
    });
    const next = edited((c) => {
      c.defaults.limits.requestTimeoutMs = 15_000;
      delete c.environments.alpha.limits.requestTimeoutMs;
    }, previous);
    assert.deepEqual([validate(previous), validate(next)], [undefined, undefined]);
    const plan = planReload(previous, next, validate);
    assert.equal(plan.config, previous);
    assert.deepEqual([plan.applied, plan.closed], [[], []]);
    assert.deepEqual(rulesOf(plan.held), [[`${A}/limits/requestTimeoutMs`, "limit-lowered"]]);
    assert.deepEqual(rulesOf(plan.widening), [
      ["/defaults/limits/requestTimeoutMs", "limit-raised"],
    ]);
    assert.match(
      plan.reason,
      /^the narrowing keys applied alone do not make a valid config: [\s\S]*\/environments\/alpha\/limits\/lockTimeoutMs: must be below requestTimeoutMs/,
    );
  });

  it("holds the whole change when checking the built config throws", () => {
    const next = edited((c) => {
      c.environments.alpha.limits.rowCap = 50;
      c.environments.alpha.server = "other.example.test";
    });
    const plan = planReload(base(), next, () => {
      throw new Error("boom");
    });
    assert.deepEqual([plan.applied, pointersOf(plan.held)], [[], [`${A}/limits/rowCap`]]);
    assert.match(plan.reason, /could not be applied alone/);
  });

  it("creates a missing container for an added narrowing key and drops one a removal empties", () => {
    const added = edited((c) => {
      c.defaults = { limits: { rowCap: 50 } };
      c.environments.beta.server = "other.example.test";
    });
    assert.deepEqual(planReload(base(), added, validate).config.defaults, {
      limits: { rowCap: 50 },
    });
    const previous = edited((c) => (c.defaults = { limits: { rowCap: 5_000 } }));
    const removed = edited((c) => (c.environments.beta.server = "other.example.test"));
    const plan = planReload(previous, removed, validate);
    assert.deepEqual(pointersOf(plan.applied), ["/defaults/limits/rowCap"]);
    assert.equal(Object.hasOwn(plan.config, "defaults"), false);
  });

  it("holds a first valid config whole", () => {
    const plan = planReload(undefined, base(), validate);
    assert.equal(plan.config, undefined);
    assert.deepEqual(pointersOf(plan.widening), [""]);
  });
});

const LIMITS = ["requestTimeoutMs", "wallClockMs", "lockTimeoutMs", "rowCap"];
const ceiling = (value) => value ?? Number.POSITIVE_INFINITY;
const segmentsOf = (pointer) =>
  pointer
    .split("/")
    .slice(1)
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const atSegments = (config, keys) =>
  keys.reduce((node, key) => (isObject(node) ? node[key] : undefined), config);
const valueAt = (config, pointer) => atSegments(config, segmentsOf(pointer));
const writesOpen = (entry) => entry.write !== undefined && entry.write.mode !== "off";
const resolvedDefault = (entry) =>
  entry.defaultDatabase ?? (isPattern(entry.databases[0]) ? undefined : entry.databases[0]);

const differ = (mine, theirs) => JSON.stringify(mine) !== JSON.stringify(theirs);
const labelsOf = (checks) => checks.filter(([, holds]) => holds).map(([label]) => label);

const settingsIn = (config, name) => {
  const entry = config.environments[name];
  const merged = mergeDefaults(config.defaults, entry);
  return { entry, merged, ...effectiveSettings(merged) };
};

const widerReads = (mine, theirs) =>
  labelsOf([
    ["local", mine.entry.local && !theirs.entry.local],
    ["read validate", !mine.merged.read.validate && theirs.merged.read.validate],
    ["encrypt", mine.connection.encrypt === "optional" && theirs.connection.encrypt !== "optional"],
    [
      "trustServerCertificate",
      mine.connection.trustServerCertificate && !theirs.connection.trustServerCertificate,
    ],
    ["expect", theirs.entry.expect !== undefined && mine.entry.expect === undefined],
    [
      "databases",
      mine.entry.databases.some((database) => !theirs.entry.databases.includes(database)),
    ],
    ...LIMITS.map((key) => [key, mine.limits[key] > theirs.limits[key]]),
  ]);

function widerWrites({ entry: mine }, { entry: theirs }) {
  if (mine.write === undefined) return [];
  return labelsOf([
    ["write open", writesOpen(mine) && !writesOpen(theirs)],
    ["write block", theirs.write === undefined],
    [
      "maxRows",
      theirs.write !== undefined && ceiling(mine.write.maxRows) > ceiling(theirs.write.maxRows),
    ],
  ]);
}

function changedTargets(mine, theirs) {
  const [mode, otherMode] = [mine.connection.encrypt, theirs.connection.encrypt];
  const [write, otherWrite] = [mine.entry.write, theirs.entry.write];
  return labelsOf([
    ...["server", "port", "auth"].map((key) => [key, differ(mine.entry[key], theirs.entry[key])]),
    ["write auth", write && otherWrite && differ(write.auth, otherWrite.auth)],
    ["readMode", mine.merged.readMode !== theirs.merged.readMode],
    ["encrypt", mode !== otherMode && ![mode, otherMode].includes("optional")],
    ...["caFile", "hostNameInCertificate", "connectTimeoutMs"].map((key) => [
      key,
      mine.connection[key] !== theirs.connection[key],
    ]),
    ["retry", differ(mine.retry, theirs.retry)],
  ]);
}

function widerThan(applied, bound, { exact = true } = {}) {
  return Object.keys(applied.environments).flatMap((name) => {
    if (bound.environments[name] === undefined) return [`${name}: environment`];
    const [mine, theirs] = [settingsIn(applied, name), settingsIn(bound, name)];
    return [
      ...widerReads(mine, theirs),
      ...(exact ? changedTargets(mine, theirs) : []),
      ...widerWrites(mine, theirs),
    ].map((label) => `${name}: ${label}`);
  });
}

function targetsMoved(previous, applied) {
  const before = new Map(
    Object.keys(previous.environments).map((name) => [name, bindRegistration(previous, name)]),
  );
  const found = [];
  for (const [name, binding] of bindReload(applied, Object.keys(applied.environments), {
    previous: before,
  })) {
    const was = before.get(name);
    if (binding.defaultDatabase !== undefined && binding.defaultDatabase !== was?.defaultDatabase)
      found.push(`${name}: default database`);
    if (binding.defaultDatabase !== undefined && !binding.allows(binding.defaultDatabase))
      found.push(`${name}: default database not allowed`);
    if (was !== undefined && writeMustNameDatabase(was) && !writeMustNameDatabase(binding))
      found.push(`${name}: write database implicit`);
  }
  return found;
}

const own = (name, path) => `/environments/${name}/${path}`;
const setters = (config, name, path) => {
  const [block, key] = path.split("/");
  if (config.environments[name]?.[block]?.[key] !== undefined) return [own(name, path)];
  return [
    own(name, path),
    `/defaults/${path}`,
    ...(block === "limits" ? [`/defaults/${key}`] : []),
  ];
};

const FEEDERS = {
  environment: (_config, name) => [`/environments/${name}`],
  wallClockMs: (config, name) =>
    ["limits/wallClockMs", "limits/requestTimeoutMs", "connection/connectTimeoutMs"].flatMap(
      (path) => setters(config, name, path),
    ),
  "write open": (_config, name) => [own(name, "write"), own(name, "write/mode")],
  "write block": (_config, name) => [own(name, "write")],
  maxRows: (_config, name) => [own(name, "write"), own(name, "write/maxRows")],
  expect: (_config, name) => [own(name, "expect")],
  trustServerCertificate: (config, name) =>
    setters(config, name, "connection/trustServerCertificate"),
};

function withValue(config, from, pointer) {
  const copy = structuredClone(config);
  const keys = segmentsOf(pointer);
  const parents = [copy];
  for (const key of keys.slice(0, -1)) {
    if (!isObject(parents.at(-1)[key])) parents.at(-1)[key] = {};
    parents.push(parents.at(-1)[key]);
  }
  const value = atSegments(from, keys);
  if (value === undefined) delete parents.at(-1)[keys.at(-1)];
  else parents.at(-1)[keys.at(-1)] = structuredClone(value);
  for (
    let depth = keys.length - 1;
    depth > 0 &&
    Object.keys(parents[depth]).length === 0 &&
    atSegments(from, keys.slice(0, depth)) === undefined;
    depth -= 1
  ) {
    delete parents[depth - 1][keys[depth - 1]];
  }
  return copy;
}

const HELD_FOR_A_FAILED_CHECK = /^the narrowing keys applied alone do not make a valid config: /;

function closureFaults(previous, candidate, plan) {
  const found = [];
  const closing = plan.applied.filter(({ rule }) => rule === "environment-closed");
  const named = new Set((plan.closed ?? []).map(({ environment }) => environment));
  for (const { pointer } of closing) {
    const name = segmentsOf(pointer)[1];
    const leavesNone = pointer.endsWith("/databases")
      ? !valueAt(candidate, pointer).some((item) => valueAt(previous, pointer).includes(item))
      : !Object.keys(candidate.environments).some((other) =>
          Object.hasOwn(previous.environments, other),
        );
    if (!leavesNone) found.push(`${pointer} closed, yet its removal leaves something to serve`);
    if (!isDeepStrictEqual(valueAt(plan.config, pointer), valueAt(previous, pointer)))
      found.push(`${pointer} closed but not at its value in force`);
    if (!named.has(name)) found.push(`${pointer} closed, yet closed does not name ${name}`);
  }
  for (const name of named)
    if (!closing.some(({ pointer }) => segmentsOf(pointer)[1] === name))
      found.push(`${name} named closed with no closing change`);
  return found;
}

function appliedValue(previous, candidate, config, pointer, waits) {
  const value = valueAt(candidate, pointer);
  if (!waits) return value;
  if (pointer.endsWith("/databases"))
    return value.filter((item) => valueAt(previous, pointer).includes(item));
  const list = valueAt(config, pointer.replace(/defaultDatabase$/, "databases"));
  return value !== undefined && compileAllowList(list)(value) ? value : undefined;
}

function pointerFaults(previous, candidate, plan) {
  const closing = new Set(
    pointersOf(plan.applied.filter(({ rule }) => rule === "environment-closed")),
  );
  const applied = new Set(pointersOf(plan.applied));
  const waiting = new Set(pointersOf([...plan.widening, ...plan.held]));
  const keepsItsValue = (pointer) =>
    isDeepStrictEqual(valueAt(plan.config, pointer), valueAt(previous, pointer));
  const takesTheNewValue = (pointer) =>
    isDeepStrictEqual(
      valueAt(plan.config, pointer),
      appliedValue(previous, candidate, plan.config, pointer, waiting.has(pointer)),
    );
  return [
    ...[...waiting]
      .filter((pointer) => !applied.has(pointer) && !keepsItsValue(pointer))
      .map((pointer) => `${pointer} is held but not at its value in force`),
    ...[...applied]
      .filter((pointer) => !closing.has(pointer) && !takesTheNewValue(pointer))
      .map((pointer) => `${pointer} applied but not at the file's value or its narrowing part`),
  ];
}

const needlesslyHeld = (previous, candidate, plan) =>
  plan.held
    .filter(({ pointer }) => {
      const applied = withValue(plan.config, candidate, pointer);
      return classifyConfigDiff(previous, applied).widening.length === 0;
    })
    .map(({ pointer }) => `${pointer} is held, yet it applies alone without widening`);

function widerThanTheFile(candidate, plan) {
  const closed = new Set((plan.closed ?? []).map(({ environment }) => environment));
  const waiting = pointersOf([...plan.widening, ...plan.held]);
  return widerThan(plan.config, candidate, { exact: false })
    .filter((finding) => {
      const [name, key] = finding.split(": ");
      const feeders = FEEDERS[key]?.(plan.config, name) ?? [];
      return !closed.has(name) && !waiting.some((pointer) => feeders.includes(pointer));
    })
    .map((finding) => `wider than the new file: ${finding}`);
}

function violations(previous, candidate, plan) {
  if (plan.widening.length === 0 && plan.held.length === 0)
    return isDeepStrictEqual(plan.config, candidate)
      ? []
      : ["nothing is held, yet the file is not in force"];
  const found = [
    ...closureFaults(previous, candidate, plan),
    ...(validate(plan.config) === undefined ? [] : ["the config in force is not valid"]),
    ...widerThan(plan.config, previous).map(
      (finding) => `wider than the config in force: ${finding}`,
    ),
    ...targetsMoved(previous, plan.config).map(
      (finding) => `a call naming no database moved: ${finding}`,
    ),
    ...pointerFaults(previous, candidate, plan),
  ];
  if (!HELD_FOR_A_FAILED_CHECK.test(plan.reason ?? "")) {
    return [
      ...found,
      ...needlesslyHeld(previous, candidate, plan),
      ...widerThanTheFile(candidate, plan),
    ];
  }
  if (validate(planReload(previous, candidate, () => undefined).config) === undefined)
    found.push("held whole for a failed check, yet the narrowing keys alone make a valid config");
  return found;
}

const several = (list) => list.length > 1 || isPattern(list[0]);
const movesTargets = (previous, plan) =>
  plan.applied.some(({ rule }) => rule === "database-removed") &&
  Object.keys(plan.config.environments)
    .filter((name) => Object.hasOwn(previous.environments, name))
    .some((name) => {
      const [was, now] = [previous.environments[name], plan.config.environments[name]];
      return (
        resolvedDefault(was) !== resolvedDefault(now) ||
        (several(was.databases) && !several(now.databases))
      );
    });

function reachedBy(previous, plan) {
  const { applied, held, widening } = plan;
  const waits = widening.length > 0 || held.length > 0;
  const widened = new Set(pointersOf(widening));
  const isClosing = ({ rule }) => rule === "environment-closed";
  return {
    pairs: true,
    mixed: waits && applied.length > 0,
    heldNarrowing: held.length > 0 && applied.length > 0,
    wholeHeld: held.length > 0 && applied.length === 0,
    targetsKept: movesTargets(previous, plan),
    split: applied.some((change) => !isClosing(change) && widened.has(change.pointer)),
    listReplaced:
      waits && applied.some((change) => isClosing(change) && change.pointer.endsWith("/databases")),
  };
}

function* generatedPairs(seeds) {
  for (let seed = 1; seed <= seeds; seed += 1) {
    const next = mulberry32(seed);
    const previous = mutate(PROPERTY_BASE(), next, Math.floor(next() * 3));
    const candidate = mutate(previous, next, 1 + Math.floor(next() * 4));
    if (validate(previous) === undefined && validate(candidate) === undefined)
      yield { seed, previous, candidate };
  }
}

describe("planReload over generated config pairs", () => {
  it("never puts in force a config wider than the config in force, nor wider than the new file except where a held widening key feeds it, and holds no narrowing key that applies alone", (t) => {
    const seen = {
      pairs: 0,
      mixed: 0,
      heldNarrowing: 0,
      wholeHeld: 0,
      targetsKept: 0,
      split: 0,
      listReplaced: 0,
    };
    for (const { seed, previous, candidate } of generatedPairs(1_500)) {
      const plan = planReload(previous, candidate, validate);
      for (const [name, reached] of Object.entries(reachedBy(previous, plan))) {
        if (reached) seen[name] += 1;
      }
      assert.deepEqual(
        violations(previous, candidate, plan),
        [],
        `seed ${seed}: ${JSON.stringify({ previous, candidate, plan })}`,
      );
    }
    t.diagnostic(JSON.stringify(seen));
    assert.ok(seen.pairs >= 300, `enough valid pairs: ${JSON.stringify(seen)}`);
    assert.ok(
      seen.mixed >= 30 && seen.heldNarrowing >= 1 && seen.wholeHeld >= 1,
      `the pairs reach partial applies and held narrowing keys: ${JSON.stringify(seen)}`,
    );
    assert.ok(
      seen.targetsKept >= 1,
      `the pairs reach an applied removal that moves the default or leaves one name: ${JSON.stringify(seen)}`,
    );
    assert.ok(
      seen.split >= 1,
      `the pairs reach a list that applies its removal and holds its addition: ${JSON.stringify(seen)}`,
    );
    assert.ok(
      seen.listReplaced >= 1,
      `the pairs reach a list that keeps no name in force and closes its environment: ${JSON.stringify(seen)}`,
    );
  });
});
