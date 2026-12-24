import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createFakeAuditSink } from "#src/adapters/audit/fake.mjs";
import { createFakeClock } from "#src/adapters/clock/fake.mjs";
import { SCRIPT_TOKEN_LIFETIME_MS } from "#src/kernel/config/defaults.mjs";
import { REQUIRES_USER_INTERACTION } from "#src/kernel/policy/tool-registry.mjs";
import { createServer, registryFor } from "#src/main.mjs";

import { call, SCRIPTS_ON, scriptStack } from "../../mcp/stack.mjs";
import { byCodeUnit } from "../../support/by-code-unit.mjs";

const SCRIPT = "UPDATE dbo.t SET a = 1;\nGO\nUPDATE dbo.t SET a = 2;\n";
const at = (s) => ({ scriptText: SCRIPT, database: "app", ...s });

async function result(s, name, args) {
  const response = await s.server.handle(call(1, name, args));
  const { result: out } = response;
  return { out, data: out.isError ? out.structuredContent : JSON.parse(out.content[0].text) };
}

const dryRun = (s, args) => result(s, "script_dry_run", at(args));
const commit = async (s, token, args) =>
  (await result(s, "script_commit", at({ ...args, token }))).data;

describe("script_dry_run and script_commit", () => {
  it("a dry run sends each batch once, rolls back, and returns a token with counts and shapes only", async () => {
    const s = scriptStack();
    const { out, data } = await dryRun(s);
    assert.notEqual(out.isError, true);
    assert.equal(data.outcome, "rolled-back");
    assert.equal(typeof data.token, "string");
    assert.deepEqual(data.batches, [
      { records: { 5: 3 }, resultSets: [] },
      { records: { 5: 3 }, resultSets: [] },
    ]);
    assert.deepEqual([data.environment, data.database], ["alpha", "app"]);
    assert.deepEqual(Object.keys(data.limits).sort(byCodeUnit), [
      "batchTimeoutMs",
      "lockTimeoutMs",
      "totalMs",
    ]);
    assert.equal(s.script.batches.length, 2);
  });

  it("a commit with the dry run token commits, and the token is good once", async () => {
    const s = scriptStack();
    const dry = await dryRun(s);
    const committed = await commit(s, dry.data.token);
    assert.equal(committed.outcome, "committed");
    const again = await commit(s, dry.data.token);
    assert.equal(again.code, "script-token-reused");
    assert.equal(s.script.batches.length, 4, "the refused second commit sent nothing");
  });

  it("a data change between dry run and commit rolls back with rolled-back-signature-mismatch", async () => {
    let extra = 0;
    const s = scriptStack({
      onBatch: (_text, server) => {
        server.records += 3 + extra;
      },
    });
    const dry = await dryRun(s);
    extra = 1;
    const committed = await commit(s, dry.data.token);
    assert.equal(committed.code, "rolled-back-signature-mismatch");
    assert.match(
      committed.message,
      /"differences":\[\{"batch":1,"kind":"records","databaseId":5,"dry":3,"commit":4\}/,
    );
  });

  it("refuses before connect, with its code, a token for other script bytes, an unknown token and an expired one", async () => {
    const clock = createFakeClock();
    const s = scriptStack({ clock });
    const dry = await dryRun(s);
    const connects = s.fake.connects();
    assert.equal(
      (await commit(s, dry.data.token, { scriptText: `${SCRIPT} ` })).code,
      "script-token-mismatch",
    );
    assert.equal((await commit(s, "never-issued")).code, "script-token-unknown");
    const fresh = await dryRun(s);
    clock.advance(SCRIPT_TOKEN_LIFETIME_MS);
    assert.equal((await commit(s, fresh.data.token)).code, "script-token-expired");
    assert.equal(s.fake.connects(), connects + 1, "only the second dry run connected");
  });

  it("a token commits one millisecond short of SCRIPT_TOKEN_LIFETIME_MS, the one script token lifetime", async () => {
    const clock = createFakeClock();
    const s = scriptStack({ clock });
    const dry = await dryRun(s);
    clock.advance(SCRIPT_TOKEN_LIFETIME_MS - 1);
    assert.equal((await commit(s, dry.data.token)).outcome, "committed");
  });

  it("refuses a script a static rule catches with script-refused, naming the rule, and sends nothing", async () => {
    const s = scriptStack();
    const { data } = await dryRun(s, { scriptText: "ROLLBACK; SEND ON CONVERSATION @h (N'x')" });
    assert.equal(data.code, "script-refused");
    assert.match(data.message, /statement-after-transaction-end/);
    assert.equal(s.fake.connects(), 0);
  });

  it("refuses scripts on an environment without scripts.mode approve with scripts-not-opted-in", async () => {
    const s = scriptStack({ environments: { alpha: { local: true } } });
    assert.equal((await dryRun(s)).data.code, "scripts-not-opted-in");
    assert.equal(s.fake.connects(), 0);
  });

  it("refuses scripts without --write, and while the config file is invalid", async () => {
    const off = scriptStack({ write: false });
    assert.equal((await dryRun(off)).data.code, "write-not-opted-in");
    const s = scriptStack();
    const invalid = createServer({
      state: { write: true, invalid: "the config file does not parse", environments: s.served },
    });
    const { result: out } = await invalid.handle(call(1, "script_dry_run", at()));
    assert.equal(out.structuredContent.code, "config-invalid");
    assert.equal(s.fake.connects(), 0);
  });

  it("a batch error after a batch was sent is unknown, and no later batch is sent", async () => {
    const s = scriptStack({
      onBatch: () =>
        Object.assign(new Error("Invalid column name."), { kind: "server", number: 207 }),
    });
    const { data } = await dryRun(s);
    assert.equal(data.code, "unknown");
    assert.equal(s.script.batches.length, 1);
  });

  it("records a pending line before the first batch and the outcome after, linking a commit to its dry run", async () => {
    const audit = createFakeAuditSink();
    const s = scriptStack({ audit, environments: { alpha: { ...SCRIPTS_ON, local: false } } });
    const dry = await dryRun(s);
    await commit(s, dry.data.token);
    assert.deepEqual(
      audit.events.map(({ type, tool, outcome }) => [type, tool ?? outcome]),
      [
        ["pending", "script_dry_run"],
        ["outcome", "rolled-back"],
        ["pending", "script_commit"],
        ["outcome", "committed"],
      ],
    );
    const [first, , second] = audit.events;
    assert.equal(first.statementKind, "SCRIPT");
    assert.equal(second.dryRunId, first.id);
  });

  it("refuses a script on an environment that is not local when no audit sink is configured", async () => {
    const s = scriptStack({
      audit: null,
      environments: { alpha: { ...SCRIPTS_ON, local: false } },
    });
    assert.equal((await dryRun(s)).data.code, "audit-unavailable");
    assert.equal(s.fake.connects(), 0);
  });

  it("a reload that changes this environment voids the token; one that changes only another environment keeps it", async () => {
    const clock = createFakeClock();
    const before = scriptStack({ clock, environments: { alpha: SCRIPTS_ON, beta: SCRIPTS_ON } });
    const otherChanged = scriptStack({
      clock,
      environments: {
        alpha: SCRIPTS_ON,
        beta: { ...SCRIPTS_ON, scripts: { mode: "approve", maxBytes: 9999 } },
      },
    });
    const thisChanged = scriptStack({
      clock,
      environments: { alpha: { ...SCRIPTS_ON, scripts: { mode: "approve", maxBytes: 9999 } } },
    });
    const kept = await dryRun(before, { environment: "alpha" });
    assert.equal(
      (await commit(otherChanged, kept.data.token, { environment: "alpha" })).outcome,
      "committed",
    );
    const voided = await dryRun(before, { environment: "alpha" });
    const refused = await commit(thisChanged, voided.data.token);
    assert.equal(refused.code, "script-token-mismatch");
    assert.equal(thisChanged.fake.connects(), 0);
  });

  it("a commit presenting script text a static rule refuses consumes the token", async () => {
    const s = scriptStack();
    const dry = await dryRun(s);
    const refused = await commit(s, dry.data.token, {
      scriptText: "ROLLBACK; SEND ON CONVERSATION @h (N'x')",
    });
    assert.equal(refused.code, "script-token-mismatch");
    assert.equal((await commit(s, dry.data.token)).code, "script-token-reused");
    assert.equal(s.script.batches.length, 2, "only the dry run sent batches");
  });

  it("a commit refused for its client or for no audit sink leaves the token unspent", async () => {
    const clock = createFakeClock();
    const s = scriptStack({ clock });
    const listed = scriptStack({
      clock,
      environments: { alpha: { ...SCRIPTS_ON, acceptedClients: ["listed-client"] } },
    });
    const unaudited = scriptStack({
      clock,
      audit: null,
      environments: { alpha: { ...SCRIPTS_ON, local: false } },
    });
    const dry = await dryRun(s);
    assert.equal((await commit(listed, dry.data.token)).code, "client-not-accepted");
    assert.equal((await commit(unaudited, dry.data.token)).code, "audit-unavailable");
    assert.equal((await commit(s, dry.data.token)).outcome, "committed");
  });

  it("a commit that fails after it started leaves the token consumed", async () => {
    let fail = false;
    const s = scriptStack({
      onBatch: (_text, server) => {
        if (fail)
          return Object.assign(new Error("Invalid column name."), { kind: "server", number: 207 });
        server.records += 3;
        return undefined;
      },
    });
    const dry = await dryRun(s);
    fail = true;
    assert.equal((await commit(s, dry.data.token)).code, "unknown");
    fail = false;
    assert.equal((await commit(s, dry.data.token)).code, "script-token-reused");
  });

  it("S89: a script never retries a connect, even with retry.maxRetries 1", async () => {
    const s = scriptStack({
      driver: { connectError: { kind: "unreachable", message: "connect ECONNREFUSED" } },
      environments: { alpha: { ...SCRIPTS_ON, retry: { maxRetries: 1, baseDelayMs: 1 } } },
    });
    const { data } = await dryRun(s);
    assert.equal(data.code, "unreachable");
    assert.equal(s.fake.attempts(), 1);
  });

  it("under a valid --no-approval both script tools drop the flag and apply_config keeps it; a remote script environment keeps it", () => {
    const flags = (local) => {
      const config = {
        environments: { alpha: { local, write: { auth: {} }, scripts: { mode: "approve" } } },
      };
      const { tools } = registryFor(
        { environments: ["alpha"], write: true, approvalOptOut: true },
        config,
      );
      return Object.fromEntries(
        tools
          .filter((tool) => /^script_|^apply_config$/.test(tool.name))
          .map((tool) => [tool.name, Object.is(tool._meta?.[REQUIRES_USER_INTERACTION], true)]),
      );
    };
    assert.deepEqual(flags(true), {
      script_dry_run: false,
      script_commit: false,
      apply_config: true,
    });
    assert.deepEqual(flags(false), {
      script_dry_run: true,
      script_commit: true,
      apply_config: true,
    });
  });

  it("describe_environments reports the script mode and, when on, the cap and limits in force", async () => {
    const s = scriptStack({ environments: { alpha: SCRIPTS_ON, beta: {} } });
    const { data } = await result(s, "describe_environments", {});
    const byName = Object.fromEntries(
      data.environments.map((entry) => [entry.environment, entry.scripts]),
    );
    assert.equal(byName.alpha.mode, "approve");
    assert.deepEqual(Object.keys(byName.alpha.limits).sort(byCodeUnit), [
      "batchTimeoutMs",
      "lockTimeoutMs",
      "totalMs",
    ]);
    assert.deepEqual(byName.beta, { mode: "off" });
  });
});
