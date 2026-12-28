// Entry kind -> number of space-separated fields preceding the path (porcelain v2).
const FIELDS_BEFORE_PATH: ReadonlyMap<string, number> = new Map([
  ["1", 8],
  ["2", 9],
  ["u", 10],
  ["?", 1],
]);
const RENAME_KIND = "2";
const ORIG_PATH_SEPARATOR = "\t";
const C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  '"': '"',
  "\\": "\\",
};
const C_QUOTED_TOKEN = /\\([0-7]{3})|\\(.)|([^\\]+)/gsu;
const OCTAL_RADIX = 8;

// Git C-quotes paths holding control characters, quotes, backslashes or
// non-ASCII bytes; octal escapes are UTF-8 bytes, not code points.
function unquoteGitPath(path: string): string {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path;
  const chunks: Buffer[] = [];
  for (const [, octal, escaped, plain] of path.slice(1, -1).matchAll(C_QUOTED_TOKEN)) {
    if (octal === undefined) {
      chunks.push(Buffer.from(plain ?? C_ESCAPES[escaped ?? ""] ?? escaped ?? "", "utf8"));
    } else {
      chunks.push(Buffer.from([Number.parseInt(octal, OCTAL_RADIX)]));
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Repo-relative path of a `git status --porcelain=v2` entry line; renames yield the new path. */
export function parsePorcelainPath(line: string): string | undefined {
  const kind = line.slice(0, line.indexOf(" "));
  const fieldCount = FIELDS_BEFORE_PATH.get(kind);
  if (fieldCount === undefined) return undefined;
  let start = 0;
  for (let field = 0; field < fieldCount; field += 1) {
    const space = line.indexOf(" ", start);
    if (space === -1) return undefined;
    start = space + 1;
  }
  let path = line.slice(start);
  if (kind === RENAME_KIND) path = path.split(ORIG_PATH_SEPARATOR, 1)[0] ?? "";
  return path === "" ? undefined : unquoteGitPath(path);
}
