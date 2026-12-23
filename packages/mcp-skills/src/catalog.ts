import { createHash } from "node:crypto";
import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { type FrontmatterFields, parseFrontmatter } from "./frontmatter.ts";

/**
 * SEP-2640 MCP Skills Extension identifier (Beta).
 */
export const SKILLS_EXTENSION_ID = "io.modelcontextprotocol/skills";

export interface SkillResourceDescriptor {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType: string;
  readonly size: number;
}

export interface SkillResourceContent {
  readonly uri: string;
  readonly mimeType: string;
  readonly text: string;
}

export interface SkillFileDigest {
  readonly uri: string;
  readonly digest: string;
  readonly size: number;
}

export interface SkillEntry {
  readonly uri: string;
  readonly frontmatter: FrontmatterFields;
  readonly resources: readonly SkillFileDigest[];
}

export interface SkillCatalog {
  readonly resources: readonly SkillResourceDescriptor[];
  readonly skills: readonly SkillEntry[];
  read(uri: unknown): SkillResourceContent | undefined;
  get(uri: unknown): SkillEntry | undefined;
}

export interface LoadSkillCatalogOptions {
  /** Destination for skipped-skill or unreadable-directory log lines; never stdout. */
  readonly log?: (line: string) => void;
  /** Prefix prepended to diagnostic log lines (defaults to "mcp-skills"). */
  readonly logPrefix?: string;
  /** Direct subdirectory names under root to skip silently without logging. */
  readonly exclude?: readonly string[];
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;
const SKILL_FILE = "SKILL.md";
const MIME_TYPE = "text/markdown";
const LONE_CR = /\r(?!\n)/;
// SEP-2640 ext-skills beta limits: at most 512 files and 16 MiB total bytes per skill.
const MAX_FILES = 512;
const MAX_BYTES = 16 * 1024 * 1024;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class Refusal extends Error {
  readonly rule: string;

  constructor(rule: string) {
    super(rule);
    this.name = "Refusal";
    this.rule = rule;
  }
}

interface DiscoveredFile {
  readonly segments: readonly string[];
  readonly path: string;
}

interface LoadedSkill {
  readonly resources: readonly SkillResourceDescriptor[];
  readonly contents: readonly SkillResourceContent[];
  readonly skill: SkillEntry;
}

const byName = (a: { readonly name: string }, b: { readonly name: string }): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function deepFreeze<T>(value: T): T {
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
}

function isSafeSegment(name: string): boolean {
  return name !== "." && name !== ".." && SEGMENT.test(name);
}

function listFiles(
  dir: string,
  prefix: readonly string[],
  files: DiscoveredFile[],
): DiscoveredFile[] {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort(byName)) {
    if (!isSafeSegment(entry.name)) throw new Refusal("path-segment");
    const segments = [...prefix, entry.name];
    if (entry.isDirectory()) {
      listFiles(join(dir, entry.name), segments, files);
    } else if (!entry.isFile() || !entry.name.endsWith(".md")) {
      throw new Refusal("file-type");
    } else {
      files.push({ segments, path: join(dir, entry.name) });
      if (files.length > MAX_FILES) throw new Refusal("file-count");
    }
  }
  return files;
}

function decodeUtf8(bytes: Buffer): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Refusal("byte-order-mark");
  }
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) throw new Refusal("utf-8");
    throw error;
  }
  if (LONE_CR.test(text)) throw new Refusal("line-ends");
  return text;
}

