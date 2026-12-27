import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { checkWorkspaceBoundaries } from "./check-workspace-boundaries.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeFixtureRepo(files) {
  const root = mkdtempSync(join(tmpdir(), "workspace-boundaries-"));
  tempDirs.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  return root;
}

describe("workspace architecture boundaries", () => {
  it("passes cleanly across all packages and servers in the live repository", () => {
    const result = checkWorkspaceBoundaries(REPO_ROOT);
    assert.deepEqual(result.violations, []);
    assert.ok(result.workspaces >= 6, `expected >= 6 workspaces, got ${result.workspaces}`);
    assert.ok(result.scannedFiles >= 50, `expected >= 50 files, got ${result.scannedFiles}`);
  });

  it("rejects relative imports that escape a workspace boundary", () => {
    const root = makeFixtureRepo({
      "servers/alpha/package.json": JSON.stringify({ name: "@org/alpha" }),
      "servers/alpha/src/index.ts":
        'import { x } from "../../beta/src/secret.ts";\nexport { x };\n',
      "servers/beta/package.json": JSON.stringify({ name: "@org/beta" }),
      "servers/beta/src/secret.ts": "export const x = 1;\n",
    });
    const result = checkWorkspaceBoundaries(root);
    assert.equal(result.violations.length, 1);
    assert.match(result.violations[0], /escaping workspace boundary servers\/alpha\//);
  });

  it("rejects packages importing servers and servers importing sibling servers", () => {
    const root = makeFixtureRepo({
      "packages/shared/package.json": JSON.stringify({
        name: "@org/shared",
        dependencies: { "@org/alpha": "*" },
      }),
      "packages/shared/src/index.ts": 'import "@org/alpha";\n',
      "servers/alpha/package.json": JSON.stringify({
        name: "@org/alpha",
        dependencies: { "@org/beta": "*" },
      }),
      "servers/alpha/src/index.ts": 'import "@org/beta";\n',
      "servers/beta/package.json": JSON.stringify({ name: "@org/beta" }),
      "servers/beta/src/index.ts": "export const ok = true;\n",
    });
    const result = checkWorkspaceBoundaries(root);
    assert.equal(result.violations.length, 2);
    assert.ok(result.violations.some((v) => v.includes("must not depend on servers/")));
    assert.ok(result.violations.some((v) => v.includes("sibling server package")));
  });

  it("rejects undeclared workspace package imports in non-test source files", () => {
    const root = makeFixtureRepo({
      "packages/shared/package.json": JSON.stringify({ name: "@org/shared" }),
      "packages/shared/src/index.ts": "export const ok = true;\n",
      "servers/alpha/package.json": JSON.stringify({ name: "@org/alpha", dependencies: {} }),
      "servers/alpha/src/index.ts": 'import { ok } from "@org/shared";\nexport { ok };\n',
      "servers/alpha/src/index.test.ts": 'import { ok } from "@org/shared";\nexport { ok };\n',
    });
    const result = checkWorkspaceBoundaries(root);
    assert.equal(result.violations.length, 1);
    assert.match(result.violations[0], /without declaring it in servers\/alpha\/package\.json/);
  });

  it("catches forbidden side-effect and dynamic imports mixed with named imports", () => {
    const root = makeFixtureRepo({
      "servers/alpha/package.json": JSON.stringify({
        name: "@org/alpha",
        dependencies: { "@org/beta": "*" },
      }),
      "servers/alpha/src/side-effect.ts": [
        'import "@org/beta";',
        'import { readFileSync } from "node:fs";',
        "export { readFileSync };",
        "",
      ].join("\n"),
      "servers/alpha/src/dynamic.ts": [
        'import "../../beta/src/secret.ts";',
        'export const load = () => import("@org/beta");',
        'export { readFileSync } from "node:fs";',
        "",
      ].join("\n"),
      "servers/beta/package.json": JSON.stringify({ name: "@org/beta" }),
      "servers/beta/src/secret.ts": "export const x = 1;\n",
    });
    const result = checkWorkspaceBoundaries(root);
    assert.equal(result.violations.length, 3);
    assert.ok(
      result.violations.some((v) => v.includes("side-effect.ts") && v.includes("@org/beta")),
    );
    assert.ok(
      result.violations.some((v) => v.includes("dynamic.ts") && v.includes("escaping workspace")),
    );
    assert.ok(result.violations.some((v) => v.includes("dynamic.ts") && v.includes("@org/beta")));
  });
});
