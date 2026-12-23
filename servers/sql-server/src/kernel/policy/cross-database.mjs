import {
  isName,
  isPunct,
  isWord,
  namePart,
  readName,
  readNameAt,
  skipExpression,
} from "./tokens.mjs";

/** @typedef {import('./tokens.mjs').Token} Token */

/**
 * T-SQL reserved keywords (https://learn.microsoft.com/sql/t-sql/language-elements/reserved-keywords-transact-sql):
 * one names an object only when delimited, so an undelimited one is never an alias or a target.
 */
export const RESERVED_KEYWORDS = new Set(
  `ADD EXTERNAL PROCEDURE ALL FETCH PUBLIC ALTER FILE RAISERROR AND FILLFACTOR READ ANY FOR READTEXT AS FOREIGN RECONFIGURE
  ASC FREETEXT REFERENCES AUTHORIZATION FREETEXTTABLE REPLICATION BACKUP FROM RESTORE BEGIN FULL RESTRICT BETWEEN FUNCTION
  RETURN BREAK GOTO REVERT BROWSE GRANT REVOKE BULK GROUP RIGHT BY HAVING ROLLBACK CASCADE HOLDLOCK ROWCOUNT CASE IDENTITY
  ROWGUIDCOL CHECK IDENTITY_INSERT RULE CHECKPOINT IDENTITYCOL SAVE CLOSE IF SCHEMA CLUSTERED IN SECURITYAUDIT COALESCE INDEX
  SELECT COLLATE INNER SEMANTICKEYPHRASETABLE COLUMN INSERT SEMANTICSIMILARITYDETAILSTABLE COMMIT INTERSECT
  SEMANTICSIMILARITYTABLE COMPUTE INTO SESSION_USER CONSTRAINT IS SET CONTAINS JOIN SETUSER CONTAINSTABLE KEY SHUTDOWN
  CONTINUE KILL SOME CONVERT LEFT STATISTICS CREATE LIKE SYSTEM_USER CROSS LINENO TABLE CURRENT LOAD TABLESAMPLE CURRENT_DATE
  MERGE TEXTSIZE CURRENT_TIME NATIONAL THEN CURRENT_TIMESTAMP NOCHECK TO CURRENT_USER NONCLUSTERED TOP CURSOR NOT TRAN
  DATABASE NULL TRANSACTION DBCC NULLIF TRIGGER DEALLOCATE OF TRUNCATE DECLARE OFF TRY_CONVERT DEFAULT OFFSETS TSEQUAL DELETE
  ON UNION DENY OPEN UNIQUE DESC OPENDATASOURCE UNPIVOT DISK OPENQUERY UPDATE DISTINCT OPENROWSET UPDATETEXT DISTRIBUTED
  OPENXML USE DOUBLE OPTION USER DROP OR VALUES DUMP ORDER VARYING ELSE OUTER VIEW END OVER WAITFOR ERRLVL PERCENT WHEN
  ESCAPE PIVOT WHERE EXCEPT PLAN WHILE EXEC PRECISION WITH EXECUTE PRIMARY EXISTS PRINT WRITETEXT EXIT PROC`.split(
    /\s+/u,
  ),
);
/** Unreserved words that may start the next statement when no semicolon ends one; after a table source each counts as an alias and leaves the exposed name too (judgment). */
const DOUBTFUL_ALIASES = [
  "THROW",
  "SEND",
  "RECEIVE",
  "GET",
  "MOVE",
  "ENABLE",
  "DISABLE",
  "OUTPUT",
  "WINDOW",
];

const DML_WORDS = ["INSERT", "UPDATE", "DELETE", "MERGE"];

/** Index after TOP (n) [PERCENT] at i, or i when no TOP stands there. */
function skipTop(tokens, i) {
  if (!isWord(tokens[i], "TOP") || !isPunct(tokens[i + 1], "(")) return i;
  const next = groupEnd(tokens, i + 1);
  return isWord(tokens[next], "PERCENT") ? next + 1 : next;
}

/**
 * Where each of the comma-separated names starting at i starts, and the index after the last.
 * @param {Token[]} tokens
 * @param {number} i
 * @returns {{ starts: number[], next: number }}
 */
