class TokenizeError extends Error {
  constructor(message) {
    super(message);
    this.name = "TokenizeError";
  }
}

const NUMBER = /^(0x[0-9a-f]*|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]*)?)/iu;
const JOINED_TO_NUMBER = /[\p{L}_@#]/u;
const BARE_CR = /\r(?!\n)/u;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/u;

const isCommentEndAmbiguousCode = (code) =>
  code === 0x0b || code === 0x0c || code === 0x85 || code === 0x2028 || code === 0x2029;

const isControlCode = (code) =>
  code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f;

function hasCharCode(text, predicate) {
  for (let idx = 0; idx < text.length; idx += 1) {
    if (predicate(text.charCodeAt(idx))) return true;
  }
  return false;
}

function checkComment(text, strict) {
  if (!strict) return;
  if (hasCharCode(text, isCommentEndAmbiguousCode))
    throw new TokenizeError("a character that may end a comment differently on the server");
  if (hasCharCode(text, isControlCode)) throw new TokenizeError("a control character in a comment");
  if (BARE_CR.test(text))
    throw new TokenizeError("a carriage return not followed by a line feed, in a comment");
}

function assertStrictChar(sql, i) {
  const c = sql[i];
  const code = c.charCodeAt(0);
  if (isCommentEndAmbiguousCode(code))
    throw new TokenizeError("a character that may end a comment differently on the server");
  if (code > 0x7f) throw new TokenizeError("non-ASCII character outside a literal");
  if (isControlCode(code)) throw new TokenizeError("a control character outside a literal");
  if (c === "\r" && sql[i + 1] !== "\n")
    throw new TokenizeError("a carriage return not followed by a line feed");
  if (c === "{" || c === "}") throw new TokenizeError("a brace (an ODBC escape) outside a literal");
  if (c === "\\" || (c === "$" && !/^(?:[0-9A-Za-z_]|\.[0-9])/u.test(sql.slice(i + 1, i + 3)))) {
    throw new TokenizeError("a bare $ or \\ outside a literal");
  }
}

function scanStrictToken(sql, i, push) {
  assertStrictChar(sql, i);
  const c = sql[i];
  if (c === ":") {
    if (sql[i + 1] !== ":") throw new TokenizeError("a colon outside :: (a statement label)");
    push("punct", "::", i, i + 2);
    return i + 2;
  }
  if (c === "$" && /[A-Za-z_]/u.test(sql[i + 1])) {
    const match = /^\$[A-Za-z0-9_]+/u.exec(sql.slice(i));
    push("word", match[0].toUpperCase(), i, i + match[0].length);
    return i + match[0].length;
  }
  return undefined;
}

function scanLineComment(sql, i, strict) {
  const end = sql.slice(i).search(/[\r\n]/u);
  checkComment(end === -1 ? sql.slice(i) : sql.slice(i, i + end + 2), strict);
  return end === -1 ? sql.length : i + end + 1;
}

function scanBlockComment(sql, i, strict) {
  const start = i;
  const n = sql.length;
  let cursor = i + 2;
  let depth = 1;
  while (cursor < n && depth > 0) {
    if (sql[cursor] === "/" && sql[cursor + 1] === "*") {
      depth += 1;
      cursor += 2;
    } else if (sql[cursor] === "*" && sql[cursor + 1] === "/") {
      depth -= 1;
      cursor += 2;
    } else {
      cursor += 1;
    }
  }
  if (depth > 0) throw new TokenizeError("unterminated /* comment");
  checkComment(sql.slice(start, cursor), strict);
  return cursor;
}

function readDelimitedValue(sql, start, close, label) {
  const n = sql.length;
  let j = start;
  let value = "";
  for (;;) {
    if (j >= n) throw new TokenizeError(`unterminated ${label}`);
    if (sql[j] === close) {
      if (sql[j + 1] !== close) return { value, end: j + 1 };
      value += close;
      j += 2;
    } else {
      value += sql[j];
      j += 1;
    }
  }
}

function scanDelimited(sql, i, strict, push) {
  const c = sql[i];
  const isString = c === "'";
  const close = c === "[" ? "]" : c;
  const { value, end } = readDelimitedValue(
    sql,
    i + 1,
    close,
    isString ? "string literal" : "identifier",
  );
  if (strict && !isString && !PRINTABLE_ASCII.test(value)) {
    throw new TokenizeError("a delimited name holding a character outside printable ASCII");
  }
  push(isString ? "string" : "ident", value, i, end);
  return end;
}

function scanWord(sql, i, strict, push) {
  const match = (strict ? /^[A-Za-z0-9_@#$]+/u : /^[\p{L}\p{N}_@#$]+/u).exec(sql.slice(i));
  push("word", match[0].toUpperCase(), i, i + match[0].length);
  return i + match[0].length;
}

function scanNumber(sql, i, push) {
  const match = NUMBER.exec(sql.slice(i));
  const next = i + match[0].length;
  push("number", match[0], i, next);
  if (JOINED_TO_NUMBER.test(sql[next] ?? "")) throw new TokenizeError("number joined to a word");
  return next;
}

function scanNext(sql, i, strict, push) {
  const c = sql[i];
  if (/\s/u.test(c)) return i + 1;
  if (c === "-" && sql[i + 1] === "-") return scanLineComment(sql, i, strict);
  if (c === "/" && sql[i + 1] === "*") return scanBlockComment(sql, i, strict);
  if (c === "'" || c === "[" || c === '"') return scanDelimited(sql, i, strict, push);
  if (/[\p{L}_@#]/u.test(c)) return scanWord(sql, i, strict, push);
  if (/[0-9.]/u.test(c) && /[0-9]/u.test(c === "." ? (sql[i + 1] ?? "") : c)) {
    return scanNumber(sql, i, push);
  }
  push("punct", c, i, i + 1);
  return i + 1;
}

/**
 * @param {string} sql
 * @param {{ strict?: boolean }} [options] strict refuses what this lexer and T-SQL may read
 *   differently: a non-ASCII character outside a string literal, a delimited identifier or a
 *   comment; a line-end lookalike (vertical tab, form feed, U+0085, U+2028, U+2029), a control
 *   character or a bare CR outside a string literal; a delimited name outside printable ASCII;
 *   a brace (an ODBC escape), a lone colon (a label), and a bare $ or \.
 */
export function tokenize(sql, { strict = false, offsets = false } = {}) {
  const tokens = [];
  const push = (kind, value, start, end) =>
    tokens.push(offsets ? { kind, value, start, end } : { kind, value });
  let i = 0;
  const n = sql.length;
  while (i < n) {
    if (strict) {
      const strictNext = scanStrictToken(sql, i, push);
      if (strictNext !== undefined) {
        i = strictNext;
        continue;
      }
    }
    i = scanNext(sql, i, strict, push);
  }
  return tokens;
}

export const STATEMENT_WORDS = new Set([
  "ADD",
  "ALTER",
  "BACKUP",
  "BEGIN",
  "BULK",
  "CHECKPOINT",
  "CLOSE",
  "COMMIT",
  "CREATE",
  "DBCC",
  "DEALLOCATE",
  "DECLARE",
  "DELETE",
  "DENY",
  "DROP",
  "EXEC",
  "EXECUTE",
  "GOTO",
  "GRANT",
  "IF",
  "INSERT",
  "KILL",
  "MERGE",
  "OPEN",
  "PRINT",
  "RAISERROR",
  "READTEXT",
  "RECONFIGURE",
  "RESTORE",
  "RETURN",
  "REVERT",
  "REVOKE",
  "ROLLBACK",
  "SAVE",
  "SET",
  "SETUSER",
  "SHUTDOWN",
  "TRUNCATE",
  "UPDATE",
  "UPDATETEXT",
  "USE",
  "WAITFOR",
  "WHILE",
  "WRITETEXT",
]);

export const STATEMENT_WORD_LIST = Object.freeze([...STATEMENT_WORDS]);

export const REMOTE_REFUSALS = ["OPENROWSET", "OPENQUERY", "OPENDATASOURCE"].map((word) => [
  word,
  `${word} reaches outside the registered server`,
]);

const SET_OPERATORS = new Set(["UNION", "ALL", "EXCEPT", "INTERSECT"]);
export const isSetOperator = (t) => t?.kind === "word" && SET_OPERATORS.has(t.value);

export const refuse = (reason) => ({ ok: false, reason });
export const isSemicolon = (t) => t?.kind === "punct" && t.value === ";";
export const BATCH_REFUSAL = "only one statement is allowed; the text holds a batch of several";

export function tokenizeOrRefuse(sql, options) {
  try {
    return { tokens: tokenize(String(sql), options) };
  } catch (error) {
    if (error instanceof TokenizeError) return { refusal: refuse(error.message) };
    throw error;
  }
}
