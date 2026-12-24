import { createHash, randomBytes } from "node:crypto";

const BINDING_FIELDS = Object.freeze([
  "digest",
  "environment",
  "database",
  "serverIdentity",
  "principalKey",
  "configFingerprint",
]);

export function scriptDigest(text) {
  if (typeof text !== "string")
    throw new TypeError("scriptDigest needs the script text as a string");
  if (!text.isWellFormed()) throw new TypeError("scriptDigest needs text that has a UTF-8 form");
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function checkBinding(binding) {
  if (binding === null || typeof binding !== "object")
    throw new TypeError("a script binding must be an object");
  for (const field of BINDING_FIELDS) {
    const value = binding[field];
    if (typeof value !== "string" || value === "")
      throw new TypeError(`script binding field ${field} must be a non-empty string`);
  }
  return binding;
}

export function createTokenStore(options) {
  const { monotonicNow, lifetimeMs } = options ?? {};
  if (typeof monotonicNow !== "function")
    throw new TypeError("createTokenStore needs monotonicNow as a function");
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0) {
    throw new TypeError("createTokenStore needs lifetimeMs as a positive integer");
  }
  const entries = new Map();

  const prune = (now) => {
    for (const [token, entry] of entries) if (now >= entry.expiresAt) entries.delete(token);
  };

  const live = (token) => {
    const entry = typeof token === "string" ? entries.get(token) : undefined;
    if (entry === undefined) return { entry: undefined, refusal: { ok: false, kind: "unknown" } };
    if (monotonicNow() >= entry.expiresAt) {
      entries.delete(token);
      return { entry: undefined, refusal: { ok: false, kind: "expired" } };
    }
    if (entry.consumed) return { entry: undefined, refusal: { ok: false, kind: "reused" } };
    return { entry, refusal: undefined };
  };

  return {
    issue(binding) {
      const { digest, environment, database, serverIdentity, principalKey, configFingerprint } =
        checkBinding(binding);
      const now = monotonicNow();
      prune(now);
      const token = randomBytes(16).toString("base64url");
      const expiresAt = now + lifetimeMs;
      entries.set(token, {
        binding: { digest, environment, database, serverIdentity, principalKey, configFingerprint },
        expiresAt,
        consumed: false,
        dryRunCompleted: false,
        signature: undefined,
      });
      return { token, expiresAt };
    },

    complete(token, signature) {
      if (signature === null || typeof signature !== "object")
        throw new TypeError("complete needs the dry-run signature as an object");
      const { entry, refusal } = live(token);
      if (refusal) return refusal;
      if (entry.dryRunCompleted) return { ok: false, kind: "already-completed" };
      entry.signature = structuredClone(signature);
      entry.dryRunCompleted = true;
      return { ok: true };
    },

    redeem(token, binding) {
      checkBinding(binding);
      const { entry, refusal } = live(token);
      if (refusal) return refusal;
      entry.consumed = true;
      if (!entry.dryRunCompleted) return { ok: false, kind: "incomplete" };
      const field = BINDING_FIELDS.find((name) => entry.binding[name] !== binding[name]);
      return field === undefined
        ? { ok: true, signature: structuredClone(entry.signature) }
        : { ok: false, kind: "mismatch", field };
    },
  };
}