function readNameList(tokens, i) {
  const starts = [];
  for (;;) {
    starts.push(i);
    const { next } = readNameAt(tokens, i);
    if (!isPunct(tokens[next], ",")) return { starts, next };
    i = next + 1;
  }
}

/** Object kinds whose CREATE, ALTER, DROP or TRUNCATE names may carry a database part. */
const DDL_KINDS = ["TABLE", "SEQUENCE", "QUEUE"];
const DDL_VERBS = ["CREATE", "ALTER", "DROP", "TRUNCATE"];

/**
 * The parts of a DBCC CHECKIDENT table argument written as a string or a delimited name, which
 * holds the whole dotted name (https://learn.microsoft.com/sql/t-sql/database-console-commands/dbcc-checkident-transact-sql#arguments).
 * Every dot splits, so a dot inside a bracketed part only adds parts.
 * @param {Token | undefined} t
 */
const quotedNameParts = (t) =>
  t?.kind === "string" || t?.kind === "ident" ? t.value.split(".").map(namePart) : [];

/**
 * Every object a statement writes, changes by DDL, draws a sequence value from or aliases by
 * synonym, with the index of the word that names it: the name after INSERT, UPDATE, DELETE or
 * MERGE (past TOP and an optional FROM, INTO or STATISTICS; not a MERGE action after THEN), after
 * any INTO, the names after CREATE, ALTER, DROP [IF EXISTS] or TRUNCATE of a TABLE, SEQUENCE or
 * QUEUE (EXTERNAL TABLE too), the table after the ON that follows INDEX, STATISTICS or TRIGGER
 * [IF EXISTS] and their names (or follows INDEX directly, as in FULLTEXT INDEX), each table of a
 * DROP INDEX list, the name after FOR in CREATE SYNONYM, the sequence after NEXT VALUE FOR, the
 * queue after a RECEIVE's FROM, and the table DBCC CHECKIDENT names. BULK INSERT is read as INSERT.
 * A name that is an undelimited reserved word is no target, so a MERGE action, a permission list
 * or a referential action yields none. `binds` marks an UPDATE or DELETE target, which binds to
 * the FROM entry it names by alias or exposed name.
 * @param {Token[]} tokens
 * @returns {{ parts: string[], at: number, binds: boolean }[]}
 */
const isDdlTarget = (tokens, i) =>
  isWord(tokens[i], ...DDL_KINDS) &&
  (isWord(tokens[i - 1], ...DDL_VERBS) ||
    (isWord(tokens[i], "TABLE") &&
      isWord(tokens[i - 1], "EXTERNAL") &&
      isWord(tokens[i - 2], ...DDL_VERBS)));

const skipIfExists = (tokens, i) =>
  isWord(tokens[i], "IF") && isWord(tokens[i + 1], "EXISTS") ? i + 2 : i;

function collectIndexTargets(tokens, i, add) {
  let j = skipIfExists(tokens, i + 1);
  for (;;) {
    const on = isWord(tokens[j], "ON") ? j : readNameList(tokens, j).next;
    if (!isWord(tokens[on], "ON")) break;
    add(on + 1, i);
    const { next } = readNameAt(tokens, on + 1);
    const after =
      isWord(tokens[next], "WITH") && isPunct(tokens[next + 1], "(")
        ? groupEnd(tokens, next + 1)
        : next;
    if (!isPunct(tokens[after], ",")) break;
    j = after + 1;
  }
}

function collectReceiveTarget(tokens, i, add) {
  for (let j = i + 1, depth = 0; j < tokens.length && depth >= 0; j += 1) {
    if (isPunct(tokens[j], "(")) depth += 1;
    else if (isPunct(tokens[j], ")")) depth -= 1;
    else if (depth === 0 && isWord(tokens[j], "FROM")) {
      add(j + 1, i);
      break;
    }
  }
}

function collectDbccTarget(tokens, i, add, push) {
  const arg = isWord(tokens[i + 3], "N") && tokens[i + 4]?.kind === "string" ? i + 4 : i + 3;
  if (tokens[arg]?.kind === "string" || tokens[arg]?.kind === "ident")
    push(quotedNameParts(tokens[arg]), i);
  else add(arg, i);
}

