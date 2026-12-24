import { createHash } from "node:crypto";

import { compareCodeUnits } from "../config/compare.mjs";
import { effectiveSettings } from "../config/defaults.mjs";
import { mergeDefaults } from "../config/merge.mjs";

const digest = (data) => `sha256:${createHash("sha256").update(data).digest("hex")}`;

function canonicalJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("a config fingerprint cannot hold a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const members = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareCodeUnits)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`a config fingerprint cannot hold a ${typeof value}`);
}

export function fileFingerprint(bytes) {
  if (!(bytes instanceof Uint8Array))
    throw new TypeError("fileFingerprint takes the bytes as read, not decoded text");
  return digest(bytes);
}

export const configFingerprint = (config) => digest(canonicalJson(config));

export function environmentFingerprint(config, name) {
  if (!Object.hasOwn(config.environments, name))
    throw new RangeError("the config names no such environment");
  const entry = config.environments[name];
  const merged = mergeDefaults(config.defaults, entry);
  return digest(canonicalJson({ ...entry, ...merged, effective: effectiveSettings(merged) }));
}
