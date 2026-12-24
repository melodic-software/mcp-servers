import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import { scanRepository, scanText } from "./check-agnostic.mjs";

function withTempRepo(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "check-agnostic-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = join(root, ...relPath.split("/"));
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content);
    }
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("check-agnostic scanner", () => {
  it("accepts clean vendor-agnostic code including @melodic-software package names", () => {
    const sample = [
      'import { loadSkillCatalog } from "@melodic-software/mcp-skills";',
      'const config = process.env.MCP_CONFIG_PATH ?? "./config.json";',
      'const host = "localhost";',
    ].join("\n");
    assert.deepEqual(scanText(sample, "packages/demo/src/index.ts"), []);
  });

  const bannedSamples = [
    ["ghq reference", "const root = exec('ghq root');", "tool-ghq"],
    ["vault-exec reference", "const cmd = 'vault-exec';", "tool-vault-exec"],
    [
      "CLAUDE_PLUGIN_ env",
      "const root = process.env.CLAUDE_PLUGIN_ROOT;",
      "harness-claude-plugin-env",
    ],
    ["melo-desk host", "const host = 'melo-desk';", "host-melo-desk"],
    ["melo-lap host", "const host = 'melo-lap';", "host-melo-lap"],
    ["generic melo-* prefix", "const host = 'melo-build-01';", "host-melo-prefix"],
    ["Linux home path", "const p = '/home/alice/project';", "path-linux-home"],
    ["Windows Users path", "const p = 'C:\\\\Users\\\\alice\\\\project';", "path-windows-users"],
    ["Windows single-backslash Users path", "const p = 'C:\\Users\\alice';", "path-windows-users"],
  ];

  for (const [label, line, expectedRule] of bannedSamples) {
    it(`flags ${label}`, () => {
      const violations = scanText(line, "packages/demo/src/bad.ts");
      assert.ok(violations.length >= 1, `expected violation for ${label}`);
      assert.equal(violations[0]?.rule, expectedRule);
      assert.equal(violations[0]?.line, 1);
    });
  }

  it("reports every hit on a line, in rule order", () => {
    const violations = scanText("ghq melo-desk ghq\nMELO-LAP", "packages/demo/src/bad.ts");
    assert.deepEqual(
      violations.map(({ line, rule, match }) => [line, rule, match]),
      [
        [1, "tool-ghq", "ghq"],
        [1, "tool-ghq", "ghq"],
        [1, "host-melo-desk", "melo-desk"],
        [2, "host-melo-lap", "MELO-LAP"],
      ],
    );
  });

  it("treats a file as binary only when a NUL byte is in its first 4096 bytes", () => {
    withTempRepo(
      {
        "packages/demo/early.dat": `ghq ${"x".repeat(4091)}\0`,
        "packages/demo/late.dat": `ghq ${"x".repeat(4092)}\0`,
      },
      (root) => {
        const { scannedFiles, violations } = scanRepository(root);
        assert.equal(scannedFiles, 1);
        assert.deepEqual(
          violations.map((violation) => violation.file),
          ["packages/demo/late.dat"],
        );
      },
    );
  });

  it("scans packages/ and servers/ while ignoring dist/, node_modules/, and self-test fixtures", () => {
    withTempRepo(
      {
        "packages/a/src/clean.ts": 'export const ok = "@melodic-software/mcp-skills";\n',
        "packages/a/dist/generated.js": 'export const ignored = "vault-exec";\n',
        "packages/a/node_modules/pkg/index.js": 'export const ignored = "/home/user";\n',
        "packages/a/test/fixtures/agnostic-negative/sample.txt": "vault-exec /home/user\n",
        "servers/demo/src/leak.ts": "const dir = '/home/someone/repo';\n",
        "docs/notes.md": "Docs outside packages/ and servers/ are not scanned: ghq\n",
      },
      (root) => {
        const result = scanRepository(root);
        assert.equal(result.scannedFiles, 2);
        assert.equal(result.violations.length, 1);
        assert.equal(result.violations[0]?.file, "servers/demo/src/leak.ts");
        assert.equal(result.violations[0]?.rule, "path-linux-home");
      },
    );
  });
});