function collectOtherTarget(tokens, i, add, push) {
  const t = tokens[i];
  if (isWord(t, "SYNONYM") && isWord(tokens[i - 1], "CREATE")) {
    const { next } = readNameAt(tokens, i + 1);
    if (isWord(tokens[next], "FOR")) add(next + 1, i);
  } else if (isWord(t, "NEXT") && isWord(tokens[i + 1], "VALUE") && isWord(tokens[i + 2], "FOR")) {
    add(i + 3, i);
  } else if (isWord(t, "RECEIVE")) {
    collectReceiveTarget(tokens, i, add);
  } else if (
    isWord(t, "DBCC") &&
    isWord(tokens[i + 1], "CHECKIDENT") &&
    isPunct(tokens[i + 2], "(")
  ) {
    collectDbccTarget(tokens, i, add, push);
  }
}

function collectTargetAt(tokens, i, add, push) {
  const t = tokens[i];
  if (isWord(t, "INTO")) {
    add(i + 1, i);
  } else if (isDdlTarget(tokens, i)) {
    for (const start of readNameList(tokens, skipIfExists(tokens, i + 1)).starts) add(start, i);
  } else if (isWord(t, "INDEX", "STATISTICS", "TRIGGER")) {
    collectIndexTargets(tokens, i, add);
  } else if (isWord(t, ...DML_WORDS) && !isWord(tokens[i - 1], "THEN")) {
    let j = skipTop(tokens, i + 1);
    if (isWord(tokens[j], "FROM", "INTO", "STATISTICS")) j += 1;
    add(j, i, isWord(t, "UPDATE", "DELETE"));
  } else {
    collectOtherTarget(tokens, i, add, push);
  }
}

function writeTargets(tokens) {
  const targets = [];
  const push = (parts, at, binds = false) => {
    if (parts.length > 0) targets.push({ parts, at, binds });
  };
  const add = (start, at, binds = false) => {
    if (!(tokens[start]?.kind === "word" && RESERVED_KEYWORDS.has(tokens[start].value)))
      push(readName(tokens, start), at, binds);
  };
  for (let i = 0; i < tokens.length; i += 1) {
    collectTargetAt(tokens, i, add, push);
  }
  return targets;
}

const isFromEnd = (tokens, i, cases) =>
  isPunct(tokens[i], ";") ||
  (isWord(tokens[i], ...FROM_ENDS) &&
    !(isWord(tokens[i], "WHEN") && cases > 0) &&
    !(isWord(tokens[i], "MERGE") && isWord(tokens[i + 1], "JOIN")));

function advanceLayoutLevel(tokens, i, level, stack) {
  const t = tokens[i];
  if (isPunct(t, "(")) {
    stack.push(level);
    return { scope: isWord(tokens[i + 1], "SELECT") ? i : level.scope, inFrom: false };
  }
  if (isPunct(t, ")")) return stack.pop() ?? { scope: -1, inFrom: false };
  if (isWord(t, "FROM")) level.inFrom = true;
  else if (isWord(t, "CASE")) level.cases = (level.cases ?? 0) + 1;
  else if (isWord(t, "END") && level.cases > 0) level.cases -= 1;
  else if (isFromEnd(tokens, i, level.cases)) level.inFrom = false;
  return level;
}

/**
 * For each token, the query scope it sits in and whether a table source may start there. A scope
 * is the index of the ( that opens the innermost group whose first token is SELECT (a subquery,
 * derived table or common table expression body), or -1; any other group (a parenthesized join,
 * even one that opens with a derived table, or a call) stays in its scope. A table source starts after FROM, JOIN, APPLY or USING, after a comma in a
 * FROM list, and after a ( that stands where one may.
 * @param {Token[]} tokens
 * @returns {{ scope: number[], tableAt: boolean[] }}
 */
function layout(tokens) {
  const scope = [];
  const tableAt = [];
  const stack = [];
  let level = { scope: -1, inFrom: false };
  for (let i = 0; i < tokens.length; i += 1) {
    const prev = tokens[i - 1];
    scope.push(level.scope);
    tableAt.push(
      isWord(prev, "FROM", "JOIN", "APPLY", "USING") ||
        (isPunct(prev, ",") && level.inFrom) ||
        (isPunct(prev, "(") && tableAt[i - 1]),
    );
    level = advanceLayoutLevel(tokens, i, level, stack);
  }
  return { scope, tableAt };
}

