import { type FrontmatterResult, parseFrontmatter } from "./frontmatter.ts";

const STANDARD_KEYS = ["name", "description"] as const;
const KEY_ORDER_RULE = "frontmatter-key-order";

export function checkFrontmatterKeyOrder(
  text: string,
  expected: readonly string[] = STANDARD_KEYS,
): FrontmatterResult {
  const parsed = parseFrontmatter(text);
  if ("refused" in parsed) return parsed;
  const keys = Object.keys(parsed.fields);
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    return { refused: { rule: KEY_ORDER_RULE } };
  }
  return parsed;
}

const INLINE_CODE = /`([^`\n]+)`/g;
const TOOL_NAME = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
const WORD_SEPARATOR = "_";
const CALL_VERB = /(?:^|\s)(?:calls?|runs?|uses?|invokes?)\s*$/i;
const CALL_NOUN = /^\s*(?:tools?|tool's|calls?)[.,;:]?(?:\s|$)/i;

export function findUnknownTools(
  text: string,
  toolNames: Iterable<string>,
  fieldNames: Iterable<string> = [],
): string[] {
  const fields = new Set(fieldNames);
  const known = new Set(toolNames);
  const unknown: string[] = [];
  for (const { 0: whole, 1: token, index } of text.matchAll(INLINE_CODE)) {
    if (token === undefined || known.has(token) || !TOOL_NAME.test(token)) continue;
    const namedTool = token.includes(WORD_SEPARATOR) && !fields.has(token);
    if (
      namedTool ||
      CALL_VERB.test(text.slice(0, index)) ||
      CALL_NOUN.test(text.slice(index + whole.length))
    ) {
      unknown.push(token);
    }
  }
  return unknown;
}

const MILLISECONDS_PER_SECOND = 1_000;
const NUMBER_TOKEN = /\d[\d,]*/g;
const THOUSANDS_SEPARATOR = ",";

export interface DefaultNumberOptions {
  readonly includeSeconds?: boolean;
}

export function findDefaultNumbers(
  text: string,
  defaults: Iterable<number>,
  { includeSeconds = true }: DefaultNumberOptions = {},
): string[] {
  const spellings = new Set<string>();
  for (const value of defaults) {
    spellings.add(String(value));
    if (includeSeconds && value % MILLISECONDS_PER_SECOND === 0) {
      spellings.add(String(value / MILLISECONDS_PER_SECOND));
    }
  }
  return Array.from(text.matchAll(NUMBER_TOKEN), ([match]) =>
    match.replaceAll(THOUSANDS_SEPARATOR, ""),
  ).filter((number) => spellings.has(number));
}

export function findCatalogCodes(text: string, codes: Iterable<string>): string[] {
  return [...new Set(codes)].filter((code) => text.includes(code));
}

export interface SkillByteBudget {
  readonly bytes: number;
  readonly maxBytes: number;
  readonly ok: boolean;
}

export function checkSkillByteBudget(text: string, maxBytes: number): SkillByteBudget {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("Skill byte budget must be a non-negative safe integer");
  }
  const bytes = Buffer.byteLength(text);
  return { bytes, maxBytes, ok: bytes <= maxBytes };
}
