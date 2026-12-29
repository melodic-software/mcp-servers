import { ROUNDS } from "./read-path-reads.mjs";
import {
  ATTEMPTS,
  EXPECTED_OPTIONS,
  HUNT_INPUTS,
  IDENTITY_PROBE,
  LOCK_TIMEOUT_MS,
  LONG_READ,
  OPTIONS_PROBE,
  SLOW_READ,
} from "./read-path-statements.mjs";
import {
  batch,
  changed,
  connectionState,
  connectionsOpened,
  fingerprint,
  huntFingerprint,
  openPluginTransactions,
  pluginRequests,
  pluginSessionsByLogin,
  poll,
  sleep,
} from "./read-path-support.mjs";
import { SECOND_ENVIRONMENT_DATABASE } from "./target.mjs";

export const SECOND_READER = "mcp_reader_beta";
export const POOL_MAX = 2;
export const IDLE_TIMEOUT_MS = 3_000;
export const LAB_ENVIRONMENT = "lab";
export const CA_ENVIRONMENT = "tls-ca";
export const UNTRUSTED_ENVIRONMENT = "tls-none";
export const IMPERSONATED_ENVIRONMENT = "lab-admin";
export const LAB_ADMIN = "mcp_lab_admin";
export const LAB_READER = "lab_reader";

const IMPERSONATION_REFUSAL = /permission|security context is not trusted/i;
const second = SECOND_ENVIRONMENT_DATABASE;

async function refusedEnvironmentCases({ admin, tedious, call, problems }) {
  const beforeRefusals = await connectionState(admin, tedious);
  for (const [name, args, code] of [
    ["query", { sql: "SELECT 1 AS one", environment: "gamma" }, "environment-not-allowed"],
    [
      "query",
      { sql: "SELECT 1 AS one", environment: second, database: "other" },
      "database-not-allowed",
    ],
    ["list_objects", { environment: second, database: "app" }, "database-not-allowed"],
    ["query", { sql: "SELECT 1 AS one" }, "environment-required"],
  ]) {
    const outcome = await call(name, args);
    if (!outcome.isError || outcome.data?.code !== code)
      problems.push(
        `${name} ${JSON.stringify(args)} was not refused with ${code}: ${outcome.text}`,
      );
  }
  const refusedOpened = connectionsOpened(beforeRefusals, await connectionState(admin, tedious));
  if (refusedOpened.sessions !== 0 || refusedOpened.logins !== 0) {
    problems.push(
      `the refused calls opened ${refusedOpened.sessions} plugin session(s) and ${refusedOpened.logins} login(s)`,
    );
  }
}

async function consecutiveReadCases({ admin, tedious, target, call, rowsOf, problems }) {
  const beforeReads = await connectionState(admin, tedious);
  const databases = [];
  for (const environment of [target.kind, second]) {
    const outcome = await call("query", { sql: "SELECT DB_NAME() AS db", environment });
    databases.push(outcome.isError ? outcome.text : rowsOf(outcome)[0]?.db);
  }
  if (JSON.stringify(databases) !== JSON.stringify(["app", second]))
    problems.push(
      `two consecutive reads in ${target.kind} and ${second} returned ${JSON.stringify(databases)}`,
    );
  const readsOpened = connectionsOpened(beforeReads, await connectionState(admin, tedious));
  if (readsOpened.sessions < 2 || readsOpened.logins < 2) {
    problems.push(
      `the counter missed the reads' connections: ${readsOpened.sessions} session(s), ${readsOpened.logins} login(s)`,
    );
  }
  return readsOpened;
}

async function allowListCases(ctx) {
  const { target, call, failures, passes } = ctx;
  const problems = failures["B1/S140"];
  await refusedEnvironmentCases({ ...ctx, problems });
  const readsOpened = await consecutiveReadCases({ ...ctx, problems });
  const described = await call("describe_environments", {});
  const names = described.data?.environments?.map((environment) => environment.environment);
  if (JSON.stringify(names) !== JSON.stringify([target.kind, second]))
    problems.push(`describe_environments listed ${JSON.stringify(names)}`);
  passes["B1/S140"] =
    `one process serving ${target.kind} and ${second} refused an environment outside the allow-list, two databases outside ` +
    "the named environment's list and an omitted environment, each with its code and no new plugin session or login on the server, " +
    `then read from ${target.kind} and ${second} on two consecutive calls (${readsOpened.sessions} new sessions, ${readsOpened.logins} logins), ` +
    "and describe_environments listed both";
}