/** Words that end a FROM list, so a comma after one starts no table source; WHEN inside a CASE and the MERGE of a MERGE JOIN hint do not. */
const FROM_ENDS = [
  "WHERE",
  "GROUP",
  "HAVING",
  "ORDER",
  "OPTION",
  "UNION",
  "EXCEPT",
  "INTERSECT",
  "SELECT",
  "SET",
  "WHEN",
  "VALUES",
  ...DML_WORDS,
];

/**
 * Whether a table source in tokens [from, to) has a database part, or is a one-part name in `ctes`.
 * @param {Token[]} tokens
 * @param {boolean[]} tableAt
 * @param {number} from
 * @param {number} to
 * @param {Set<string>} ctes
 */
function holdsRemoteSource(tokens, tableAt, from, to, ctes) {
  for (let i = from; i < to; i += 1) {
    if (!tableAt[i] || isPunct(tokens[i - 1], ".")) continue;
    const { parts } = readNameAt(tokens, i);
    if (parts.length >= 3 || (parts.length === 1 && ctes.has(parts[0]))) return true;
  }
  return false;
}

/**
 * Index after the FOR SYSTEM_TIME clause whose subclause starts at j (ALL, AS OF, FROM ... TO,
 * BETWEEN ... AND, CONTAINED IN), or undefined when it cannot be read.
 * @param {Token[]} tokens
 * @param {number} j
 */
function skipSystemTime(tokens, j) {
  const expression = (k) => {
    const end = skipExpression(tokens, k);
    return "bad" in end ? undefined : end.next;
  };
  if (isWord(tokens[j], "ALL")) return j + 1;
  if (isWord(tokens[j], "AS") && isWord(tokens[j + 1], "OF")) return expression(j + 2);
  if (isWord(tokens[j], "BETWEEN")) return expression(j + 1);
  if (isWord(tokens[j], "CONTAINED") && isWord(tokens[j + 1], "IN") && isPunct(tokens[j + 2], "("))
    return groupEnd(tokens, j + 2);
  if (!isWord(tokens[j], "FROM")) return undefined;
  const to = expression(j + 1);
  return to !== undefined && isWord(tokens[to], "TO") ? expression(to + 1) : undefined;
}

/** Index after the parenthesized group opening at i, counting depth only, or the token count when it never closes. */
function groupEnd(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j += 1) {
    if (isPunct(tokens[j], "(")) depth += 1;
    else if (isPunct(tokens[j], ")")) depth -= 1;
    if (depth === 0) return j + 1;
  }
  return tokens.length;
}

/**
 * What stands for a table with a database part in one statement. `ctes`: each common table
 * expression whose body reads a table source with a database part or another one of `ctes`, to a
 * fixpoint; it counts for every target of the statement. Per query scope (see layout), for a
 * remote source (a name with a database part, a name in `ctes`, or a parenthesized group holding
 * either): `aliases`, the alias written after it (past a call's arguments or an old-style hint, a
 * FOR SYSTEM_TIME clause and a WITH (hints) group, then AS, a delimited name or an unreserved word);
 * `exposed`, for a name with a database part and no alias, its last part and its last two parts
 * dot-joined (`.T` for an empty schema part); `opaque`, a FOR SYSTEM_TIME clause that cannot be
 * read, so every UPDATE or DELETE target of that scope counts. An UPDATE or DELETE target binds
 * only in its own scope.
 * @param {Token[]} tokens
 */
function collectRemoteCtes(tokens, tableAt) {
  const definitions = cteDefinitions(tokens);
  const ctes = new Set();
  for (let grew = true; grew; ) {
    grew = false;
    for (const { name, from, next } of definitions) {
      if (ctes.has(name) || !holdsRemoteSource(tokens, tableAt, from, next, ctes)) continue;
      ctes.add(name);
      grew = true;
    }
  }
  return ctes;
}

