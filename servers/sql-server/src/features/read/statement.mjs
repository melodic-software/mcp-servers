import {
  BATCH_REFUSAL,
  isSemicolon,
  isSetOperator,
  REMOTE_REFUSALS,
  refuse,
  STATEMENT_WORDS,
  tokenizeOrRefuse,
} from "../../kernel/policy/statement.mjs";

const SELECT_REFUSALS = new Map([
  ["INTO", "SELECT ... INTO writes a table"],
  ["OPTION", "a user OPTION (...) clause can override the per-call settings"],
  ...REMOTE_REFUSALS,
]);

export const LOCK_HINTS = Object.freeze([
  "HOLDLOCK",
  "SERIALIZABLE",
  "REPEATABLEREAD",
  "UPDLOCK",
  "XLOCK",
  "PAGLOCK",
  "TABLOCK",
  "TABLOCKX",
]);

const READABLE_GLOBALS = new Set(["@@SERVERNAME", "@@VERSION", "@@SPID"]);
const SYSTEM_INFORMATION_CALLS = new Set(["HOST_NAME", "USER_NAME"]);
const CHARACTER_CONVERSION_CALLS = new Set(["CHAR", "NCHAR", "ASCII"]);
const CONVERT_CALLS = new Set(["CONVERT", "TRY_CONVERT"]);

const isWord = (t, value) => t?.kind === "word" && (value === undefined || t.value === value);
const isOpenParen = (t) => t?.kind === "punct" && t.value === "(";

function isTypePosition(tokens, k) {
  if (isWord(tokens[k - 1], "AS")) return true;
  return (
    isOpenParen(tokens[k - 1]) &&
    tokens[k - 2]?.kind === "word" &&
    CONVERT_CALLS.has(tokens[k - 2].value)
  );
}

/** A word, or a bracketed or quoted name as SQL Server resolves it: case-insensitive, trailing spaces dropped. */
const nameOf = (t) => (t.kind === "ident" ? t.value.trimEnd().toUpperCase() : t.value);

const OUTSIDE_PREFIXES = Object.freeze([
  "DM_CRYPTOGRAPHIC_PROVIDER",
  "DM_EXEC_DESCRIBE_FIRST_RESULT_SET",
  "DM_OS_ENUMERATE_",
  "DM_OS_FILE_",
  "FN_DUMP_DBLOG",
  "FN_GET_AUDIT_FILE",
  "FN_TRACE_",
  "FN_XE_",
  "SP_DESCRIBE_",
  "SP_EXECUTESQL",
  "SP_OA",
]);
const OUTSIDE_NAMES = new Set(["DM_OS_LIST_FILES", "FN_DBLOG"]);
const REMOTE_NAMES = new Map(REMOTE_REFUSALS);

/** A refusal any word or delimited name earns by its name alone, wherever it stands. */
function nameRefusal(tokens, k) {
  const t = tokens[k];
  if (t.kind === "string")
    return t.value.startsWith("\\\\") ? "a string holding a UNC path is not allowed" : undefined;
  if (t.kind !== "word" && t.kind !== "ident") return undefined;
  const name = nameOf(t);
  if (OUTSIDE_NAMES.has(name) || OUTSIDE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
    return `${name} compiles text or reaches outside the server (a file, a share or another host), which a read may not do`;
  }
  if (name.startsWith("XP_"))
    return `${name} is an extended stored procedure name, which a read may not reach`;
  if (t.kind === "ident") {
    if (REMOTE_NAMES.has(name)) return REMOTE_NAMES.get(name);
    if (LOCK_HINTS.includes(name)) return `the ${name} lock hint is not allowed`;
  }
  const following = tokens[k + 1];
  if (name === "NEXT" && isNamePart(following) && nameOf(following) === "VALUE") {
    return "NEXT VALUE FOR advances a sequence, which a rollback does not undo";
  }
  return functionRefusal(tokens, k);
}

const isNamePart = (t) => t?.kind === "word" || t?.kind === "ident";
const isDot = (t) => t?.kind === "punct" && t.value === ".";

