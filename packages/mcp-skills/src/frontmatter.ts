/**
 * The frontmatter subset a served skill may use. Each value parses to the JSON value a YAML 1.2
 * parser returns for it, because a host compares its own parse with the served frontmatter field
 * by field; anything a YAML parser could read differently is refused.
 */

export type FrontmatterValue = string | boolean;

export type FrontmatterFields = {
  readonly name: string;
  readonly description: string;
} & Readonly<Record<string, FrontmatterValue>>;

export type FrontmatterResult =
  | { readonly ok: true; readonly fields: FrontmatterFields }
  | { readonly refused: { readonly rule: string } };

const FENCE = "---";
const LINE = /^([a-z][a-z0-9-]*): (.*)$/;
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME_LENGTH = 64;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ASCII control characters must be refused in frontmatter values.
const CONTROL = /[\u0000-\u001f\u007f]/;
const PLAIN_LEAD = new Set([..."-?:,[]{}#&*!|>'\"%@` "]);
const YAML_NULL_BOOL = /^(?:null|Null|NULL|~|true|True|TRUE|false|False|FALSE)$/;
const YAML_INT = /^[-+]?(?:[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$/;
const YAML_FLOAT = /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/;
const YAML_SPECIAL_FLOAT = /^(?:[-+]?\.inf|\.nan)$/i;

const refuse = (rule: string): FrontmatterResult => ({ refused: { rule } });

function parseDoubleQuoted(raw: string): string | undefined {
  let value = "";
  for (let i = 1; i < raw.length; i += 1) {
    const char = raw[i];
    if (char === '"') return i === raw.length - 1 ? value : undefined;
    if (char === "\\") {
      const escaped = raw[i + 1];
      if (escaped !== '"' && escaped !== "\\") return undefined;
      value += escaped;
      i += 1;
    } else if (char !== undefined) {
      value += char;
    }
  }
  return undefined;
}

function parseValue(raw: string): FrontmatterValue | undefined {
  if (raw === "" || CONTROL.test(raw)) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (raw.startsWith('"')) return parseDoubleQuoted(raw);
  const first = raw[0];
  if (
    first === undefined ||
    PLAIN_LEAD.has(first) ||
    raw.endsWith(" ") ||
    raw.endsWith(":") ||
    raw.includes(": ") ||
    raw.includes(" #")
  ) {
    return undefined;
  }
  if (
    YAML_NULL_BOOL.test(raw) ||
    YAML_INT.test(raw) ||
    YAML_FLOAT.test(raw) ||
    YAML_SPECIAL_FLOAT.test(raw)
  ) {
    return undefined;
  }
  return raw;
}

/**
 * Parses a SKILL.md frontmatter block using the strict YAML 1.2 deterministic subset.
 */
export function parseFrontmatter(text: string): FrontmatterResult {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines[0] !== FENCE) return refuse("frontmatter-start");
  const end = lines.indexOf(FENCE, 1);
  if (end === -1) return refuse("frontmatter-end");

  const fieldMap = new Map<string, FrontmatterValue>();
  for (const line of lines.slice(1, end)) {
    const match = LINE.exec(line);
    if (match === null) return refuse("frontmatter-line");
    const key = match[1];
    const raw = match[2];
    if (key === undefined || raw === undefined) return refuse("frontmatter-line");
    if (fieldMap.has(key)) return refuse("frontmatter-key-repeated");
    const value = parseValue(raw);
    if (value === undefined) return refuse("frontmatter-value");
    fieldMap.set(key, value);
  }

  const name = fieldMap.get("name");
  const description = fieldMap.get("description");
  if (typeof name !== "string" || name.length > MAX_NAME_LENGTH || !NAME.test(name)) {
    return refuse("frontmatter-name");
  }
  if (typeof description !== "string") return refuse("frontmatter-description");
  const fields: Record<string, FrontmatterValue> = Object.fromEntries(fieldMap);
  return { ok: true, fields: { ...fields, name, description } };
}