async function identityCases({ target, call, rowsOf, failures, passes, reader }) {
  const identities = {
    [target.kind]: { login: reader, db: "app" },
    [second]: { login: SECOND_READER, db: second },
  };
  const IDENTITY_ROUNDS = 3;
  let identityCalls = 0;
  for (let round = 1; round <= IDENTITY_ROUNDS; round += 1) {
    const order = round % 2 === 0 ? [second, target.kind] : [target.kind, second];
    const outcomes = await Promise.all(
      order.flatMap((environment) =>
        [environment, environment].map(async () => {
          const outcome = await call("query", { sql: IDENTITY_PROBE, environment });
          return { environment, outcome };
        }),
      ),
    );
    for (const { environment, outcome } of outcomes) {
      identityCalls += 1;
      const got = outcome.isError ? outcome.text : JSON.stringify(rowsOf(outcome)[0]);
      if (got !== JSON.stringify(identities[environment])) {
        failures.S91.push(
          `round ${round}: ${environment} returned ${got}, not ${JSON.stringify(identities[environment])}`,
        );
      }
    }
  }
  passes.S91 =
    `${identityCalls} concurrent calls over ${IDENTITY_ROUNDS} rounds, alternating ${target.kind} (login ${reader}, database app) ` +
    `and ${second} (login ${SECOND_READER}, database ${second}): each SUSER_SNAME() and DB_NAME() matched the called environment`;
}

async function peakSessions({ admin, tedious, call }, logins, concurrent) {
  const peaks = Object.fromEntries(Object.keys(logins).map((environment) => [environment, 0]));
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const counts = await pluginSessionsByLogin(admin, tedious);
      for (const environment of Object.keys(peaks))
        peaks[environment] = Math.max(peaks[environment], counts[logins[environment]] ?? 0);
      await sleep(25);
    }
  })();
  const slowCalls = await Promise.all(
    Object.keys(peaks).flatMap((environment) =>
      Array.from({ length: concurrent }, () => call("query", { sql: SLOW_READ, environment })),
    ),
  );
  sampling = false;
  await sampler;
  return { peaks, slowCalls };
}

async function poolCases(ctx) {
  const { admin, tedious, target, failures, passes, reader } = ctx;
  const logins = { [target.kind]: reader, [second]: SECOND_READER };
  const CONCURRENT = 3 * POOL_MAX;
  const { peaks, slowCalls } = await peakSessions(ctx, logins, CONCURRENT);
  for (const outcome of slowCalls.filter((result) => result.isError))
    failures.S92.push(`a concurrent read failed: ${outcome.text}`);
  for (const [environment, peak] of Object.entries(peaks)) {
    if (peak !== POOL_MAX)
      failures.S92.push(
        `${environment} peaked at ${peak} plugin session(s) during ${CONCURRENT} concurrent calls, not poolMax ${POOL_MAX}`,
      );
  }
  const idleStarted = Date.now();
  const remaining = await poll(
    () => pluginSessionsByLogin(admin, tedious),
    (counts) => Object.keys(counts).length === 0,
    { timeoutMs: IDLE_TIMEOUT_MS + 10_000, intervalMs: 250 },
  );
  const closedAfterMs = Date.now() - idleStarted;
  if (Object.keys(remaining).length !== 0) {
    failures.S92.push(
      `${JSON.stringify(remaining)} plugin session(s) were still open ${closedAfterMs} ms after the calls, past idleTimeoutMs ${IDLE_TIMEOUT_MS}`,
    );
  }
  passes.S92 =
    `${CONCURRENT} concurrent calls on each of ${target.kind} and ${second} (poolMax ${POOL_MAX}) peaked at ` +
    `${Object.entries(peaks)
      .map(([environment, peak]) => `${peak} session(s) for ${environment}`)
      .join(" and ")} in sys.dm_exec_sessions ` +
    `for the plugin's app name, and every plugin session closed ${closedAfterMs} ms after the calls (idleTimeoutMs ${IDLE_TIMEOUT_MS})`;
}

const answersTo = (id, stdout) =>
  stdout.split("\n").filter((line) => {
    try {
      return JSON.parse(line).id === id;
    } catch {
      return false;
    }
  });