/** True when a dotted name has four parts or more (server.database.schema.object), empty parts included. */
function hasFourPartName(tokens) {
  let dots = 0;
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (isDot(t)) {
      dots += 1;
      if (dots >= 3 && !(tokens[k + 1]?.kind === "punct" && tokens[k + 1].value === "*"))
        return true;
    } else if (!isNamePart(t) || isNamePart(tokens[k - 1])) {
      dots = 0;
    }
  }
  return false;
}

function parenDelta(t) {
  if (t.kind !== "punct") return 0;
  if (t.value === ")") return 1;
  return t.value === "(" ? -1 : 0;
}

function hasPrecedingOffset(tokens, start) {
  let depth = 0;
  for (let j = start; j >= 0; j -= 1) {
    const t = tokens[j];
    depth += parenDelta(t);
    if (depth !== 0 || t.kind !== "word") continue;
    if (t.value === "OFFSET") return true;
    if (!t.value.startsWith("@")) return false;
  }
  return false;
}

/** FETCH is legal only as OFFSET <count> ROW|ROWS FETCH NEXT|FIRST, where <count> is one token or one parenthesized expression. */
function isOffsetFetch(tokens, k) {
  if (!isWord(tokens[k - 1], "ROW") && !isWord(tokens[k - 1], "ROWS")) return false;
  if (!isWord(tokens[k + 1], "NEXT") && !isWord(tokens[k + 1], "FIRST")) return false;
  return hasPrecedingOffset(tokens, k - 2);
}

/** A refused call by its word, or by a bracketed or quoted name, which SQL Server calls the same function. */
function functionRefusal(tokens, k) {
  const { kind } = tokens[k];
  const value = nameOf(tokens[k]);
  if (kind === "word" && value.startsWith("@@") && !READABLE_GLOBALS.has(value)) {
    return `the ${value} global is not allowed: only @@SERVERNAME, @@VERSION and @@SPID may be read`;
  }
  if (!isOpenParen(tokens[k + 1])) return undefined;
  if (SYSTEM_INFORMATION_CALLS.has(value))
    return `the ${value}() system-information call is not allowed`;
  if (CHARACTER_CONVERSION_CALLS.has(value) && !isTypePosition(tokens, k)) {
    return `the ${value}(...) character-conversion call is not allowed`;
  }
  return undefined;
}

// An allow-list on purpose: a word missing here refuses a valid read, which is visible and fixable; a word missing from a deny-list would let a second statement run.
const OPERAND_KEYWORDS = new Set([
  "ALL",
  "AND",
  "ANY",
  "APPLY",
  "AS",
  "AT",
  "BETWEEN",
  "BY",
  "CASE",
  "COLLATE",
  "CROSS",
  "DISTINCT",
  "ELSE",
  "ESCAPE",
  "EXCEPT",
  "EXISTS",
  "FETCH",
  "FIRST",
  "FOR",
  "FROM",
  "FULL",
  "GROUP",
  "HAVING",
  "IN",
  "INNER",
  "INTERSECT",
  "IS",
  "JOIN",
  "LEFT",
  "LIKE",
  "NEXT",
  "NOT",
  "OFFSET",
  "ON",
  "OR",
  "ORDER",
  "OUTER",
  "OVER",
  "PARTITION",
  "PIVOT",
  "RIGHT",
  "SELECT",
  "SOME",
  "TABLESAMPLE",
  "THEN",
  "TOP",
  "UNION",
  "UNPIVOT",
  "WHEN",
  "WHERE",
  "WINDOW",
  "WITH",
  "WITHIN",
  "ZONE",
  "PERCENT",
  "TIES",
  "OF",
]);
const CLOSING_KEYWORDS = new Set(["ASC", "DESC", "FOLLOWING", "ONLY", "PRECEDING", "ROW", "ROWS"]);
const NOT_AFTER_TERM = new Set([
  "ANY",
  "CASE",
  "DISTINCT",
  "EXISTS",
  "FIRST",
  "NEXT",
  "SOME",
  "TOP",
]);
const RESERVED = new Set([
  "CHECK",
  "COLUMN",
  "CONSTRAINT",
  "CURSOR",
  "DATABASE",
  "DEFAULT",
  "FOREIGN",
  "FUNCTION",
  "IDENTITY",
  "INDEX",
  "KEY",
  "PRIMARY",
  "PROC",
  "PROCEDURE",
  "REFERENCES",
  "SCHEMA",
  "TABLE",
  "TO",
  "TRAN",
  "TRANSACTION",
  "TRIGGER",
  "USER",
  "VALUES",
  "VIEW",
]);

