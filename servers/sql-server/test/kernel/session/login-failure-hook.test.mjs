import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { bind, flush, harness, opens, track } from "./harness.mjs";

describe("the login-failure hook", () => {
  it("LOGIN-HOOK 18456 calls the hook once per environment and role per 60 s window, and with no re-fetch makes no retry", async () => {
    const heard = [];
    const h = harness({
      driver: { connectError: { kind: "login", number: 18456, message: "Login failed." } },
      onLoginFailure: (event) => heard.push(event) && false,
    });
    const alpha = bind("alpha", {}, { write: true });
    const call = (role) => h.session(alpha, role).run("app", [{ sql: "SELECT 1 AS n" }]);
    await assert.rejects(call("read"), { code: "auth-failed" });
    await assert.rejects(call("read"), { code: "auth-failed" });
    await assert.rejects(call("write"), { code: "auth-failed" });
    assert.deepEqual(heard, [
      { environment: "alpha", role: "read", windowMs: 60_000 },
      { environment: "alpha", role: "write", windowMs: 60_000 },
    ]);
    assert.equal(h.driver.attempts(), 3);
    h.clock.advance(60_000);
    await assert.rejects(call("read"));
    assert.equal(heard.length, 3);
  });

  it("LOGIN-HOOK a hook that re-fetched retries the connect once", async () => {
    const h = harness({
      driver: {
        connectError: (attempt) =>
          attempt === 1 ? { kind: "login", number: 18456, message: "Login failed." } : undefined,
      },
      onLoginFailure: async () => true,
    });
    await h.session(bind("alpha")).run("app", [{ sql: "SELECT 1 AS n" }]);
    assert.equal(h.driver.attempts(), 2);
  });

  it("LOGIN-HOOK the retry after a re-fetch signs in with the re-fetched credential", async () => {
    let password = "before-refetch";
    const h = harness({
      driver: {
        connectError: (attempt) =>
          attempt === 1 ? { kind: "login", number: 18456, message: "Login failed." } : undefined,
      },
      authentication: () => ({ type: "default", options: { userName: "reader", password } }),
      onLoginFailure: async () => {
        password = "after-refetch";
        return true;
      },
    });
    await h.session(bind("alpha")).run("app", [{ sql: "SELECT 1 AS n" }]);
    assert.deepEqual(
      opens(h.driver).map(({ target }) => target.authentication.options.password),
      ["before-refetch", "after-refetch"],
    );
  });

  it("LOGIN-HOOK a write never retries its connect, even when the hook re-fetched", async () => {
    const h = harness({
      driver: { connectError: { kind: "login", number: 18456, message: "Login failed." } },
      onLoginFailure: async () => true,
    });
    await assert.rejects(
      h.session(bind("alpha", {}, { write: true }), "write").run("app", [{ sql: "SELECT 1 AS n" }]),
      { code: "auth-failed" },
    );
    assert.equal(h.driver.attempts(), 1);
  });

  it("LOGIN-HOOK a re-fetch retry counts against the one retry a read gets", async () => {
    const h = harness({
      driver: {
        connectError: (attempt) =>
          attempt === 1
            ? { kind: "login", number: 40613, message: "not available" }
            : { kind: "login", number: 18456, message: "Login failed." },
      },
      onLoginFailure: async () => true,
    });
    const call = track(h.session(bind("alpha")).run("app", [{ sql: "SELECT 1 AS n" }]));
    await flush();
    h.clock.advance(5_000);
    await flush();
    await flush();
    assert.equal(call.error?.code, "auth-failed");
    assert.equal(
      h.driver.attempts(),
      2,
      "the transient retry used the call's one retry, so the 18456 does not retry",
    );
  });
});