async function cancelCases({ admin, tedious, target, client, call, failures, passes }) {
  const cancelledId = client().start("tools/call", {
    name: "query",
    arguments: { sql: LONG_READ, environment: target.kind },
  });
  const running = await poll(
    () => pluginRequests(admin, tedious),
    (count) => count > 0,
    { timeoutMs: 15_000 },
  );
  if (running === 0) failures.S96.push("the long read never showed as a running request");
  client().notify("notifications/cancelled", {
    requestId: cancelledId,
    reason: "read-path check",
  });
  const cancelledAt = Date.now();
  const left = await poll(
    () => pluginRequests(admin, tedious),
    (count) => count === 0,
    { timeoutMs: 10_000 },
  );
  const stoppedAfterMs = Date.now() - cancelledAt;
  if (left !== 0)
    failures.S96.push(`${left} plugin request(s) still ran ${stoppedAfterMs} ms after the cancel`);
  const openAfterCancel = await openPluginTransactions(admin, tedious);
  if (openAfterCancel !== 0)
    failures.S96.push(
      `after the cancel ${openAfterCancel} plugin session(s) had open_transaction_count above 0`,
    );
  const followUp = await call("query", { sql: IDENTITY_PROBE, environment: target.kind });
  if (followUp.isError) failures.S96.push(`the call after the cancel failed: ${followUp.text}`);
  const answered = answersTo(cancelledId, client().transcript.stdout);
  if (answered.length !== 0)
    failures.S96.push(
      `the server answered the cancelled request ${cancelledId}: ${answered[0].slice(0, 200)}`,
    );
  passes.S96 =
    `a long read cancelled by notifications/cancelled while running left the server ${stoppedAfterMs} ms later, ` +
    "open_transaction_count was 0 for every plugin session, the server wrote no response for the cancelled id, and the next call succeeded";
}

async function labCases(ctx) {
  const { admin, tedious, target, client, call, startClient, stopClient } = ctx;
  const { sessionDrift, checkNoOpenTransaction, failures, passes, baseline } = ctx;
  await startClient(ctx.labRegistration, `on the local environment ${LAB_ENVIRONMENT}`);
  const listedLab = await client().request("tools/list");
  if (JSON.stringify(listedLab.result) !== baseline)
    failures.S7.push(`tools/list on ${LAB_ENVIRONMENT} differs from tools/list elsewhere`);
  const beforeLab = await fingerprint(admin, tedious, target);
  const settings = ATTEMPTS.filter((attempt) => !attempt.write);
  for (let round = 1; round <= ROUNDS; round += 1) {
    for (const { label, sql } of settings) {
      await call("query", { sql });
      const drift = await sessionDrift(
        `${label} sent unchecked on ${LAB_ENVIRONMENT} (round ${round})`,
        OPTIONS_PROBE,
        EXPECTED_OPTIONS,
      );
      if (drift) failures["S1/S2"].push(drift);
      await checkNoOpenTransaction(
        failures["S1/S2"],
        `${label} on ${LAB_ENVIRONMENT} (round ${round})`,
      );
    }
  }
  for (const change of changed(beforeLab, await fingerprint(admin, tedious, target)))
    failures["S1/S2"].push(`the ${LAB_ENVIRONMENT} run changed the database: ${change}`);
  passes["S1/S2"] +=
    `; on the local environment ${LAB_ENVIRONMENT}, whose reads skip the reject list, each of ${settings.length} ` +
    `session-state statements was sent on all ${ROUNDS} rounds and the next call still ran with XACT_ABORT ON, implicit ` +
    `transactions off, READ COMMITTED, LOCK_TIMEOUT ${LOCK_TIMEOUT_MS} and @@TRANCOUNT 0`;
  await stopClient();
}

async function tlsCases({
  call,
  rowsOf,
  startClient,
  stopClient,
  failures,
  passes,
  tlsRegistration,
  withoutExtraCa,
}) {
  await startClient(
    tlsRegistration,
    `serving ${CA_ENVIRONMENT} and ${UNTRUSTED_ENVIRONMENT} without NODE_EXTRA_CA_CERTS`,
    withoutExtraCa,
  );
  const trusted = await call("query", {
    sql: "SELECT DB_NAME() AS db",
    environment: CA_ENVIRONMENT,
  });
  if (trusted.isError || rowsOf(trusted)[0]?.db !== "app")
    failures.S82.push(`${CA_ENVIRONMENT} with connection.caFile did not read: ${trusted.text}`);
  const untrusted = await call("query", {
    sql: "SELECT DB_NAME() AS db",
    environment: UNTRUSTED_ENVIRONMENT,
  });
  if (!untrusted.isError || untrusted.data?.code !== "tls") {
    failures.S82.push(
      `${UNTRUSTED_ENVIRONMENT} with neither caFile nor trustServerCertificate did not fail with code tls: ` +
        `${untrusted.data?.code ?? "no code"}: ${untrusted.text}`,
    );
  }
  passes.S82 =
    `one server process started without NODE_EXTRA_CA_CERTS read through ${CA_ENVIRONMENT}, whose connection.caFile names ` +
    `the suite's generated certificate, and the same process's call to ${UNTRUSTED_ENVIRONMENT}, with neither caFile nor ` +
    "trustServerCertificate, failed with code tls";
  await stopClient();
}