// The SQL Server reserved keywords, from
// https://learn.microsoft.com/en-us/sql/t-sql/language-elements/reserved-keywords-transact-sql
const RESERVED_KEYWORDS = Object.freeze([
  "ADD",
  "ALL",
  "ALTER",
  "AND",
  "ANY",
  "AS",
  "ASC",
  "AUTHORIZATION",
  "BACKUP",
  "BEGIN",
  "BETWEEN",
  "BREAK",
  "BROWSE",
  "BULK",
  "BY",
  "CASCADE",
  "CASE",
  "CHECK",
  "CHECKPOINT",
  "CLOSE",
  "CLUSTERED",
  "COALESCE",
  "COLLATE",
  "COLUMN",
  "COMMIT",
  "COMPUTE",
  "CONSTRAINT",
  "CONTAINS",
  "CONTAINSTABLE",
  "CONTINUE",
  "CONVERT",
  "CREATE",
  "CROSS",
  "CURRENT",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "CURRENT_USER",
  "CURSOR",
  "DATABASE",
  "DBCC",
  "DEALLOCATE",
  "DECLARE",
  "DEFAULT",
  "DELETE",
  "DENY",
  "DESC",
  "DISK",
  "DISTINCT",
  "DISTRIBUTED",
  "DOUBLE",
  "DROP",
  "DUMP",
  "ELSE",
  "END",
  "ERRLVL",
  "ESCAPE",
  "EXCEPT",
  "EXEC",
  "EXECUTE",
  "EXISTS",
  "EXIT",
  "EXTERNAL",
  "FETCH",
  "FILE",
  "FILLFACTOR",
  "FOR",
  "FOREIGN",
  "FREETEXT",
  "FREETEXTTABLE",
  "FROM",
  "FULL",
  "FUNCTION",
  "GOTO",
  "GRANT",
  "GROUP",
  "HAVING",
  "HOLDLOCK",
  "IDENTITY",
  "IDENTITY_INSERT",
  "IDENTITYCOL",
  "IF",
  "IN",
  "INDEX",
  "INNER",
  "INSERT",
  "INTERSECT",
  "INTO",
  "IS",
  "JOIN",
  "KEY",
  "KILL",
  "LEFT",
  "LIKE",
  "LINENO",
  "LOAD",
  "MERGE",
  "NATIONAL",
  "NOCHECK",
  "NONCLUSTERED",
  "NOT",
  "NULL",
  "NULLIF",
  "OF",
  "OFF",
  "OFFSETS",
  "ON",
  "OPEN",
  "OPENDATASOURCE",
  "OPENQUERY",
  "OPENROWSET",
  "OPENXML",
  "OPTION",
  "OR",
  "ORDER",
  "OUTER",
  "OVER",
  "PERCENT",
  "PIVOT",
  "PLAN",
  "PRECISION",
  "PRIMARY",
  "PRINT",
  "PROC",
  "PROCEDURE",
  "PUBLIC",
  "RAISERROR",
  "READ",
  "READTEXT",
  "RECONFIGURE",
  "REFERENCES",
  "REPLICATION",
  "RESTORE",
  "RESTRICT",
  "RETURN",
  "REVERT",
  "REVOKE",
  "RIGHT",
  "ROLLBACK",
  "ROWCOUNT",
  "ROWGUIDCOL",
  "RULE",
  "SAVE",
  "SCHEMA",
  "SECURITYAUDIT",
  "SELECT",
  "SEMANTICKEYPHRASETABLE",
  "SEMANTICSIMILARITYDETAILSTABLE",
  "SEMANTICSIMILARITYTABLE",
  "SESSION_USER",
  "SET",
  "SETUSER",
  "SHUTDOWN",
  "SOME",
  "STATISTICS",
  "SYSTEM_USER",
  "TABLE",
  "TABLESAMPLE",
  "TEXTSIZE",
  "THEN",
  "TO",
  "TOP",
  "TRAN",
  "TRANSACTION",
  "TRIGGER",
  "TRUNCATE",
  "TRY_CONVERT",
  "TSEQUAL",
  "UNION",
  "UNIQUE",
  "UNPIVOT",
  "UPDATE",
  "UPDATETEXT",
  "USE",
  "USER",
  "VALUES",
  "VARYING",
  "VIEW",
  "WAITFOR",
  "WHEN",
  "WHERE",
  "WHILE",
  "WITH",
  "WITHIN",
  "WRITETEXT",
]);

