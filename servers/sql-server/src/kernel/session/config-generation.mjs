import { effectiveSettings } from "../config/defaults.mjs";
import { ConfigError } from "../config/model.mjs";
import { bindAllowList, bindReload, reloadProblems } from "../config/registration.mjs";
import { classifyConfigDiff, planReload } from "../policy/config-diff.mjs";
import { anyFenceRefusal, resolveFences } from "../policy/project-fence.mjs";
import { ToolInputError } from "../policy/refusals.mjs";
import { configFingerprint, fileFingerprint } from "./config-fingerprint.mjs";
import { authOf, compareConnectionIdentity } from "./pool-registry.mjs";
import { formatEvent } from "./session.mjs";

const SAME_TICK_MS = 2_000;

const NO_ENVIRONMENTS = Object.freeze(new Map());
const NO_CLOSED = Object.freeze(new Map());
const ROLES = Object.freeze(["read", "write"]);

const firstProblem = (message) => {
  const [head, next] = message.split("\n");
  return next === undefined ? head : `${head} ${next}`;
};
const sameMarkers = (a, b) =>
  a !== undefined &&
  b !== undefined &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs &&
  a.size === b.size;
const pointers = (changes) => changes.map(({ pointer }) => pointer);
const encoder = new TextEncoder();
const KEEP_TEXT_FLAGS = Object.freeze([
  ["keepText", (audit) => audit?.keepText],
  ["scripts.keepText", (audit) => audit?.scripts?.keepText],
]);

function buildAnnouncement(inForce, pending, closed, closedSince) {
  if (pending === undefined && closed.size === 0) return undefined;
  const payload = {
    fingerprint: inForce?.fingerprint,
    pending: pending === undefined ? [] : [...pending.keys],
  };
  if (pending !== undefined && pending.held.length > 0) payload.narrowingHeld = [...pending.held];
  if (closed.size > 0) payload.closed = [...closed.keys()];
  payload.since = pending?.since ?? closedSince;
  return payload;
}

function retireRoleIfChanged(name, old, next, role, retire) {
  const auth = authOf(old.binding, role);
  if (auth === undefined) return;
  if (next === undefined || authOf(next, role) === undefined) {
    retire({ environment: name, role, auth, removed: true });
    return;
  }
  const identity = compareConnectionIdentity(
    old.binding,
    next,
    role,
    effectiveSettings(old.binding),
    effectiveSettings(next),
  );
  if (!identity.same) retire({ environment: name, role, auth, removed: false });
}

function buildPendingState(plan, fingerprint, nowMs) {
  if (plan.widening.length + plan.held.length === 0) return undefined;
  return {
    keys: pointers(plan.widening),
    held: pointers(plan.held),
    ...(plan.reason === undefined ? {} : { reason: plan.reason }),
    fingerprint,
    since: new Date(nowMs).toISOString(),
  };
}

function buildReloadNamedFields(plan, pending) {
  const named = {};
  if (plan.applied.length > 0) named.narrowing = JSON.stringify(pointers(plan.applied));
  if (pending !== undefined) named.widening = JSON.stringify(pending.keys);
  if (plan.held.length > 0) {
    named.narrowingHeld = JSON.stringify(pending.held);
    named.reason = plan.reason;
  }
  return named;
}

function heldNextMessage(pending, hasClosed) {
  const next = [];
  if (pending !== undefined) {
    next.push(
      pending.held.length === 0
        ? "the keys in widening widen access, so they wait for the next server start (an /mcp reconnect); every other key of the change is in force"
        : "the keys in widening widen access, and the keys in narrowingHeld wait with them for the reason given, until the next server start (an /mcp reconnect); every other key of the change is in force",
    );
  }
  if (hasClosed) {
    next.push(
      "each environment in closed refuses every call until the next server start (an /mcp reconnect), for the reason given; a later change does not reopen it",
    );
  }
  return next.join("; ");
}

function buildConfigHeldNote({ generation, inForce, pending, closed, closedSince, closedList }) {
  const held = {
    generation,
    widening: pending === undefined ? [] : [...pending.keys],
  };
  if (pending !== undefined && pending.held.length > 0) {
    held.narrowingHeld = [...pending.held];
    held.reason = pending.reason;
  }
  if (closed.size > 0) held.closed = closedList();
  held.fingerprint = pending?.fingerprint ?? inForce?.fingerprint;
  held.since = pending?.since ?? closedSince;
  held.next = heldNextMessage(pending, closed.size > 0);
  return held;
}

function buildConfigInvalidNote(path, invalid, generation) {
  return {
    path,
    error: invalid.error,
    generation,
    ...(invalid.fingerprint === undefined ? {} : { fingerprint: invalid.fingerprint }),
  };
}

function assertNotWidening(currentConfig, nextConfig) {
  const { widening } = classifyConfigDiff(currentConfig, nextConfig);
  if (widening.length === 0) return;
  const named = widening
    .map(({ pointer, rule }) => `${pointer === "" ? "(whole config)" : pointer} (${rule})`)
    .join(", ");
  throw new ToolInputError(
    `configText widens ${named}, so nothing was written; a person makes a widening change in the config file by hand and restarts the server`,
    { code: "config-widening" },
  );
}