function loadSkill(dir: string, name: string): LoadedSkill {
  if (!isSafeSegment(name)) throw new Refusal("path-segment");
  const files = listFiles(dir, [], []);
  const statTotal = files.reduce((sum, file) => sum + statSync(file.path).size, 0);
  if (statTotal > MAX_BYTES) throw new Refusal("total-size");
  const hasSkillMd = files.some(
    ({ segments }) => segments.length === 1 && segments[0] === SKILL_FILE,
  );
  if (!hasSkillMd) throw new Refusal("skill-md-missing");

  const read = files.map(({ segments, path }) => {
    const bytes = readFileSync(path);
    return { path: segments.join("/"), bytes, text: decodeUtf8(bytes) };
  });
  const readTotal = read.reduce((sum, file) => sum + file.bytes.length, 0);
  if (readTotal > MAX_BYTES) throw new Refusal("total-size");

  const skillFile = read.find((file) => file.path === SKILL_FILE);
  if (skillFile === undefined) throw new Refusal("skill-md-missing");

  const parsed = parseFrontmatter(skillFile.text);
  if ("refused" in parsed) throw new Refusal(parsed.refused.rule);
  if (parsed.fields.name !== name) throw new Refusal("name-mismatch");
  const { fields } = parsed;

  const uriOf = (relPath: string): string => `skill://${name}/${relPath}`;
  return {
    resources: read.map(({ path, bytes }) =>
      path === SKILL_FILE
        ? {
            uri: uriOf(path),
            name: fields.name,
            description: fields.description,
            mimeType: MIME_TYPE,
            size: bytes.length,
          }
        : {
            uri: uriOf(path),
            name: `${name}/${path}`,
            mimeType: MIME_TYPE,
            size: bytes.length,
          },
    ),
    contents: read.map(({ path, text }) => ({
      uri: uriOf(path),
      mimeType: MIME_TYPE,
      text,
    })),
    skill: {
      uri: uriOf(SKILL_FILE),
      frontmatter: fields,
      resources: read.map(({ path, bytes }) => ({
        uri: uriOf(path),
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        size: bytes.length,
      })),
    },
  };
}

function catalogOf(loaded: readonly LoadedSkill[]): SkillCatalog {
  const contents = new Map<string, SkillResourceContent>(
    loaded.flatMap((skill) =>
      skill.contents.map((content) => [content.uri, deepFreeze(content)] as const),
    ),
  );
  const skills = loaded.map((skill) => skill.skill);
  const byUri = new Map<string, SkillEntry>(skills.map((skill) => [skill.uri, skill] as const));
  return deepFreeze({
    resources: loaded.flatMap((skill) => skill.resources),
    skills,
    read: (uri: unknown): SkillResourceContent | undefined =>
      typeof uri === "string" ? contents.get(uri) : undefined,
    get: (uri: unknown): SkillEntry | undefined =>
      typeof uri === "string" ? byUri.get(uri) : undefined,
  });
}

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const withCode = error as { code?: unknown; name?: unknown };
    if (typeof withCode.code === "string" && withCode.code !== "") return withCode.code;
    if (typeof withCode.name === "string" && withCode.name !== "") return withCode.name;
  }
  return "Error";
}

/**
 * An immutable empty skill catalog for servers without bundled skills.
 */
export const EMPTY_SKILL_CATALOG: SkillCatalog = catalogOf([]);

/**
 * Reads instruction-only skills under a skills directory once; nothing is read from disk after
 * this returns. Direct subdirectories that meet the SEP-2640 served-skill contract are included;
 * directories that violate a rule are skipped with a single diagnostic log line.
 */
export function loadSkillCatalog(
  root: string,
  options: LoadSkillCatalogOptions = {},
): SkillCatalog {
  const { log = () => {}, logPrefix = "mcp-skills", exclude = [] } = options;
  const excludedNames = new Set(exclude);

  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true }).sort(byName);
  } catch (error) {
    log(
      `${logPrefix}: no skill is served: the skills directory ${root} cannot be read: ${errorCodeOf(error)}`,
    );
    return catalogOf([]);
  }

  const loaded: LoadedSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || excludedNames.has(entry.name)) continue;
    const dir = join(root, entry.name);
    try {
      loaded.push(loadSkill(dir, entry.name));
    } catch (error) {
      const rule = error instanceof Refusal ? error.rule : `unreadable: ${errorCodeOf(error)}`;
      const renderedDir = isSafeSegment(entry.name) ? dir : JSON.stringify(dir);
      log(`${logPrefix}: the skill directory ${renderedDir} is not served: ${rule}`);
    }
  }
  return catalogOf(loaded);
}
