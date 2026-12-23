import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";

import {
  EMPTY_SKILL_CATALOG,
  type LoadSkillCatalogOptions,
  loadSkillCatalog,
  type SkillCatalog,
} from "./catalog.ts";

const sha256 = (bytes: Buffer): string =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const MIB = 1024 * 1024;
const BODY_MARKER = "body-marker-text";

const skillMd = (
  name: string,
  options: { eol?: string; extra?: readonly string[] } = {},
): string => {
  const { eol = "\n", extra = [] } = options;
  return [
    "---",
    `name: ${name}`,
    `description: Notes for ${name}.`,
    ...extra,
    "---",
    "",
    BODY_MARKER,
    "",
  ].join(eol);
};

interface TreeResult {
  readonly root: string;
  readonly catalog: SkillCatalog;
  readonly lines: string[];
}

function withTree<T>(
  files: Record<string, string | Buffer>,
  fn: (ctx: TreeResult) => T,
  options: Omit<LoadSkillCatalogOptions, "log"> = {},
): T {
  const root = mkdtempSync(join(tmpdir(), "mcp-skills-test-"));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const file = join(root, ...relPath.split("/"));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    const lines: string[] = [];
    const catalog = loadSkillCatalog(root, { ...options, log: (line) => lines.push(line) });
    return fn({ root, catalog, lines });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const servedSkills = (catalog: SkillCatalog): string[] =>
  catalog.skills.map((skill) => skill.frontmatter.name);

function isDeepFrozen(value: unknown, seen = new Set<unknown>()): boolean {
  if (
    (typeof value !== "object" && typeof value !== "function") ||
    value === null ||
    seen.has(value)
  ) {
    return true;
  }
  seen.add(value);
  return (
    Object.isFrozen(value) &&
    Object.values(value as Record<string, unknown>).every((child) => isDeepFrozen(child, seen))
  );
}

describe("loadSkillCatalog over a valid skill tree", () => {
  it("lists resources, computes sha256 digests, supports exact read/get, and deep-freezes", () => {
    const alphaSkill = Buffer.from(
      skillMd("alpha-guide", { extra: ["user-invocable: true"] }),
      "utf8",
    );
    const alphaNotes = Buffer.from("# Notes\n\nAlpha reference.\n", "utf8");
    const betaSkill = Buffer.from(skillMd("beta-tips"), "utf8");

    withTree(
      {
        "alpha-guide/SKILL.md": alphaSkill,
        "alpha-guide/reference/notes.md": alphaNotes,
        "beta-tips/SKILL.md": betaSkill,
      },
      ({ catalog, lines }) => {
        assert.deepEqual(lines, []);
        assert.deepEqual(catalog.resources, [
          {
            uri: "skill://alpha-guide/SKILL.md",
            name: "alpha-guide",
            description: "Notes for alpha-guide.",
            mimeType: "text/markdown",
            size: alphaSkill.length,
          },
          {
            uri: "skill://alpha-guide/reference/notes.md",
            name: "alpha-guide/reference/notes.md",
            mimeType: "text/markdown",
            size: alphaNotes.length,
          },
          {
            uri: "skill://beta-tips/SKILL.md",
            name: "beta-tips",
            description: "Notes for beta-tips.",
            mimeType: "text/markdown",
            size: betaSkill.length,
          },
        ]);

        assert.deepEqual(catalog.skills[0], {
          uri: "skill://alpha-guide/SKILL.md",
          frontmatter: {
            name: "alpha-guide",
            description: "Notes for alpha-guide.",
            "user-invocable": true,
          },
          resources: [
            {
              uri: "skill://alpha-guide/SKILL.md",
              digest: sha256(alphaSkill),
              size: alphaSkill.length,
            },
            {
              uri: "skill://alpha-guide/reference/notes.md",
              digest: sha256(alphaNotes),
              size: alphaNotes.length,
            },
          ],
        });

        assert.deepEqual(catalog.read("skill://alpha-guide/reference/notes.md"), {
          uri: "skill://alpha-guide/reference/notes.md",
          mimeType: "text/markdown",
          text: alphaNotes.toString("utf8"),
        });
        assert.equal(catalog.get("skill://beta-tips/SKILL.md"), catalog.skills[1]);

        for (const badUri of [
          "skill://alpha-guide/reference/../SKILL.md",
          "skill://alpha-guide/missing.md",
          "skill://alpha-guide",
          "SKILL://alpha-guide/SKILL.md",
          42,
          undefined,
        ]) {
          assert.equal(catalog.read(badUri), undefined, String(badUri));
          assert.equal(catalog.get(badUri), undefined, String(badUri));
        }
        assert.equal(catalog.get("skill://alpha-guide/reference/notes.md"), undefined);

        assert.equal(isDeepFrozen(catalog), true);
        assert.equal(isDeepFrozen(catalog.read("skill://alpha-guide/SKILL.md")), true);
      },
    );
  });
});

describe("loadSkillCatalog served-skill contract and security rules", () => {
  const cases: ReadonlyArray<readonly [string, Record<string, string | Buffer>, string]> = [
    [
      "a .mjs file",
      {
        "gamma-notes/SKILL.md": skillMd("gamma-notes"),
        "gamma-notes/scripts/run.mjs": "export {};\n",
      },
      "file-type",
    ],
    [
      "a file with no extension",
      { "gamma-notes/SKILL.md": skillMd("gamma-notes"), "gamma-notes/LICENSE": "text\n" },
      "file-type",
    ],
    [
      "a path segment outside [A-Za-z0-9._-]",
      { "gamma-notes/SKILL.md": skillMd("gamma-notes"), "gamma-notes/two words.md": "text\n" },
      "path-segment",
    ],
    [
      "a byte-order mark",
      {
        "gamma-notes/SKILL.md": Buffer.concat([
          Buffer.from([0xef, 0xbb, 0xbf]),
          Buffer.from(skillMd("gamma-notes")),
        ]),
      },
      "byte-order-mark",
    ],
    [
      "invalid UTF-8",
      {
        "gamma-notes/SKILL.md": skillMd("gamma-notes"),
        "gamma-notes/more.md": Buffer.from([0x61, 0xc3, 0x28, 0x0a]),
      },
      "utf-8",
    ],
    [
      "a lone carriage return",
      { "gamma-notes/SKILL.md": skillMd("gamma-notes"), "gamma-notes/more.md": "one\rtwo\n" },
      "line-ends",
    ],
    ["no SKILL.md", { "gamma-notes/readme.md": "text\n" }, "skill-md-missing"],
    [
      "SKILL.md without frontmatter",
      { "gamma-notes/SKILL.md": `# Title\n${BODY_MARKER}\n` },
      "frontmatter-start",
    ],
    [
      "a name that differs from its directory",
      { "gamma-notes/SKILL.md": skillMd("other-notes") },
      "name-mismatch",
    ],
  ];

  for (const [label, files, rule] of cases) {
    it(`refuses ${label} (${rule}), logs one line naming the directory and rule, and still serves valid skills`, () => {
      withTree(
        { "alpha-guide/SKILL.md": skillMd("alpha-guide"), ...files },
        ({ root, catalog, lines }) => {
          assert.deepEqual(servedSkills(catalog), ["alpha-guide"]);
          assert.deepEqual(
            catalog.resources.map((resource) => resource.uri),
            ["skill://alpha-guide/SKILL.md"],
          );
          assert.equal(lines.length, 1);
          assert.ok(lines[0]?.includes(join(root, "gamma-notes")), lines[0]);
          assert.ok(lines[0]?.includes(rule), lines[0]);
          assert.ok(!lines[0]?.includes(BODY_MARKER), "log line must never leak file body");
        },
      );
    });
  }

  it("refuses symlinks inside a skill directory (file-type)", () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-skills-symlink-"));
    try {
      const outside = join(root, "outside.md");
      writeFileSync(outside, "secret\n");
      const skillDir = join(root, "skills", "gamma-notes");
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, "SKILL.md"), skillMd("gamma-notes"));
      symlinkSync(outside, join(skillDir, "linked.md"));

      const lines: string[] = [];
      const catalog = loadSkillCatalog(join(root, "skills"), { log: (line) => lines.push(line) });
      assert.deepEqual(catalog.skills, []);
      assert.equal(lines.length, 1);
      assert.ok(lines[0]?.includes("file-type"), lines[0]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips directories named in exclude without logging", () => {
    withTree(
      {
        "setup/SKILL.md": skillMd("setup"),
        "setup/scripts/install.mjs": "export {};\n",
        "alpha-guide/SKILL.md": skillMd("alpha-guide"),
      },
      ({ catalog, lines }) => {
        assert.deepEqual(servedSkills(catalog), ["alpha-guide"]);
        assert.deepEqual(lines, []);
      },
      { exclude: ["setup"] },
    );
  });

  it("uses custom logPrefix when supplied", () => {
    const lines: string[] = [];
    loadSkillCatalog(join(tmpdir(), "mcp-skills-missing-custom-prefix"), {
      logPrefix: "custom-server",
      log: (line) => lines.push(line),
    });
    assert.equal(lines.length, 1);
    assert.ok(lines[0]?.startsWith("custom-server: "), lines[0]);
  });

  it("serves a skill of 512 files and refuses one of 513", () => {
    const makeFiles = (count: number): Record<string, string> =>
      Object.fromEntries(
        Array.from({ length: count - 1 }, (_, i) => [`gamma-notes/f${i}.md`, "x\n"]),
      );
    withTree(
      { "gamma-notes/SKILL.md": skillMd("gamma-notes"), ...makeFiles(512) },
      ({ catalog }) => {
        assert.equal(catalog.skills[0]?.resources.length, 512);
      },
    );
    withTree(
      {
        "alpha-guide/SKILL.md": skillMd("alpha-guide"),
        "gamma-notes/SKILL.md": skillMd("gamma-notes"),
        ...makeFiles(513),
      },
      ({ catalog, lines }) => {
        assert.deepEqual(servedSkills(catalog), ["alpha-guide"]);
        assert.match(lines[0] ?? "", /file-count/);
      },
    );
  });

  it("serves a skill of exactly 16 MiB and refuses one a byte over", () => {
    const head = Buffer.from(skillMd("gamma-notes"));
    const filler = (total: number): Buffer => Buffer.alloc(total - head.length, "a");
    withTree(
      { "gamma-notes/SKILL.md": head, "gamma-notes/big.md": filler(16 * MIB) },
      ({ catalog }) => {
        const totalSize = catalog.skills[0]?.resources.reduce(
          (sum, resource) => sum + resource.size,
          0,
        );
        assert.equal(totalSize, 16 * MIB);
      },
    );
    withTree(
      {
        "alpha-guide/SKILL.md": skillMd("alpha-guide"),
        "gamma-notes/SKILL.md": head,
        "gamma-notes/big.md": filler(16 * MIB + 1),
      },
      ({ catalog, lines }) => {
        assert.deepEqual(servedSkills(catalog), ["alpha-guide"]);
        assert.match(lines[0] ?? "", /total-size/);
      },
    );
  });

  it("preserves CRLF bytes verbatim for digest, size, and read text", () => {
    const bytes = Buffer.from(skillMd("gamma-notes", { eol: "\r\n" }));
    assert.ok(bytes.includes("\r\n"));
    withTree({ "gamma-notes/SKILL.md": bytes }, ({ catalog, lines }) => {
      assert.deepEqual(lines, []);
      const entry = catalog.skills[0]?.resources[0];
      assert.ok(entry !== undefined);
      assert.equal(entry.size, bytes.length);
      assert.equal(entry.digest, sha256(bytes));
      const content = catalog.read(entry.uri);
      assert.ok(content !== undefined);
      assert.deepEqual(Buffer.from(content.text, "utf8"), bytes);
    });
  });

  it("returns an empty catalog and logs one line when the skills directory is missing", () => {
    const lines: string[] = [];
    const missing = join(tmpdir(), "mcp-skills-missing-root-does-not-exist");
    const catalog = loadSkillCatalog(missing, { log: (line) => lines.push(line) });
    assert.deepEqual(catalog.resources, []);
    assert.deepEqual(catalog.skills, []);
    assert.equal(catalog.read("skill://alpha-guide/SKILL.md"), undefined);
    assert.equal(lines.length, 1);
    assert.ok(lines[0]?.includes(missing), lines[0]);
  });

  it("exposes a frozen EMPTY_SKILL_CATALOG", () => {
    assert.equal(isDeepFrozen(EMPTY_SKILL_CATALOG), true);
    assert.deepEqual(EMPTY_SKILL_CATALOG.resources, []);
    assert.deepEqual(EMPTY_SKILL_CATALOG.skills, []);
    assert.equal(EMPTY_SKILL_CATALOG.read("skill://a/SKILL.md"), undefined);
    assert.equal(EMPTY_SKILL_CATALOG.get("skill://a/SKILL.md"), undefined);
  });
});