export function createConfigGenerations({
  source,
  parse,
  launch,
  serve,
  retire,
  clock,
  resolveRoot,
  log = () => {},
  publish = () => {},
}) {
  let inForce;
  let startFailure;
  let invalid;
  let pending;
  const closed = new Map();
  let closedSince;
  let seen;
  let judged;
  let dirty = false;

  const closedList = () => [...closed].map(([environment, reason]) => ({ environment, reason }));
  const report = (outcome, fields) =>
    log(
      formatEvent({
        event: "config-reload",
        path: source.path,
        generation: inForce?.number ?? 0,
        outcome,
        ...fields,
        ...(closed.size === 0 ? {} : { closed: JSON.stringify([...closed.keys()]) }),
      }),
    );
  const announce = () => {
    try {
      publish(buildAnnouncement(inForce, pending, closed, closedSince));
    } catch (error) {
      log(formatEvent({ event: "reload-state-not-written", error }));
    }
  };
  const statOrUndefined = () => {
    try {
      return source.stat();
    } catch {
      return undefined;
    }
  };

  function start() {
    const markers = statOrUndefined();
    let bytes;
    try {
      bytes = source.read();
      judged = fileFingerprint(bytes);
      const config = parse(bytes, `--config ${source.path}`);
      const bound = bindAllowList(config, launch.environments, { write: launch.write });
      inForce = {
        number: 1,
        config,
        fingerprint: judged,
        state: Object.freeze({
          write: launch.write,
          environments: serve(bound, { config }),
          closed: NO_CLOSED,
          fences: resolveFences(config, resolveRoot),
        }),
      };
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      startFailure = `no environment is served: the config ${source.path} is not in force: ${firstProblem(error.message)}`;
      invalid = {
        error: firstProblem(error.message),
        ...(judged === undefined ? {} : { fingerprint: judged }),
      };
    }
    seen = { markers, readAt: clock.now() };
  }

  function retireChanged(previous, bound) {
    for (const [name, old] of previous) {
      const next = bound.get(name);
      for (const role of ROLES) {
        retireRoleIfChanged(name, old, next, role, retire);
      }
    }
  }

  function recordTextDropped(previous, served, configFingerprint) {
    let written = Promise.resolve();
    for (const [environment, { binding, audit }] of served) {
      const before = previous.get(environment)?.binding.audit;
      for (const [flag, read] of KEEP_TEXT_FLAGS) {
        if (!read(before) || read(binding.audit)) continue;
        const notRecorded = (reason, error) =>
          log(
            formatEvent({
              event: "audit-text-dropped-not-recorded",
              environment,
              flag,
              reason,
              ...(error === undefined ? {} : { error }),
            }),
          );
        if (audit?.textDropped === undefined) {
          notRecorded("no audit directory is set");
          continue;
        }
        written = written.then(() =>
          audit
            .textDropped({ environment, flag, configFingerprint })
            .catch((error) => notRecorded("the audit sink cannot record", error)),
        );
      }
    }
  }

  function parseAndCheckReload(bytes, sourceLabel) {
    const config = parse(bytes, sourceLabel);
    const problems = reloadProblems(config, launch.environments, { write: launch.write });
    if (problems.length > 0)
      throw new ConfigError(`the config breaks a rule across its keys:\n${problems.join("\n")}`);
    return config;
  }

  function recordClosedEnvironments(planClosed) {
    for (const { environment, reason } of planClosed) {
      if (launch.environments.includes(environment) && !closed.has(environment))
        closed.set(environment, reason);
    }
    if (closed.size > 0) closedSince ??= new Date(clock.now()).toISOString();
  }

  function commitGeneration(plan, fingerprint, held) {
    recordClosedEnvironments(plan.closed);
    const previous = inForce.state.environments;
    const bound = bindReload(plan.config, launch.environments, {
      write: launch.write,
      previous: new Map([...previous].map(([name, served]) => [name, served.binding])),
      closed,
    });
    inForce = {
      number: inForce.number + 1,
      config: plan.config,
      fingerprint: held ? configFingerprint(plan.config) : fingerprint,
      state: Object.freeze({
        write: launch.write,
        environments: serve(bound, { config: plan.config }),
        closed: new Map(closed),
        fences: resolveFences(plan.config, resolveRoot),
      }),
    };
    retireChanged(previous, bound);
    recordTextDropped(previous, inForce.state.environments, inForce.fingerprint);
  }

  function parseForJudge(bytes, fingerprint) {
    try {
      return parseAndCheckReload(bytes, `--config ${source.path}`);
    } catch (error) {
      const isConfig = error instanceof ConfigError;
      invalid = {
        error: isConfig ? firstProblem(error.message) : "the config could not be checked",
        fingerprint,
      };
      report("invalid", { reason: invalid.error, ...(isConfig ? {} : { error }) });
      return undefined;
    }
  }

  function judge(bytes, fingerprint) {
    const config = parseForJudge(bytes, fingerprint);
    if (config === undefined) return;
    invalid = undefined;
    const plan = planReload(inForce?.config, config, problemOf);
    pending = buildPendingState(plan, fingerprint, clock.now());
    const held = pending !== undefined;
    const named = buildReloadNamedFields(plan, pending);
    if (plan.applied.length === 0) {
      if (!held) inForce = { ...inForce, fingerprint };
      report(held ? "held" : "unchanged", named);
      announce();
      return;
    }
    commitGeneration(plan, fingerprint, held);
    report(held ? "partial" : "applied", named);
    announce();
  }

  function problemOf(config) {
    try {
      parse(encoder.encode(JSON.stringify(config)), `--config ${source.path}`);
      return reloadProblems(config, launch.environments, { write: launch.write })[0];
    } catch (error) {
      if (!(error instanceof ConfigError)) return "the config could not be checked";
      const [head, problem] = error.message.split("\n");
      return problem ?? head;
    }
  }

  function refresh() {
    const markers = statOrUndefined();
    const sameTick =
      markers !== undefined &&
      seen?.readAt !== undefined &&
      Math.abs(seen.readAt - markers.mtimeMs) < SAME_TICK_MS;
    if (!dirty && !sameTick && sameMarkers(markers, seen?.markers)) return;
    dirty = false;
    let bytes;
    try {
      bytes = source.read();
    } catch (error) {
      seen = undefined;
      const reason =
        error instanceof ConfigError ? error.message : `cannot read --config ${source.path}`;
      if (invalid?.error !== reason || invalid.fingerprint !== undefined) {
        invalid = { error: reason };
        judged = undefined;
        report("invalid", { reason });
      }
      return;
    }
    seen = { markers, readAt: clock.now() };
    const fingerprint = fileFingerprint(bytes);
    if (fingerprint === judged) return;
    judged = fingerprint;
    judge(bytes, fingerprint);
  }

  const notes = () => {
    const extras = {};
    const generation = inForce?.number ?? 0;
    if (pending !== undefined) extras.pendingWidening = [...pending.keys];
    if (pending !== undefined || closed.size > 0) {
      extras.configHeld = buildConfigHeldNote({
        generation,
        inForce,
        pending,
        closed,
        closedSince,
        closedList,
      });
    }
    if (invalid !== undefined) {
      extras.configInvalid = buildConfigInvalidNote(source.path, invalid, generation);
    }
    return extras;
  };

  function parseApplyCandidate(bytes) {
    try {
      return parseAndCheckReload(bytes, "configText");
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      throw new ToolInputError(
        `configText is not a valid config, so nothing was written: ${firstProblem(error.message)}`,
      );
    }
  }

  function assertExpectedFingerprint(expectedFingerprint) {
    let current;
    try {
      current = fileFingerprint(source.read());
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      throw new ToolInputError(
        `the config file cannot be read, so nothing was written: ${firstProblem(error.message)}`,
        { code: "config-invalid" },
      );
    }
    if (current !== expectedFingerprint) {
      throw new ToolInputError(
        `the config file's fingerprint is not expectedFingerprint, so nothing was written`,
        { code: "config-fingerprint-mismatch" },
      );
    }
  }

  function buildApplyResult(bytes, plan) {
    return {
      written: true,
      fingerprint: fileFingerprint(bytes),
      generation: inForce?.number ?? 0,
      narrowing: plan.applied,
      widening: plan.widening,
      ...(plan.held.length === 0 ? {} : { narrowingHeld: plan.held, reason: plan.reason }),
      ...(closed.size === 0 ? {} : { closed: closedList() }),
      pendingWidening: pending === undefined ? [] : [...pending.keys],
    };
  }

  const handle = Object.freeze({
    fingerprint: () => inForce?.fingerprint,
    apply({ configText, expectedFingerprint, inside }) {
      const fenced =
        inForce === undefined ? undefined : anyFenceRefusal(inForce.state.fences, inside);
      if (fenced !== undefined) throw fenced;
      const bytes = encoder.encode(configText);
      const config = parseApplyCandidate(bytes);
      const candidate =
        inForce === undefined
          ? anyFenceRefusal(resolveFences(config, resolveRoot), inside)
          : undefined;
      if (candidate !== undefined) throw candidate;
      assertNotWidening(inForce?.config, config);
      assertExpectedFingerprint(expectedFingerprint);
      const plan = planReload(inForce?.config, config, problemOf);
      source.replace(bytes);
      dirty = true;
      refresh();
      return buildApplyResult(bytes, plan);
    },
  });

  function peek() {
    if (inForce === undefined)
      return Object.freeze({
        failure: startFailure,
        environments: NO_ENVIRONMENTS,
        config: handle,
      });
    const { state } = inForce;
    if (invalid === undefined) return Object.freeze({ ...state, config: handle });
    return Object.freeze({
      ...state,
      config: handle,
      invalid: `the config ${source.path} is not valid, so writes are refused until it is fixed: ${invalid.error}`,
    });
  }

  start();
  const stopWatching = source.watch(() => {
    dirty = true;
  });

  return Object.freeze({
    current() {
      refresh();
      return peek();
    },
    peek,
    notes,
    generation: () => inForce?.number ?? 0,
    close: () => stopWatching(),
  });
}