/** The reserved keywords a single SELECT may hold outside parentheses. */
export const SELECT_RESERVED_KEYWORDS = Object.freeze([
  "ALL",
  "AND",
  "ANY",
  "AS",
  "ASC",
  "BETWEEN",
  "BROWSE",
  "BY",
  "CASE",
  "COALESCE",
  "COLLATE",
  "CONTAINS",
  "CONTAINSTABLE",
  "CONVERT",
  "CROSS",
  "CURRENT",
  "CURRENT_DATE",
  "CURRENT_TIME",
  "CURRENT_TIMESTAMP",
  "CURRENT_USER",
  "DESC",
  "DISTINCT",
  "ELSE",
  "END",
  "ESCAPE",
  "EXCEPT",
  "EXISTS",
  "FETCH",
  "FOR",
  "FREETEXT",
  "FREETEXTTABLE",
  "FROM",
  "FULL",
  "GROUP",
  "HAVING",
  "HOLDLOCK",
  "IDENTITYCOL",
  "IN",
  "INNER",
  "INTERSECT",
  "INTO",
  "IS",
  "JOIN",
  "LEFT",
  "LIKE",
  "NOT",
  "NULL",
  "NULLIF",
  "OF",
  "ON",
  "OPENDATASOURCE",
  "OPENQUERY",
  "OPENROWSET",
  "OPENXML",
  "OPTION",
  "OR",
  "ORDER",
  "OUTER",
  "OVER",
  "PERCENT",
  "PIVOT",
  "RIGHT",
  "ROWGUIDCOL",
  "SELECT",
  "SESSION_USER",
  "SOME",
  "SYSTEM_USER",
  "TABLESAMPLE",
  "THEN",
  "TOP",
  "TRY_CONVERT",
  "UNION",
  "UNPIVOT",
  "USER",
  "WHEN",
  "WHERE",
  "WITH",
  "WITHIN",
]);

const NOT_IN_A_SELECT = new Set(
  RESERVED_KEYWORDS.filter((word) => !SELECT_RESERVED_KEYWORDS.includes(word)),
);
const READ_STATEMENT_WORDS = new Set(["CONVERSATION", "RECEIVE", "SEND", "THROW"]);

/** A word refused by name at depth 0: a reserved keyword no SELECT uses, or a word that leads or carries another statement. */
function namedWordRefusal(word) {
  if (READ_STATEMENT_WORDS.has(word))
    return `${word} is not allowed: only one read statement may run`;
  if (NOT_IN_A_SELECT.has(word))
    return `${word} is a reserved keyword no SELECT uses: only one read statement may run`;
  return undefined;
}

const secondStatement = (what) =>
  `${what} starts a second statement after a complete SELECT: only one read statement may run`;

const FOR_OPTIONS = new Set([
  "AUTO",
  "BASE64",
  "BINARY",
  "ELEMENTS",
  "EXPLICIT",
  "INCLUDE_NULL_VALUES",
  "JSON",
  "PATH",
  "RAW",
  "ROOT",
  "TYPE",
  "WITHOUT_ARRAY_WRAPPER",
  "XML",
  "XMLDATA",
  "XMLSCHEMA",
  "XSINIL",
  "ABSENT",
]);

/**
 * True when the parenthesis at k, through any further opening parentheses, starts a query. After a
 * complete term no call, hint list or column list starts that way, so the server would run it as a
 * second statement.
 */
function opensQuery(tokens, k) {
  let j = k + 1;
  while (isOpenParen(tokens[j])) j += 1;
  return isWord(tokens[j], "SELECT") || isWord(tokens[j], "WITH");
}

