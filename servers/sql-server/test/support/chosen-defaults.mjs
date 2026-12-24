import { readFileSync } from "node:fs";

const doc = readFileSync(
  new URL(import.meta.resolve("#reference/read-safety-measurement.md")),
  "utf8",
);
const start = doc.indexOf("## Chosen defaults");
const section = doc.slice(start, doc.indexOf("\n## ", start + 1));

export const chosen = Object.fromEntries(
  [...section.matchAll(/^\| `(\w+)` \| ([^|]+?) \|/gm)].map(([, name, value]) => [
    name,
    value.trim(),
  ]),
);