function matchRemoteSource(tokens, tableAt, i, ctes) {
  if (isPunct(tokens[i], "(")) {
    const next = groupEnd(tokens, i);
    return holdsRemoteSource(tokens, tableAt, i + 1, next, ctes) ? { parts: [], next } : undefined;
  }
  const { parts, next } = readNameAt(tokens, i);
  if (!(parts.length >= 3 || (parts.length === 1 && ctes.has(parts[0])))) return undefined;
  return { parts, next: isPunct(tokens[next], "(") ? groupEnd(tokens, next) : next };
}

function recordRemoteStandIn(tokens, j, parts, found) {
  let cursor = j;
  if (isWord(tokens[cursor], "FOR") && isWord(tokens[cursor + 1], "SYSTEM_TIME")) {
    cursor = skipSystemTime(tokens, cursor + 2);
    if (cursor === undefined) {
      found.opaque = true;
      return;
    }
  }
  if (isWord(tokens[cursor], "WITH") && isPunct(tokens[cursor + 1], "(")) {
    cursor = groupEnd(tokens, cursor + 1);
  }
  const as = isWord(tokens[cursor], "AS");
  const alias = tokens[as ? cursor + 1 : cursor];
  const aliased =
    isName(alias) && (as || alias.kind === "ident" || !RESERVED_KEYWORDS.has(alias.value));
  if (aliased) found.aliases.add(namePart(alias.value));
  const doubtful = aliased && !as && isWord(alias, ...DOUBTFUL_ALIASES);
  if (parts.length >= 3 && (!aliased || doubtful))
    found.exposed.add(parts.at(-1)).add(parts.slice(-2).join("."));
}

function remoteStandIns(tokens) {
  const { scope, tableAt } = layout(tokens);
  const ctes = collectRemoteCtes(tokens, tableAt);
  /** @type {Map<number, { aliases: Set<string>, exposed: Set<string>, opaque: boolean }>} */
  const scopes = new Map();
  const scopeAt = (i) =>
    scopes.get(scope[i]) ??
    scopes.set(scope[i], { aliases: new Set(), exposed: new Set(), opaque: false }).get(scope[i]);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!tableAt[i] || isPunct(tokens[i - 1], ".")) continue;
    const matched = matchRemoteSource(tokens, tableAt, i, ctes);
    if (matched === undefined) continue;
    recordRemoteStandIn(tokens, matched.next, matched.parts, scopeAt(i));
  }
  return { ctes, scopes, scope };
}

/**
 * Every definition shaped like a common table expression, `name [(columns)] AS (body)`: its
 * one-part name, upper-cased, where its body starts, and the index after the group that closes it.
 * @param {Token[]} tokens
 * @returns {{ name: string, from: number, next: number }[]}
 */
function cteDefinitions(tokens) {
  const found = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (isPunct(tokens[i - 1], ".") || isPunct(tokens[i + 1], ".") || !isName(tokens[i])) continue;
    const j = isPunct(tokens[i + 1], "(") ? groupEnd(tokens, i + 1) : i + 1;
    if (isWord(tokens[j], "AS") && isPunct(tokens[j + 1], "("))
      found.push({ name: namePart(tokens[i].value), from: j + 2, next: groupEnd(tokens, j + 1) });
  }
  return found;
}

/** Words after which an INSERT, UPDATE, DELETE or MERGE stays in the statement before it: a MERGE action, an event list, BULK INSERT and a permission. */
const DML_CONTINUES = ["THEN", "FOR", "OF", "AFTER", "BEFORE", "BULK", "GRANT", "DENY", "REVOKE"];
/** Words that cannot stand at the top level of an UPDATE or DELETE, so one after it starts the next statement. */
const AFTER_WRITE_STARTS = [
  "SELECT",
  "DECLARE",
  "PRINT",
  "IF",
  "EXEC",
  "EXECUTE",
  "RETURN",
  "RAISERROR",
];

/**
 * The [from, to) token ranges of a batch's statements, the scope an alias, exposed name or common
 * table expression binds in. A statement ends at a semicolon outside parentheses; before an
 * INSERT, UPDATE, DELETE or MERGE outside parentheses that starts one: not one after a common
 * table expression, a comma or a word in DML_CONTINUES, nor a referential action (ON DELETE or ON
 * UPDATE before CASCADE, SET or NO), nor one that opens a call such as UPDATE(), nor a MERGE join
 * hint (MERGE JOIN); and, once an UPDATE or DELETE has started, before a word in
 * AFTER_WRITE_STARTS outside parentheses. Two statements read as one only widen what counts, so
 * any doubt leaves them joined.
 * @param {Token[]} tokens
 * @returns {[number, number][]}
 */
