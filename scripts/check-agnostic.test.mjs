import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { loadExtraPatterns, parseCliArgs, scanRepository, scanText } from "./check-agnostic.mjs";

const SCRIPT_PATH = resolve(fileURLToPath(new URL("./check-agnostic.mjs", import.meta.url)));
const posixPath = (...segments) => `/${segments.join("/")}`;
const winPath = (drive, sep, ...segments) => `${drive}:${sep}${segments.join(sep)}`;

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
  it("accepts clean vendor-agnostic code and URLs with similar path segments", () => {
    const sample = [
      'import { loadSkillCatalog } from "@melodic-software/mcp-skills";',
      'const config = process.env.MCP_CONFIG_PATH ?? "./config.json";',
      'const host = "localhost";',
      'const docs = "https://example.com/home/guide";',
      'const api = "https://api.example.com/Users/profile";',
      'const mount = "/mnt/data/archive";',
    ].join("\n");
    assert.deepEqual(scanText(sample, "packages/demo/src/index.ts"), []);
  });

  const bannedSamples = [
    [
      "CLAUDE_PLUGIN_ env",
      "const root = process.env.CLAUDE_PLUGIN_ROOT;",
      "harness-claude-plugin-env",
    ],
    [
      "CLAUDE_CONFIG_DIR env",
      "const dir = process.env.CLAUDE_CONFIG_DIR;",
      "harness-claude-config-env",
    ],
    ["CODEX_* env", "const home = process.env.CODEX_HOME;", "harness-codex-env"],
    [
      "ANTIGRAVITY_* env",
      "const cfg = process.env.ANTIGRAVITY_CONFIG_DIR;",
      "harness-antigravity-env",
    ],
    ["AGY_* env", "const account = process.env.AGY_ACCOUNT;", "harness-agy-env"],
    ["CURSOR_* env", "const dir = process.env.CURSOR_CONFIG_DIR;", "harness-cursor-env"],
    [
      "Linux home path",
      `const p = '${posixPath("home", "example", "project")}';`,
      "path-linux-home",
    ],
    [
      "PATH-delimited Linux home path",
      `PATH=/usr/bin:${posixPath("home", "example", "bin")}`,
      "path-linux-home",
    ],
    [
      "SCP host-prefixed Linux home path",
      `host:${posixPath("home", "example", "repo")}`,
      "path-linux-home",
    ],
    [
      "compiler flag Linux home path",
      `-I${posixPath("home", "example", "include")}`,
      "path-linux-home",
    ],
    [
      "macOS Users path",
      `const p = '${posixPath("Users", "example", "project")}';`,
      "path-macos-users",
    ],
    [
      "volume-mount macOS Users path",
      `-v data:${posixPath("Users", "example")}`,
      "path-macos-users",
    ],
    [
      "Windows Users path",
      `const p = '${winPath("C", "\\\\", "Users", "example", "project")}';`,
      "path-windows-users",
    ],
    [
      "Windows single-backslash Users path",
      `const p = '${winPath("C", "\\", "Users", "example")}';`,
      "path-windows-users",
    ],
    [
      "Windows forward-slash Users path",
      `const p = '${winPath("C", "/", "Users", "example")}';`,
      "path-windows-users",
    ],
    [
      "Windows alternate drive Users path",
      `const p = '${winPath("D", "\\\\", "Users", "example")}';`,
      "path-windows-users",
    ],
    [
      "WSL mount path",
      `const p = '${posixPath("mnt", "c", "work", "project")}';`,
      "path-wsl-mount",
    ],
    [
      "npx command for an unpublished package",
      "  -- npx -y @melodic-software/demo-mcp",
      "unpublished-package-launch",
    ],
    [
      "npx arguments for an unpublished package",
      'args: ["-y", "@melodic-software/demo-mcp"],',
      "unpublished-package-launch",
    ],
  ];

  for (const [label, line, expectedRule] of bannedSamples) {
    it(`flags ${label}`, () => {
      const violations = scanText(line, "packages/demo/src/bad.ts");
      assert.ok(violations.length >= 1, `expected violation for ${label}`);
      assert.equal(violations[0]?.rule, expectedRule);
      assert.equal(violations[0]?.line, 1);
    });
  }

  it("allows documented harness config env vars only on allowlisted paths", () => {
    const adapterSample = [
      "const a = process.env.CLAUDE_CONFIG_DIR;",
      "const b = process.env.CODEX_HOME;",
      "const c = process.env.ANTIGRAVITY_HOME;",
      "const d = process.env.AGY_PROFILE;",
      "const e = process.env.CURSOR_DIR;",
    ].join("\n");
    assert.deepEqual(
      scanText(adapterSample, "packages/harness-registrar/src/adapters/demo.ts"),
      [],
    );
    const setupLeak = scanText(
      "const dir = env.CLAUDE_CONFIG_DIR;",
      "servers/sql-server/skills/setup/scripts/register.mjs",
    );
    assert.deepEqual(
      setupLeak.map((violation) => violation.rule),
      ["harness-claude-config-env"],
    );

    const pluginLeak = scanText(
      "const root = process.env.CLAUDE_PLUGIN_ROOT;",
      "packages/harness-registrar/src/adapters/claude-code.ts",
    );
    assert.deepEqual(
      pluginLeak.map((violation) => violation.rule),
      ["harness-claude-plugin-env"],
    );

    const pathLeak = scanText(
      `const home = '${posixPath("Users", "example", "repo")}';`,
      "servers/sql-server/skills/setup/scripts/register.mjs",
    );
    assert.deepEqual(
      pathLeak.map((violation) => violation.rule),
      ["path-macos-users"],
    );

    const serverLeak = scanText(
      "const dir = process.env.CLAUDE_CONFIG_DIR;",
      "servers/sql-server/src/main.mjs",
    );
    assert.deepEqual(
      serverLeak.map((violation) => violation.rule),
      ["harness-claude-config-env"],
    );
  });

  it("ignores HTTP(S) URL path segments while still flagging local paths on the same line", () => {
    const localHome = posixPath("home", "example");
    const line = `See https://example.com/home/docs and https://example.com/mnt/c/guide, not ${localHome}`;
    const violations = scanText(line, "docs/guide.md");
    assert.deepEqual(
      violations.map(({ rule, match }) => [rule, match]),
      [["path-linux-home", localHome]],
    );
  });

  it("never exempts external extraPatterns via DEFAULT_ALLOWLIST even when rule IDs collide", () => {
    const collidingExtra = [
      {
        rule: "path-linux-home",
        regex: /\bacme-extra-token\b/g,
        message: "matches external rule reusing built-in rule id",
      },
      {
        rule: "harness-claude-config-env",
        regex: /\bacme-harness-token\b/g,
        message: "matches external rule reusing allowlisted harness rule id",
      },
    ];

    const scannerFileHits = scanText(
      "const leak = 'acme-extra-token';",
      "scripts/check-agnostic.mjs",
      { extraPatterns: collidingExtra },
    );
    assert.deepEqual(
      scannerFileHits.map(({ rule, match }) => [rule, match]),
      [["path-linux-home", "acme-extra-token"]],
    );

    const adapterFileHits = scanText(
      "const leak = 'acme-harness-token';",
      "packages/harness-registrar/src/adapters/claude-code.ts",
      { extraPatterns: collidingExtra },
    );
    assert.deepEqual(
      adapterFileHits.map(({ rule, match }) => [rule, match]),
      [["harness-claude-config-env", "acme-harness-token"]],
    );
  });

  it("reports every hit on a line, in rule order", () => {
    const firstHome = posixPath("home", "example-a");
    const secondHome = posixPath("home", "example-b");
    const wslMount = posixPath("mnt", "c", "work");
    const violations = scanText(
      `const a = '${firstHome}'; const b = '${secondHome}'; const c = '${wslMount}';\nconst d = process.env.CLAUDE_PLUGIN_ROOT;`,
      "packages/demo/src/bad.ts",
    );
    assert.deepEqual(
      violations.map(({ line, rule, match }) => [line, rule, match]),
      [
        [1, "path-linux-home", firstHome],
        [1, "path-linux-home", secondHome],
        [1, "path-wsl-mount", `${posixPath("mnt", "c")}/`],
        [2, "harness-claude-plugin-env", "CLAUDE_PLUGIN_ROOT"],
      ],
    );
  });

  it("treats a file as binary only when a NUL byte is in its first 4096 bytes", () => {
    const sampleHome = posixPath("home", "example");
    const padEarly = 4095 - sampleHome.length - 1;
    const padLate = 4096 - sampleHome.length - 1;
    withTempRepo(
      {
        "packages/demo/early.dat": `${sampleHome} ${"x".repeat(padEarly)}\0`,
        "packages/demo/late.dat": `${sampleHome} ${"x".repeat(padLate)}\0`,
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

  it("scans packages/, servers/, docs/, scripts/, README.md, and AGENTS.md while ignoring build and fixture paths", () => {
    withTempRepo(
      {
        "packages/a/src/clean.ts": 'export const ok = "@melodic-software/mcp-skills";\n',
        "packages/a/dist/generated.js": `export const ignored = "${posixPath("Users", "example", "out")}";\n`,
        "packages/a/node_modules/pkg/index.js": `export const ignored = "${posixPath("home", "example")}";\n`,
        "packages/a/test/fixtures/agnostic-negative/sample.txt": `${posixPath("mnt", "c", "ignored")} ${posixPath("home", "example")}\n`,
        "servers/demo/src/leak.ts": `const dir = '${posixPath("home", "example", "repo")}';\n`,
        "docs/notes.md": `Avoid hardcoding ${posixPath("Users", "example", "workspace")} in docs.\n`,
        "README.md": `Do not point examples at ${posixPath("mnt", "d", "work")}.\n`,
        "AGENTS.md": `Never hardcode ${posixPath("home", "example", "agents")} in agent guidance.\n`,
        "scripts/helper.mjs": "export const token = process.env.CODEX_HOME;\n",
      },
      (root) => {
        const result = scanRepository(root);
        assert.equal(result.scannedFiles, 6);
        assert.deepEqual(
          result.violations.map(({ file, rule }) => [file, rule]),
          [
            ["servers/demo/src/leak.ts", "path-linux-home"],
            ["docs/notes.md", "path-macos-users"],
            ["scripts/helper.mjs", "harness-codex-env"],
            ["README.md", "path-wsl-mount"],
            ["AGENTS.md", "path-linux-home"],
          ],
        );
      },
    );
  });

  it("loads external extra patterns from JSON and enforces them across all scanned files", () => {
    withTempRepo(
      {
        "patterns.json": JSON.stringify({
          patterns: [
            {
              rule: "custom-synthetic-host",
              pattern: "\\bacme-workstation-[0-9]+\\b",
              flags: "i",
              message: "references synthetic private host",
            },
            {
              rule: "custom-synthetic-wrapper",
              pattern: "\\bexample-secret-cli\\b",
              message: "references synthetic private wrapper",
            },
          ],
        }),
        "scripts/check-agnostic.mjs": "const leak = 'acme-workstation-07';\n",
        "docs/guide.md": "Run example-secret-cli before starting.\n",
        "README.md": "Clean readme text.\n",
      },
      (root) => {
        const extraPatterns = loadExtraPatterns(join(root, "patterns.json"));
        const result = scanRepository(root, { extraPatterns });
        assert.equal(result.scannedFiles, 3);
        assert.deepEqual(
          result.violations.map(({ file, rule, match }) => [file, rule, match]),
          [
            ["docs/guide.md", "custom-synthetic-wrapper", "example-secret-cli"],
            ["scripts/check-agnostic.mjs", "custom-synthetic-host", "acme-workstation-07"],
          ],
        );
      },
    );
  });

  it("rejects malformed extra patterns files", () => {
    withTempRepo(
      {
        "bad-json.json": "{not json",
        "bad-shape.json": JSON.stringify({ other: [] }),
        "bad-regex.json": JSON.stringify([
          { rule: "broken", pattern: "[unterminated", message: "bad regex" },
        ]),
      },
      (root) => {
        assert.throws(() => loadExtraPatterns(join(root, "bad-json.json")), /failed to parse/);
        assert.throws(() => loadExtraPatterns(join(root, "bad-shape.json")), /patterns/);
        assert.throws(
          () => loadExtraPatterns(join(root, "bad-regex.json")),
          /invalid regular expression/,
        );
      },
    );
  });

  it("parses --extra-patterns and AGNOSTIC_EXTRA_PATTERNS_FILE with CLI precedence", () => {
    assert.deepEqual(parseCliArgs([], {}), { help: false, extraPatternsFile: undefined });
    assert.deepEqual(parseCliArgs([], { AGNOSTIC_EXTRA_PATTERNS_FILE: "  ./org.json  " }), {
      help: false,
      extraPatternsFile: "./org.json",
    });
    assert.deepEqual(
      parseCliArgs(["--extra-patterns", "./cli.json"], {
        AGNOSTIC_EXTRA_PATTERNS_FILE: "./env.json",
      }),
      { help: false, extraPatternsFile: "./cli.json" },
    );
    assert.deepEqual(parseCliArgs(["--help"], {}), { help: true, extraPatternsFile: undefined });
    assert.throws(() => parseCliArgs(["--extra-patterns", "   "], {}), /non-empty file path/);
  });

  it("exits 1 when only the root AGENTS.md contains a forbidden harness variable", () => {
    const script = "scripts/check-agnostic.mjs";
    withTempRepo(
      {
        [script]: readFileSync(SCRIPT_PATH),
        "AGENTS.md": "# Setup\nCODEX_HOME\n",
      },
      (root) => {
        const run = spawnSync(process.execPath, [script], { cwd: root, encoding: "utf8", env: {} });
        assert.equal(run.status, 1, run.stderr || run.stdout);
        assert.match(run.stderr, /^AGENTS\.md:2: \[harness-codex-env\]/m);
      },
    );
  });

  it("exits 0 on --help and exits 2 on invalid CLI arguments", () => {
    const helpRun = spawnSync(process.execPath, [SCRIPT_PATH, "--help"], { encoding: "utf8" });
    assert.equal(helpRun.status, 0);
    assert.match(helpRun.stdout, /--extra-patterns/);

    const badRun = spawnSync(process.execPath, [SCRIPT_PATH, "--unknown-flag"], {
      encoding: "utf8",
    });
    assert.equal(badRun.status, 2);
    assert.match(badRun.stderr, /check-agnostic:/);
  });
});
