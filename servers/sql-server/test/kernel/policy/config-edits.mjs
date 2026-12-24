export const READER = {
  type: "sql-login",
  user: { env: "R_USER" },
  password: { env: "R_PASSWORD" },
};
export const WRITER = {
  type: "sql-login",
  user: { env: "W_USER" },
  password: { env: "W_PASSWORD" },
};

export function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}
const pick = (next, list) => list[Math.floor(next() * list.length)];

export const PROPERTY_BASE = () => ({
  schemaVersion: 1,
  defaults: {
    limits: { requestTimeoutMs: 20_000, lockTimeoutMs: 2_000, rowCap: 500, wallClockMs: 30_000 },
  },
  environments: {
    alpha: {
      server: "localhost",
      local: true,
      expect: { serverName: "ALPHA" },
      databases: ["app", "reporting", "sales"],
      auth: structuredClone(READER),
      write: { auth: structuredClone(WRITER), mode: "off", maxRows: 50 },
      limits: { rowCap: 100 },
    },
    beta: {
      server: "db.example.test",
      databases: ["shop_*"],
      defaultDatabase: "shop_main",
      auth: structuredClone(READER),
    },
  },
});

const ensureObject = (owner, key) => {
  if (owner === undefined) return undefined;
  owner[key] ??= {};
  return owner[key];
};

const ownerOf = (c, where) =>
  where === "defaults" ? ensureObject(c, "defaults") : c.environments[where];

const limitsOf = (c, where) => ensureObject(ownerOf(c, where), "limits");

const connectionOf = (c, where) => ensureObject(ownerOf(c, where), "connection");

const setOrDelete = (next, target, key, values) => {
  if (target === undefined) return;
  const value = pick(next, [...values, undefined]);
  if (value === undefined) delete target[key];
  else target[key] = value;
};

const EDITS = [
  (c, next) =>
    setOrDelete(
      next,
      limitsOf(c, pick(next, ["defaults", "alpha", "beta"])),
      pick(next, ["requestTimeoutMs", "lockTimeoutMs", "rowCap", "wallClockMs"]),
      [500, 1_500, 4_000, 12_000, 25_000, 40_000],
    ),
  (c, next) =>
    setOrDelete(
      next,
      connectionOf(c, pick(next, ["defaults", "alpha", "beta"])),
      "connectTimeoutMs",
      [2_000, 5_000, 15_000, 30_000],
    ),
  (c, next) => {
    const where = pick(next, ["defaults", "alpha", "beta"]);
    delete limitsOf(c, where)?.wallClockMs;
    const connection = connectionOf(c, where);
    if (connection !== undefined) connection.connectTimeoutMs = pick(next, [2_000, 5_000]);
  },
  (c, next) => {
    const alpha = c.environments.alpha;
    if (alpha === undefined) return;
    alpha.databases = pick(next, [
      ["app", "reporting", "sales"],
      ["app", "reporting"],
      ["app", "sales"],
      ["app", "reporting", "sales", "extra"],
      ["app", "sales_*"],
    ]);
  },
  (c, next) => {
    const alpha = c.environments.alpha;
    if (alpha === undefined) return;
    const choice = pick(next, ["off", "approve", "none", "unset"]);
    if (choice === "none") delete alpha.write;
    else {
      alpha.write ??= { auth: structuredClone(WRITER) };
      if (choice === "unset") delete alpha.write.mode;
      else alpha.write.mode = choice;
    }
  },
  (c, next) => setOrDelete(next, c.environments.alpha?.write, "maxRows", [10, 50, 200]),
  (c, next) => {
    const alpha = c.environments.alpha;
    if (alpha === undefined) return;
    if (next() < 0.5) delete alpha.expect;
    else alpha.expect = { serverName: "ALPHA" };
  },
  (c, next) =>
    setOrDelete(
      next,
      connectionOf(c, pick(next, ["defaults", "alpha"])),
      "trustServerCertificate",
      [true, false],
    ),
  (c, next) => {
    if (c.environments.beta !== undefined)
      c.environments.beta.server = pick(next, ["db.example.test", "other.example.test"]);
  },
  (c, next) => {
    if (c.environments.beta !== undefined)
      c.environments.beta.auth.user = { env: pick(next, ["R_USER", "R_USER_2"]) };
  },
  (c, next) => {
    if (next() < 0.5) delete c.environments.beta;
    else c.environments.beta ??= structuredClone(PROPERTY_BASE().environments.beta);
  },
  (c, next) =>
    setOrDelete(next, ensureObject(c.environments.alpha ?? {}, "retry"), "maxRetries", [0, 1, 3]),
  (c, next) => {
    const alpha = c.environments.alpha;
    if (alpha !== undefined)
      alpha.databases = pick(next, [
        ["reporting", "sales"],
        ["sales", "app", "reporting"],
        ["app"],
        ["reporting"],
      ]);
  },
  (c, next) =>
    setOrDelete(next, c.environments.alpha, "defaultDatabase", ["app", "reporting", "sales"]),
  (c, next) =>
    setOrDelete(next, ownerOf(c, pick(next, ["defaults", "alpha"])), "readMode", [
      "read-only-principal",
      "filtered-admin",
    ]),
  (c, next) =>
    setOrDelete(next, ensureObject(c.environments.alpha, "read"), "validate", [true, false]),
  (c, next) => setOrDelete(next, c.environments.alpha, "local", [true]),
  (c, next) => {
    const [key, values] = pick(next, [
      ["encrypt", ["strict", "mandatory"]],
      ["hostNameInCertificate", ["alpha.example.test"]],
      ["caFile", ["/etc/ssl/alpha.pem"]],
    ]);
    setOrDelete(next, connectionOf(c, pick(next, ["defaults", "alpha"])), key, values);
  },
  (c, next) => {
    const write = c.environments.alpha?.write;
    if (write !== undefined) write.auth.user = { env: pick(next, ["W_USER", "W_USER_2"]) };
  },
];

export const mutate = (from, next, count) => {
  const copy = structuredClone(from);
  for (let i = 0; i < count; i += 1) pick(next, EDITS)(copy, next);
  return copy;
};