/** True for the TO of FOR SYSTEM_TIME FROM <start> TO <end>, the one place a SELECT uses TO. */
const isTemporalTo = (tokens, k) =>
  isWord(tokens[k], "TO") && isWord(tokens[k - 2], "FROM") && isWord(tokens[k - 3], "SYSTEM_TIME");

/** True when the parenthesis at k opens a list of column names, as after a derived table's alias. */
function opensColumnList(tokens, k) {
  for (let j = k + 1; j < tokens.length; j += 2) {
    const name = tokens[j];
    const isName =
      name?.kind === "ident" ||
      (name?.kind === "word" &&
        !OPERAND_KEYWORDS.has(name.value) &&
        !RESERVED_KEYWORDS.includes(name.value));
    if (!isName) return false;
    const next = tokens[j + 1];
    if (next?.kind !== "punct") return false;
    if (next.value === ")") return true;
    if (next.value !== ",") return false;
  }
  return false;
}

function setTerm(state, alias, name = false) {
  state.afterTerm = true;
  state.aliased = alias;
  state.callable = name && !alias;
}

function clearTerm(state) {
  state.afterTerm = false;
  state.callable = false;
}

function consumeTopToken(state, t) {
  if (state.top === "count") {
    if (t.kind === "number" || (t.kind === "word" && t.value.startsWith("@"))) {
      state.top = undefined;
      return true;
    }
    if (t.kind === "punct" && t.value === "(") {
      state.top = "open";
      return true;
    }
    state.top = undefined;
    return false;
  }
  if (state.top === "open" && t.kind === "punct" && t.value === ")") {
    state.top = undefined;
    clearTerm(state);
    return true;
  }
  return false;
}

function checkPunctContinuation(state, tokens, k) {
  const t = tokens[k];
  if (t.value === "(" && state.afterTerm) {
    if (opensQuery(tokens, k))
      return secondStatement("a parenthesized query after a complete term");
    if (!state.callable && !(state.aliased && opensColumnList(tokens, k))) {
      return secondStatement("a parenthesis after a complete term");
    }
  }
  if (t.value === ")") setTerm(state, false);
  else clearTerm(state);
  return undefined;
}

function checkNonWordContinuation(state, t, prev, afterAs) {
  if (t.kind === "number") {
    if (state.afterTerm) return secondStatement(`the value ${t.value}`);
    setTerm(state, false);
    return undefined;
  }
  if (t.kind === "string" && isWord(prev, "N") && state.afterTerm && !state.aliased) {
    state.callable = false;
    return undefined;
  }
  if (state.afterTerm && state.aliased) {
    return secondStatement(`the ${t.kind === "string" ? "string" : "name"} after an alias`);
  }
  setTerm(state, state.afterTerm || afterAs, t.kind === "ident");
  return undefined;
}

function consumeSpecialWord(state, tokens, k) {
  const word = tokens[k].value;
  const prev = tokens[k - 1];
  if (word === "FOR") state.inFor = true;
  if (state.inFor && FOR_OPTIONS.has(word)) {
    setTerm(state, false, true);
    return true;
  }
  if (word === "ALL" && isWord(prev, "SYSTEM_TIME")) {
    setTerm(state, false);
    return true;
  }
  if (isTemporalTo(tokens, k) || (word === "SETS" && isWord(prev, "GROUPING"))) {
    clearTerm(state);
    return true;
  }
  return false;
}

function checkClauseWordContinuation(state, word, afterAs) {
  if (OPERAND_KEYWORDS.has(word)) {
    if (state.afterTerm && NOT_AFTER_TERM.has(word)) return secondStatement(word);
    if (word === "TOP") state.top = "count";
    clearTerm(state);
    return undefined;
  }
  if (CLOSING_KEYWORDS.has(word)) {
    setTerm(state, true);
    return undefined;
  }
  if (word === "END") {
    setTerm(state, false);
    return undefined;
  }
  if (state.afterTerm && (state.aliased || RESERVED.has(word))) return secondStatement(word);
  setTerm(state, state.afterTerm || afterAs, true);
  return undefined;
}

function checkWordContinuation(state, tokens, k, afterAs) {
  if (consumeSpecialWord(state, tokens, k)) return undefined;
  const word = tokens[k].value;
  if (word === "JOIN") state.openJoins += 1;
  if (word === "ON") {
    if (state.openJoins === 0) return secondStatement("ON with no JOIN");
    state.openJoins -= 1;
  }
  return checkClauseWordContinuation(state, word, afterAs);
}

