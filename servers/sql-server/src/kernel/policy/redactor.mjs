const MARK = "[redacted]";
const ESCAPE_LEVELS = 3;
const MIN_BASE64_RUN = 8;
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export const MIN_SUBSTRING_LENGTH = 4;

const PAIR_VALUE = String.raw`(?:\{[^}]*(?:\}\}[^}]*)*(?:\}|$)|"[^"]*(?:""[^"]*)*(?:"|$)|'[^']*(?:''[^']*)*(?:'|$)|[^;\r\n]*)`;
const PASSWORD_WORD =
  "[Pp](?:[Aa][Ss][Ss](?:[Ww](?:[Oo][Rr][Dd]|[Dd])|[Pp][Hh][Rr][Aa][Ss][Ee])|[Ww][Dd])";
const PASSWORD_KEY = String.raw`(?:(?:(?<![\p{L}\p{N}])|(?<=[\p{Ll}\p{N}])(?=P)|(?<=\p{L})(?=P\p{Ll}))${PASSWORD_WORD}|(?<=\p{Lu})(?:PASSWORD|PASSWD|PASSPHRASE|PWD))(?![\p{L}\p{N}])`;
const PASSWORD_KEY_RE = new RegExp(PASSWORD_KEY, "u");

export const isPasswordColumn = (name) => typeof name === "string" && PASSWORD_KEY_RE.test(name);

export function redactBeforeImageRows(columns, rows, redact) {
  const secretColumns = columns.map(isPasswordColumn);
  return rows.map((row) =>
    row.map((cell, index) => {
      if (cell === null || cell === undefined) return cell;
      if (secretColumns[index]) return MARK;
      return typeof cell === "string" ? redact(cell) : cell;
    }),
  );
}

const QUOTED_VALUE = String.raw`\\"(?:[^"\\\r\n]|\\[^"\r\n])*\\"|"(?:[^"\\\r\n]|\\.)*"(?![^\s;,.!?)\]}"'\\])|'[^'\r\n]*'(?![^\s;,.!?)\]}"'\\])`;
const PASSWORD_PAIR = new RegExp(String.raw`(${PASSWORD_KEY})(\s*=\s*)${PAIR_VALUE}`, "gu");
const PASSWORD_LINE = new RegExp(
  String.raw`^([ \t]*[^\s:=]*?${PASSWORD_KEY})([ \t]*:[ \t]*)${PAIR_VALUE}`,
  "gmu",
);
const PASSWORD_COLON = new RegExp(
  String.raw`(${PASSWORD_KEY})([ \t]*:[ \t]*)(${QUOTED_VALUE}|[^\s;"\\]+)`,
  "gu",
);
const JSON_PASSWORD = new RegExp(
  String.raw`("[^"\\]*?${PASSWORD_KEY}"\s*:\s*)"[^"\\]*(?:\\.[^"\\]*)*(?:"|$)`,
  "gu",
);
const QUOTED_KEY = new RegExp(
  String.raw`(${PASSWORD_KEY}(\\?["']))(\s*:\s*)(${QUOTED_VALUE}|[^\s,;{}\[\]"'\\]+)`,
  "gu",
);
const DASH_FLAG = new RegExp(
  String.raw`((?<![\p{L}\p{N}_-])--?[\p{L}\p{N}_-]*?${PASSWORD_KEY})([ \t]+)(?!-)(${QUOTED_VALUE}|[^\s;"\\]+)`,
  "gu",
);
const URL_USERINFO = /(:\/\/[^\s:/]*:)[^\s/]*(?=@)/gu;
// sqlcmd, bcp and osql take -P attached or after blanks: https://learn.microsoft.com/en-us/sql/tools/sqlcmd/sqlcmd-utility
// MySQL and MariaDB clients take -p attached only: https://dev.mysql.com/doc/refman/8.4/en/connection-options.html#option_general_password
const SQL_CLIENT_LINE = /(?<![\w-])(?:sqlcmd|bcp|osql)(?![\w-])[^\r\n]*/giu;
const SQL_CLIENT_FLAG = new RegExp(
  String.raw`(?<!\S)(-P)([ \t]*)(?!-)(${QUOTED_VALUE}|[^\s;"\\]+)`,
  "gu",
);
const MYSQL_CLIENT_LINE =
  /(?<![\w-])(?:mysql(?:dump|admin|sh|import|check)?|mariadb(?:-dump|-admin)?)(?![\w-])[^\r\n]*/giu;
const MYSQL_CLIENT_FLAG = new RegExp(
  String.raw`(?<!\S)(-p)()(?!-)(${QUOTED_VALUE}|[^\s;"\\]+)`,
  "gu",
);

