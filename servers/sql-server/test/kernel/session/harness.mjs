import { createFakeClock } from "#src/adapters/clock/fake.mjs";
import { createFakeDriver } from "#src/adapters/driver/fake.mjs";
import { createFakeIdentity } from "#src/adapters/identity/fake.mjs";
import { effectiveSettings } from "#src/kernel/config/defaults.mjs";
import { principalKey } from "#src/kernel/config/merge.mjs";
import { bindRegistration } from "#src/kernel/config/registration.mjs";
import { createPoolRegistry, poolKey } from "#src/kernel/session/pool-registry.mjs";
import { createSession, formatEvent } from "#src/kernel/session/session.mjs";

export const poolOf = (environment, auth) => poolKey(environment, principalKey(auth));

export const READER = {
  type: "sql-login",
  user: { env: "ALPHA_READER_USER" },
  password: { env: "ALPHA_READER_PASSWORD" },
};
export const WRITER = {
  type: "sql-login",
  user: { env: "ALPHA_WRITER_USER" },
  password: { env: "ALPHA_WRITER_PASSWORD" },
};

export const ONE_SECOND_BUDGET = {
  requestTimeoutMs: 1_000,
  wallClockMs: 1_000,
  lockTimeoutMs: 100,
};
export const HANG_STATEMENTS = { answer: (_sql, { batch }) => (batch ? undefined : "hang") };
export const LOGIN_FAILED = { kind: "login", number: 18456, message: "Login failed." };
export const firstAttempt = (error) => (attempt) => (attempt === 1 ? error : undefined);

export async function flush(turns = 30) {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

export function bind(name, entry = {}, { write = false } = {}) {
  const config = {
    schemaVersion: 1,
    environments: {
      [name]: {
        server: `${name}-db.example.test`,
        port: 1433,
        databases: ["app", "reporting", "shop_east", "shop_west"],
        auth: READER,
        write: { auth: WRITER },
        ...entry,
      },
    },
  };
  return bindRegistration(config, name, { write });
}

export function harness({
  driver = {},
  identity = {},
  authentication,
  limits,
  onLoginFailure,
} = {}) {
  const lines = [];
  const fakeDriver = createFakeDriver(driver);
  const clock = createFakeClock();
  const ident = createFakeIdentity(authentication, identity);
  const registry = createPoolRegistry({
    driver: fakeDriver,
    clock,
    limits,
    onLoginFailure,
    random: () => 0,
    log: (fields) => lines.push(formatEvent(fields)),
  });
  const session = (binding, role = "read") =>
    createSession(role === "write" ? { ...binding, auth: binding.write.auth } : binding, {
      registry,
      identity: ident,
      clock,
      role,
      log: (line) => lines.push(line),
    });
  return { driver: fakeDriver, clock, identity: ident, registry, session, lines };
}

export const checkoutOn = (
  h,
  binding,
  {
    role = "read",
    auth = role === "write" ? binding.write.auth : binding.auth,
    database = "app",
    deadline = 1e9,
  } = {},
) =>
  h.registry.checkout({
    binding,
    role,
    settings: effectiveSettings(binding),
    identity: h.identity,
    auth,
    database,
    appName: "test",
    deadline,
  });

export function track(promise) {
  const record = { settled: false };
  promise.then(
    (value) => Object.assign(record, { settled: true, value }),
    (error) => Object.assign(record, { settled: true, error }),
  );
  return record;
}

export const opens = (driver) => driver.log.filter((entry) => entry.event === "open");
export const requests = (driver) => driver.log.filter((entry) => entry.event === "request");
export const closed = (driver) =>
  driver.log.filter((entry) => entry.event === "closed").map((entry) => entry.id);
export const logged = (h, event) => h.lines.some((line) => line.includes(`event=${event}`));
