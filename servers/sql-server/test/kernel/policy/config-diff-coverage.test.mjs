import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CONFIG_KEY_CLASSES } from "#src/kernel/policy/config-diff.mjs";

import { byCodeUnit } from "../../support/by-code-unit.mjs";
import { schema } from "../../support/config-schema.mjs";

const WALKED_BRANCHES = ["oneOf", "anyOf"];
const REFUSED = [
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "patternProperties",
  "dependentSchemas",
  "dependentRequired",
  "dependencies",
  "prefixItems",
  "contains",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "$dynamicRef",
];

function resolveRef(root, ref) {
  assert.ok(ref.startsWith("#/"), `only local $ref values are walked, got ${ref}`);
  return ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce((node, segment) => {
      assert.ok(node !== undefined && Object.hasOwn(node, segment), `$ref ${ref} does not resolve`);
      return node[segment];
    }, root);
}

function walkSchema(root) {
  const paths = new Set();
  const visit = (node, path) => {
    if (typeof node !== "object" || node === null) return;
    for (const keyword of REFUSED) {
      if (Object.hasOwn(node, keyword)) throw new Error(`${path || "/"}: ${keyword} is not walked`);
    }
    if (Object.hasOwn(node, "items")) {
      const items = node.items.$ref === undefined ? node.items : resolveRef(root, node.items.$ref);
      if (typeof items === "object" && items !== null && Object.hasOwn(items, "properties")) {
        throw new Error(`${path || "/"}: items holding properties is not walked`);
      }
    }
    if (node.$ref !== undefined) visit(resolveRef(root, node.$ref), path);
    for (const keyword of WALKED_BRANCHES)
      for (const branch of node[keyword] ?? []) visit(branch, path);
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      const at = `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      paths.add(at);
      visit(child, at);
    }
    if (typeof node.additionalProperties === "object" && node.additionalProperties !== null) {
      paths.add(`${path}/*`);
      visit(node.additionalProperties, `${path}/*`);
    }
  };
  visit(root, "");
  return [...paths].sort(byCodeUnit);
}

const coverageGaps = (walked) => ({
  missing: walked.filter((path) => !Object.hasOwn(CONFIG_KEY_CLASSES, path)),
  stale: Object.keys(CONFIG_KEY_CLASSES)
    .filter((path) => !walked.includes(path))
    .sort(byCodeUnit),
});

describe("config-diff key coverage", () => {
  const walked = walkSchema(schema);

  it("has a CONFIG_KEY_CLASSES row for every walked path and no row for an unwalked one", () => {
    assert.deepEqual(coverageGaps(walked), { missing: [], stale: [] });
  });
});