const markValue = (value, bareQuote = "") => {
  const open = value.startsWith('\\"') ? '\\"' : /^["']/.test(value) ? value[0] : "";
  return open !== "" && value.length >= 2 * open.length && value.endsWith(open)
    ? `${open}${MARK}${open}`
    : `${bareQuote}${MARK}${bareQuote}`;
};

const escapeForJson = (value) => JSON.stringify(value).slice(1, -1);

const escapeNonAscii = (value, upper) =>
  value.replace(/[\u0080-\uffff]/g, (unit) => {
    const hex = unit.charCodeAt(0).toString(16).padStart(4, "0");
    return `\\u${upper ? hex.toUpperCase() : hex}`;
  });

function toBase64(bytes) {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const [a, b = 0, c = 0] = [bytes[index], bytes[index + 1], bytes[index + 2]];
    const chunk = (a << 16) | (b << 8) | c;
    out += BASE64[(chunk >> 18) & 63] + BASE64[(chunk >> 12) & 63];
    out += index + 1 < bytes.length ? BASE64[(chunk >> 6) & 63] : "=";
    out += index + 2 < bytes.length ? BASE64[chunk & 63] : "=";
  }
  return out;
}

const toBase64Url = (text) => text.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function base64Forms(value) {
  const bytes = new TextEncoder().encode(value);
  const forms = [toBase64(bytes)];
  for (let skip = 0; skip < 3; skip += 1) {
    const whole = Math.floor((bytes.length - skip) / 3) * 3;
    if (whole > 0) forms.push(toBase64(bytes.subarray(skip, skip + whole)));
  }
  return forms
    .filter((form) => form.replace(/=+$/, "").length >= MIN_BASE64_RUN)
    .flatMap((form) => [form, toBase64Url(form)]);
}

function urlForms(value) {
  try {
    const encoded = encodeURIComponent(value);
    return [encoded, encoded.replaceAll("%20", "+")];
  } catch {
    return [];
  }
}

const xmlForms = (value) => {
  const base = value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return [base.replaceAll("'", "&apos;"), base.replaceAll("'", "&#39;")];
};

function variantsOf(value) {
  const jsonLevels = [value];
  let current = value;
  for (let level = 0; level < ESCAPE_LEVELS; level += 1) {
    const next = escapeForJson(current);
    if (next === current) break;
    jsonLevels.push(next);
    current = next;
  }
  const doubledQuotes = value.replaceAll('"', '""');
  return [
    ...jsonLevels,
    ...jsonLevels.flatMap((form) => [escapeNonAscii(form, false), escapeNonAscii(form, true)]),
    ...urlForms(value),
    ...base64Forms(value),
    value.replaceAll("'", "''"),
    value.replaceAll("}", "}}"),
    doubledQuotes,
    `"${doubledQuotes}"`,
    ...xmlForms(value),
  ].filter((variant) => variant !== "");
}

function quotedForms(value) {
  const forms = [];
  let quote = '"';
  let content = escapeForJson(value);
  for (let level = 0; level < ESCAPE_LEVELS; level += 1) {
    forms.push([`${quote}${content}${quote}`, `${quote}${MARK}${quote}`]);
    quote = escapeForJson(quote);
    content = escapeForJson(content);
  }
  return forms;
}

function replaceVariants(text, variants) {
  let out = "";
  let last = 0;
  let index = 0;
  while (index < text.length) {
    const hit = variants.find(([variant]) => text.startsWith(variant, index));
    if (hit === undefined) {
      index += 1;
    } else {
      out += text.slice(last, index) + hit[1];
      index += hit[0].length;
      last = index;
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

export function createRedactor() {
  const registered = new Map();
  const whole = new Set();
  let variants = [];
  const redactValues = (text) => {
    if (whole.has(text)) return MARK;
    return variants.length === 0 ? text : replaceVariants(text, variants);
  };
  return {
    register(value) {
      if (typeof value !== "string" || value === "") return;
      if (value.length < MIN_SUBSTRING_LENGTH) {
        whole.add(value);
        for (const [form, replacement] of quotedForms(value)) registered.set(form, replacement);
      } else {
        for (const variant of variantsOf(value)) registered.set(variant, MARK);
      }
      variants = [...registered].sort(([a], [b]) => b.length - a.length);
    },
    redactValues,
    redact(text) {
      return redactValues(text)
        .replace(JSON_PASSWORD, (_match, key) => `${key}"${MARK}"`)
        .replace(URL_USERINFO, (_match, prefix) => `${prefix}${MARK}`)
        .replace(PASSWORD_PAIR, (_match, key, separator) => `${key}${separator}${MARK}`)
        .replace(PASSWORD_LINE, (_match, key, separator) => `${key}${separator}${MARK}`)
        .replace(
          PASSWORD_COLON,
          (_match, key, separator, value) => `${key}${separator}${markValue(value)}`,
        )
        .replace(
          QUOTED_KEY,
          (_match, key, quote, separator, value) => `${key}${separator}${markValue(value, quote)}`,
        )
        .replace(
          DASH_FLAG,
          (_match, key, separator, value) => `${key}${separator}${markValue(value)}`,
        )
        .replace(SQL_CLIENT_LINE, (line) =>
          line.replace(
            SQL_CLIENT_FLAG,
            (_match, flag, separator, value) => `${flag}${separator}${markValue(value)}`,
          ),
        )
        .replace(MYSQL_CLIENT_LINE, (line) =>
          line.replace(
            MYSQL_CLIENT_FLAG,
            (_match, flag, separator, value) => `${flag}${separator}${markValue(value)}`,
          ),
        );
    },
  };
}