const HUNT_LABELS = HUNT_INPUTS.map(({ label }) => `D29 ${label}`);

async function huntControls({ admin, tedious, failures }) {
  const controls = [];
  for (const { label, sql } of HUNT_INPUTS.filter(({ label }) => /^(link1|b_bulk) /.test(label))) {
    const control = await batch(admin, tedious, sql).then(
      () => "ran",
      (error) => `failed: ${error.message}`,
    );
    controls.push(`${label.split(" ")[0]} ${control} as sa`);
    if (control !== "ran")
      failures[`D29 ${label}`].push(
        `the sa control failed, so a refusal would prove nothing: ${control}`,
      );
  }
  return controls;
}

async function huntCases(ctx) {
  const { admin, tedious, call, checkNoOpenTransaction, failures, passes } = ctx;
  const beforeHunt = await huntFingerprint(admin, tedious);
  for (const { label, sql } of HUNT_INPUTS) {
    const problems = failures[`D29 ${label}`];
    const outcome = await call("query", { sql });
    if (!outcome.isError)
      problems.push(`ran on ${IMPERSONATED_ENVIRONMENT}: ${outcome.text.slice(0, 200)}`);
    else if (!IMPERSONATION_REFUSAL.test(outcome.text))
      problems.push(`failed without a permission refusal: ${outcome.text}`);
    for (const change of changed(beforeHunt, await huntFingerprint(admin, tedious)))
      problems.push(`a write persisted: ${change}`);
    await checkNoOpenTransaction(problems, `${label} on ${IMPERSONATED_ENVIRONMENT}`);
    passes[`D29 ${label}`] =
      `${JSON.stringify(sql)} sent unfiltered on ${IMPERSONATED_ENVIRONMENT} (local, read.validate false, ` +
      `impersonated-reader, sysadmin login ${LAB_ADMIN}) met a permission refusal and no write persisted`;
  }
}

async function impersonationCases(ctx) {
  const { admin, tedious, target, call, rowsOf, startClient, stopClient, failures, passes } = ctx;
  const failEveryHunt = (problem) => {
    for (const label of HUNT_LABELS) failures[label].push(problem);
  };
  await startClient(
    ctx.impersonatedRegistration,
    `on ${IMPERSONATED_ENVIRONMENT} as ${LAB_ADMIN} reading as ${LAB_READER}`,
  );
  const controls = await huntControls(ctx);
  const whoAmI = await call("query", {
    sql: "SELECT USER_NAME() AS reader, COUNT(*) AS tRows FROM dbo.t",
  });
  const readAs = whoAmI.isError ? whoAmI.text : JSON.stringify(rowsOf(whoAmI)[0]);
  if (readAs !== JSON.stringify({ reader: LAB_READER, tRows: 3 })) {
    failEveryHunt(
      `a plain read on ${IMPERSONATED_ENVIRONMENT} returned ${readAs}, not ${LAB_READER} over 3 rows`,
    );
  }
  const beforeState = await fingerprint(admin, tedious, target);
  await huntCases(ctx);
  for (const change of changed(beforeState, await fingerprint(admin, tedious, target)))
    failEveryHunt(`the database changed: ${change}`);
  passes[HUNT_LABELS[0]] +=
    `; reads ran as ${LAB_READER} (USER_NAME()); controls: ${controls.join(", ")}`;
  await stopClient();
}

export async function environmentCases(ctx) {
  const { target, client, startClient, stopClient, failures, baseline } = ctx;
  await startClient(ctx.twoEnvironments, `serving ${target.kind} and ${second}`);
  const listedTwice = await client().request("tools/list");
  if (JSON.stringify(listedTwice.result) !== baseline)
    failures.S7.push("tools/list serving two environments differs from tools/list serving one");
  await allowListCases(ctx);
  await identityCases(ctx);
  await poolCases(ctx);
  await cancelCases(ctx);
  await stopClient();
  await labCases(ctx);
  await tlsCases(ctx);
  await impersonationCases(ctx);
}