const startsDmlStatement = (tokens, i) =>
  isWord(tokens[i], ...DML_WORDS) &&
  !isWord(tokens[i - 1], ...DML_CONTINUES) &&
  !(isWord(tokens[i - 1], "ON") && isWord(tokens[i + 1], "CASCADE", "SET", "NO")) &&
  !isPunct(tokens[i - 1], ",") &&
  !isPunct(tokens[i + 1], "(") &&
  !isWord(tokens[i + 1], "JOIN");

function handleTopLevelToken(tokens, i, state, afterCte) {
  const t = tokens[i];
  if (isPunct(t, ";")) {
    state.starts.push(i + 1);
    state.writing = false;
  } else if (state.writing && i > state.starts.at(-1) && isWord(t, ...AFTER_WRITE_STARTS)) {
    state.starts.push(i);
    state.writing = false;
  } else if (startsDmlStatement(tokens, i)) {
    if (i > state.starts.at(-1) && !afterCte.has(i)) state.starts.push(i);
    state.writing = isWord(t, "UPDATE", "DELETE");
  }
}

function statementSpans(tokens) {
  const afterCte = new Set(cteDefinitions(tokens).map(({ next }) => next));
  const state = { starts: [0], writing: false };
  let depth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (isPunct(t, "(")) depth += 1;
    else if (isPunct(t, ")")) depth -= 1;
    else if (depth === 0) handleTopLevelToken(tokens, i, state, afterCte);
  }
  return state.starts.map((from, k) => [from, state.starts[k + 1] ?? tokens.length]);
}

/**
 * Whether one statement writes a target with a database part, or a one- or two-part target that
 * stands for one in that statement: a common table expression in `ctes` for any target, and for an
 * UPDATE or DELETE target an alias or exposed name of its own scope.
 * @param {Token[]} tokens
 */
function writesRemote(tokens) {
  const { ctes, scopes, scope } = remoteStandIns(tokens);
  const bound = (parts, at) => {
    const found = scopes.get(scope[at]);
    if (found === undefined) return false;
    const name = parts.join(".");
    return (
      found.opaque ||
      (parts.length === 1 && found.aliases.has(name)) ||
      found.exposed.has(name) ||
      (parts.length === 2 && found.exposed.has(`.${parts[1]}`))
    );
  };
  const remote = ({ parts, at, binds }) =>
    parts.length >= 3 || (parts.length === 1 && ctes.has(parts[0])) || (binds && bound(parts, at));
  return writeTargets(tokens).some(remote);
}

/**
 * Whether a batch creates or alters a view or an inline table-valued function, either of which a
 * later batch can write through, whose definition reads a table source with a database part. A
 * view may stand anywhere in the batch, inside CREATE SCHEMA too, so every one is read to the batch
 * end; a permission named CREATE VIEW or ALTER VIEW is not one.
 * @param {Token[]} tokens
 */
function createsRemoteView(tokens) {
  const inline = tokens.some((t, j) => isWord(t, "RETURNS") && isWord(tokens[j + 1], "TABLE"));
  const { tableAt } = layout(tokens);
  return tokens.some(
    (t, i) =>
      (isWord(t, "VIEW") || (inline && isWord(t, "FUNCTION"))) &&
      isWord(tokens[i - 1], "CREATE", "ALTER") &&
      !isWord(tokens[i - 2], "GRANT", "DENY", "REVOKE") &&
      !isPunct(tokens[i - 2], ",") &&
      holdsRemoteSource(tokens, tableAt, i + 1, tokens.length, new Set()),
  );
}

/**
 * Whether a batch writes across databases: it creates a view or inline function over a remote
 * source, or one of its statements writes a target with a database part or a stand-in for one.
 * @param {Token[]} tokens
 */
export const writesAcrossDatabases = (tokens) =>
  createsRemoteView(tokens) ||
  statementSpans(tokens).some(([from, to]) => writesRemote(tokens.slice(from, to)));