/** Tracks the depth-0 words of one SELECT and names the token that starts a second statement. */
function createContinuationCheck() {
  const state = {
    afterTerm: false,
    aliased: false,
    callable: false,
    inFor: false,
    top: undefined,
    openJoins: 0,
  };
  return (tokens, k) => {
    const t = tokens[k];
    const prev = tokens[k - 1];
    const afterAs = isWord(prev, "AS");
    if (state.top !== undefined && consumeTopToken(state, t)) return undefined;
    if (t.kind === "punct") return checkPunctContinuation(state, tokens, k);
    if (t.kind !== "word") return checkNonWordContinuation(state, t, prev, afterAs);
    return checkWordContinuation(state, tokens, k, afterAs);
  };
}

const isSetOperatorSelect = (tokens, k) => {
  const prev = tokens[k - 1];
  return isSetOperator(prev) && (!isWord(prev, "ALL") || isWord(tokens[k - 2], "UNION"));
};

function stepPunctToken(state, tokens, k, continuation) {
  const t = tokens[k];
  if (t.value === "(") state.depth += 1;
  if (t.value === ")") state.depth -= 1;
  if (state.depth < 0) return "unbalanced parentheses";
  const check = state.depth === 0 || (state.depth === 1 && t.value === "(");
  return check ? continuation(tokens, k) : undefined;
}

function checkReadWord(tokens, k, depth, continuation) {
  const t = tokens[k];
  if (STATEMENT_WORDS.has(t.value))
    return `${t.value} is not allowed: only one read statement may run`;
  if (t.value === "FETCH" && !isOffsetFetch(tokens, k)) {
    return "FETCH outside OFFSET ... ROWS FETCH NEXT|FIRST is not allowed";
  }
  if (SELECT_REFUSALS.has(t.value)) return SELECT_REFUSALS.get(t.value);
  if (LOCK_HINTS.includes(t.value)) return `the ${t.value} lock hint is not allowed`;
  if (depth !== 0) return undefined;
  const named = isTemporalTo(tokens, k) ? undefined : namedWordRefusal(t.value);
  return named ?? continuation(tokens, k);
}

function stepReadToken(state, tokens, k, continuation) {
  const t = tokens[k];
  if (t.kind === "punct") return stepPunctToken(state, tokens, k, continuation);
  const named = nameRefusal(tokens, k);
  if (named) return named;
  if (t.kind !== "word") return state.depth === 0 ? continuation(tokens, k) : undefined;
  const wordRefusal = checkReadWord(tokens, k, state.depth, continuation);
  if (wordRefusal) return wordRefusal;
  if (t.value === "SELECT" && state.depth === 0 && k > 0 && !isSetOperatorSelect(tokens, k)) {
    if (state.mainSeen) return "only one statement is allowed; a second SELECT follows the first";
    state.mainSeen = true;
  }
  return undefined;
}

export function checkStatement(sql) {
  const tokenized = tokenizeOrRefuse(sql, { strict: true });
  if ("refusal" in tokenized) return tokenized.refusal;
  const { tokens } = tokenized;
  while (isSemicolon(tokens.at(-1))) tokens.pop();
  if (tokens.length === 0) return refuse("the statement is empty");
  if (tokens.some(isSemicolon)) return refuse(BATCH_REFUSAL);
  const first = tokens[0];
  if (first.kind !== "word" || (first.value !== "SELECT" && first.value !== "WITH")) {
    return refuse("only a SELECT, optionally led by WITH, is allowed");
  }
  const state = { depth: 0, mainSeen: first.value === "SELECT" };
  const continuation = createContinuationCheck();
  for (let k = 0; k < tokens.length; k += 1) {
    const reason = stepReadToken(state, tokens, k, continuation);
    if (reason) return refuse(reason);
  }
  if (state.depth !== 0) return refuse("unbalanced parentheses");
  if (!state.mainSeen) return refuse("a WITH must lead a SELECT");
  if (hasFourPartName(tokens))
    return refuse("a four-part name (linked server) reaches outside the registered server");
  return { ok: true };
}
