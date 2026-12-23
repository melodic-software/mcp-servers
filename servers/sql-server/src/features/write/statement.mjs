import { WRITE_MAX_ROWS_CEILING } from "../../kernel/config/semantics.mjs";
import { writesAcrossDatabases } from "../../kernel/policy/cross-database.mjs";
import {
  BATCH_REFUSAL,
  isSemicolon,
  isSetOperator,
  REMOTE_REFUSALS,
  refuse,
  STATEMENT_WORDS,
  tokenizeOrRefuse,
} from "../../kernel/policy/statement.mjs";
import { isName, isPunct, namePart, readNameAt } from "../../kernel/policy/tokens.mjs";

const DML_WORDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);

const WRITE_STATEMENT_WORDS = new Set([
  ...[...STATEMENT_WORDS].filter((word) => !DML_WORDS.has(word) && word !== "SET"),
  "DISABLE",
  "ENABLE",
  "RECEIVE",
  "SEND",
  "THROW",
]);

const WRITE_REFUSALS = new Map([
  ["OUTPUT", "an OUTPUT clause returns rows; the write tool returns only the row count"],
  ...REMOTE_REFUSALS,
]);

/** The script tier's cross-database-write rule: a target outside the target database would escape the allow-list. */
const CROSS_DATABASE_REFUSAL =
  "cross-database-write: a write to an object named with a database part, or to an alias or common table expression over one, is not allowed; name the table with at most two parts in the target database";

function checkDmlWord(state, t, prev) {
  const mergeAction =
    state.main === "MERGE" && prev?.kind === "word" && prev.value === "THEN" && t.value !== "MERGE";
  if (state.main !== undefined && !mergeAction) {
    return `only one statement is allowed; a second ${t.value} follows the first`;
  }
  state.main ??= t.value;
  if (t.value === "UPDATE") state.updates += 1;
  return undefined;
}

function checkSelectWord(state, prev) {
  if (isSetOperator(prev)) return undefined;
  state.selects += 1;
  if (state.main !== "INSERT" || state.sourced || state.selects > 1) {
    return "a top-level SELECT is allowed only once, as the source of INSERT ... SELECT";
  }
  return undefined;
}

function checkTopLevelWriteWord(state, t, prev) {
  if (DML_WORDS.has(t.value)) return checkDmlWord(state, t, prev);
  if (t.value === "SET") {
    state.sets += 1;
    return state.sets > state.updates ? "SET is allowed only in an UPDATE" : undefined;
  }
  if (t.value === "VALUES" || t.value === "DEFAULT") {
    if (state.main === "INSERT") state.sourced = true;
    return undefined;
  }
  if (t.value === "INTO") {
    return state.selects > 0 ? "SELECT ... INTO writes a new table" : undefined;
  }
  if (t.value === "SELECT") return checkSelectWord(state, prev);
  return undefined;
}

function stepWritePunct(state, t) {
  if (t.value === "(") state.depth += 1;
  if (t.value === ")") state.depth -= 1;
  return state.depth < 0 ? "unbalanced parentheses" : undefined;
}

function stepWriteToken(state, tokens, k) {
  const t = tokens[k];
  if (t.kind === "punct") return stepWritePunct(state, t);
  if (t.kind !== "word") return undefined;
  if (WRITE_STATEMENT_WORDS.has(t.value)) {
    return `${t.value} is not allowed: only one write statement may run`;
  }
  if (WRITE_REFUSALS.has(t.value)) return WRITE_REFUSALS.get(t.value);
  if (state.depth > 0) return undefined;
  return checkTopLevelWriteWord(state, t, tokens[k - 1]);
}

function scanWriteTokens(tokens) {
  const state = { depth: 0, main: undefined, updates: 0, sets: 0, selects: 0, sourced: false };
  for (let k = 0; k < tokens.length; k += 1) {
    const reason = stepWriteToken(state, tokens, k);
    if (reason !== undefined) return { reason };
  }
  if (state.depth !== 0) return { reason: "unbalanced parentheses" };
  if (state.main === undefined)
    return { reason: "a WITH must lead an INSERT, UPDATE, DELETE or MERGE" };
  return { reason: undefined };
}

export function checkWriteStatement(sql) {
  const tokenized = tokenizeOrRefuse(sql);
  if ("refusal" in tokenized) return tokenized.refusal;
  const { tokens } = tokenized;
  const terminated = isSemicolon(tokens.at(-1));
  if (terminated) tokens.pop();
  if (tokens.length === 0) return refuse("the statement is empty");
  if (tokens.some(isSemicolon)) return refuse(BATCH_REFUSAL);
  const first = tokens[0];
  if (first.kind !== "word" || !(DML_WORDS.has(first.value) || first.value === "WITH")) {
    return refuse("only one INSERT, UPDATE, DELETE or MERGE, optionally led by WITH, is allowed");
  }
  const { reason } = scanWriteTokens(tokens);
  if (reason !== undefined) return refuse(reason);
  if (writesAcrossDatabases(tokens)) return refuse(CROSS_DATABASE_REFUSAL);
  return { ok: true, terminated };
}

const isWord = (token, value) => token?.kind === "word" && token.value === value;
const lex = (text) => tokenizeOrRefuse(text, { strict: true }).tokens;
const sameTokens = (a, b) =>
  a.length === b.length && a.every((t, k) => t.kind === b[k].kind && t.value === b[k].value);
const occurrences = (text, word) =>
  [...text.matchAll(new RegExp(word, "giu"))].map((match) => match.index);

/**
 * Inserts text without re-printing the statement: each candidate offset is tried in order, and the
 * first whose result lexes to the original tokens with exactly the inserted tokens at `index` wins.
 * An offset inside a comment, a literal or a delimited name changes the token list, so it never wins.
 */
function place(text, tokens, index, inserted, candidates) {
  const expected = [...tokens.slice(0, index), ...inserted, ...tokens.slice(index)];
  for (const { offset, insert } of candidates) {
    const candidate = text.slice(0, offset) + insert + text.slice(offset);
    const tokenized = tokenizeOrRefuse(candidate, { strict: true });
    if ("tokens" in tokenized && sameTokens(tokenized.tokens, expected)) return candidate;
  }
  return undefined;
}

function mainWordIndex(tokens) {
  let depth = 0;
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (t.kind === "punct" && t.value === "(") depth += 1;
    if (t.kind === "punct" && t.value === ")") depth -= 1;
    if (depth === 0 && t.kind === "word" && DML_WORDS.has(t.value)) return k;
  }
  return -1;
}

/**
 * The accepted single write with the server's row bound `TOP (expectedRows + 1)` added after the
 * main DML word.
 *
 * @param {string} sql
 * @param {{ expectedRows: number }} options
 */
export function prepareWrite(sql, { expectedRows } = {}) {
  const checked = checkWriteStatement(sql);
  if (!checked.ok) return checked;
  if (
    !Number.isInteger(expectedRows) ||
    expectedRows < 0 ||
    expectedRows > WRITE_MAX_ROWS_CEILING
  ) {
    throw new RangeError(`expectedRows must be an integer from 0 to ${WRITE_MAX_ROWS_CEILING}`);
  }
  const text = String(sql);
  const strict = tokenizeOrRefuse(text, { strict: true });
  if ("refusal" in strict) return strict.refusal;
  const { tokens } = strict;
  const body = checked.terminated ? tokens.slice(0, -1) : tokens;
  const main = mainWordIndex(body);
  const kind = body[main].value;
  if (isWord(body[main + 1], "TOP"))
    return refuse(`the server sets the row bound; remove TOP from the ${kind}`);

  const bound = expectedRows + 1;
  const top = `TOP (${bound})`;
  const topTokens = lex(top);
  const bounded = place(
    text,
    tokens,
    main + 1,
    topTokens,
    occurrences(text, kind).map((at) => ({ offset: at + kind.length, insert: ` ${top}` })),
  );
  if (bounded === undefined) return refuse("the server could not place the row bound");
  return Object.freeze({
    ok: true,
    statement: bounded,
    bound,
    kind,
    terminated: checked.terminated,
  });
}

const FROM_CLAUSE_STOPS = new Set([
  "WHERE",
  "OPTION",
  "GROUP",
  "HAVING",
  "ORDER",
  "UNION",
  "EXCEPT",
  "INTERSECT",
  "SET",
  "WHEN",
  "VALUES",
  "OUTPUT",
]);

const ALIAS_STOPS = new Set([
  ...FROM_CLAUSE_STOPS,
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "OUTER",
  "ON",
  "APPLY",
  "FROM",
  "WITH",
  "FOR",
  "AS",
  "USING",
  "INTO",
  "PIVOT",
  "UNPIVOT",
  "TABLESAMPLE",
]);

function groupEndIndex(tokens, openIndex) {
  let depth = 0;
  for (let k = openIndex; k < tokens.length; k += 1) {
    if (isPunct(tokens[k], "(")) depth += 1;
    else if (isPunct(tokens[k], ")")) depth -= 1;
    if (depth === 0) return k + 1;
  }
  return tokens.length;
}

function skipTopClause(tokens, index) {
  if (!isWord(tokens[index], "TOP") || !isPunct(tokens[index + 1], "(")) return index;
  const next = groupEndIndex(tokens, index + 1);
  return isWord(tokens[next], "PERCENT") ? next + 1 : next;
}

function skipTableHint(tokens, index) {
  if (isWord(tokens[index], "WITH") && isPunct(tokens[index + 1], "("))
    return groupEndIndex(tokens, index + 1);
  return index;
}

function findFromClauseStart(tokens, startIndex) {
  let depth = 0;
  for (let k = startIndex; k < tokens.length; k += 1) {
    if (isPunct(tokens[k], "(")) depth += 1;
    else if (isPunct(tokens[k], ")")) depth -= 1;
    else if (depth === 0) {
      if (isWord(tokens[k], "FROM")) return k + 1;
      if (isWord(tokens[k], "WHERE") || isWord(tokens[k], "OPTION")) return -1;
    }
  }
  return -1;
}

function readTableAlias(tokens, after) {
  if (isWord(tokens[after], "AS")) {
    return { aliasToken: tokens[after + 1], after: after + 2 };
  }
  if (
    isName(tokens[after]) &&
    (tokens[after].kind === "ident" || !ALIAS_STOPS.has(tokens[after].value))
  ) {
    return { aliasToken: tokens[after], after: after + 1 };
  }
  return { aliasToken: undefined, after };
}

function matchFromSourceAlias(text, tokens, k, aliasUpper) {
  const { parts, next } = readNameAt(tokens, k);
  if (parts.length === 0) return { matched: undefined, nextIndex: k };
  const sourceText = text.slice(tokens[k].start, tokens[next - 1].end);
  let after = isPunct(tokens[next], "(") ? groupEndIndex(tokens, next) : next;
  after = skipTableHint(tokens, after);
  const { aliasToken, after: afterAlias } = readTableAlias(tokens, after);
  if (aliasToken !== undefined && isName(aliasToken) && namePart(aliasToken.value) === aliasUpper) {
    return { matched: sourceText, nextIndex: afterAlias };
  }
  const finalAfter = skipTableHint(tokens, afterAlias);
  return { matched: undefined, nextIndex: Math.max(k, finalAfter - 1) };
}

function stepFromSource(text, tokens, k, aliasUpper, state) {
  if (isPunct(tokens[k], "(")) {
    if (isWord(tokens[k + 1], "SELECT")) {
      return { matched: undefined, nextIndex: groupEndIndex(tokens, k) - 1, expectSource: false };
    }
    state.fromDepth += 1;
    return { matched: undefined, nextIndex: k, expectSource: true };
  }
  const { matched, nextIndex } = matchFromSourceAlias(text, tokens, k, aliasUpper);
  return { matched, nextIndex, expectSource: false };
}

function stepFromConnector(tokens, k, state) {
  const t = tokens[k];
  if (isPunct(t, "(")) return { nextIndex: groupEndIndex(tokens, k) - 1, expectSource: false };
  if (isPunct(t, ")")) {
    state.fromDepth = Math.max(0, state.fromDepth - 1);
    return { nextIndex: k, expectSource: false };
  }
  const isJoin =
    isWord(t, "JOIN") || isWord(t, "APPLY") || (isPunct(t, ",") && state.fromDepth === 0);
  return { nextIndex: k, expectSource: isJoin };
}

/**
 * Resolves a one-part UPDATE/DELETE target alias against the top-level FROM clause of the same
 * statement, returning the source text of the aliased table/view/CTE or undefined if unbound.
 */
function resolveFromAlias(text, tokens, startIndex, aliasUpper) {
  const fromStart = findFromClauseStart(tokens, startIndex);
  if (fromStart === -1) return undefined;

  let expectSource = true;
  const state = { fromDepth: 0 };
  for (let k = fromStart; k < tokens.length; k += 1) {
    const t = tokens[k];
    if (state.fromDepth === 0 && t.kind === "word" && FROM_CLAUSE_STOPS.has(t.value)) break;
    if (expectSource) {
      const step = stepFromSource(text, tokens, k, aliasUpper, state);
      if (step.matched !== undefined) return step.matched;
      k = step.nextIndex;
      expectSource = step.expectSource;
      continue;
    }
    const step = stepFromConnector(tokens, k, state);
    k = step.nextIndex;
    expectSource = step.expectSource;
  }
  return undefined;
}

function findTopLevelToken(body, start, predicate) {
  let depth = 0;
  for (let k = start; k < body.length; k += 1) {
    if (isPunct(body[k], "(")) depth += 1;
    else if (isPunct(body[k], ")")) depth -= 1;
    else if (depth === 0 && predicate(body[k])) return k;
  }
  return body.length;
}

function outputInsertIndex(body, kind, afterTarget) {
  if (kind === "DELETE") return skipTableHint(body, afterTarget);
  if (kind === "MERGE") return findTopLevelToken(body, afterTarget, (t) => isWord(t, "OPTION"));
  const setIndex = findTopLevelToken(body, afterTarget, (t) => isWord(t, "SET"));
  if (setIndex === body.length) return body.length;
  return findTopLevelToken(
    body,
    setIndex + 1,
    (t) => isWord(t, "FROM") || isWord(t, "WHERE") || isWord(t, "OPTION"),
  );
}

function resolveCaptureTarget(text, body, main, kind) {
  let targetStart = skipTopClause(body, main + 1);
  if (
    (kind === "DELETE" && isWord(body[targetStart], "FROM")) ||
    (kind === "MERGE" && isWord(body[targetStart], "INTO"))
  ) {
    targetStart += 1;
  }
  const { parts: targetParts, next: afterTarget } = readNameAt(body, targetStart);
  if (targetParts.length === 0) {
    throw new Error("cannot prepare before-image capture: missing target table");
  }
  const rawTarget = text.slice(body[targetStart].start, body[afterTarget - 1].end);
  const resolvedTarget =
    (kind === "UPDATE" || kind === "DELETE") && targetParts.length === 1
      ? (resolveFromAlias(text, body, afterTarget, targetParts[0]) ?? rawTarget)
      : rawTarget;
  return { resolvedTarget, afterTarget };
}

function createOutputSqlBuilder({ text, tokens, body, insertAt, offset, withAction }) {
  return (tableVar) => {
    const clause = withAction
      ? `OUTPUT $action, deleted.* INTO ${tableVar}`
      : `OUTPUT deleted.* INTO ${tableVar}`;
    const inserted = lex(clause);
    const prefix =
      insertAt === body.length || (offset > 0 && !/\s/u.test(text[offset - 1])) ? "\n" : "";
    const suffix = insertAt < body.length ? " " : "";
    const candidate = `${text.slice(0, offset)}${prefix}${clause}${suffix}${text.slice(offset)}`;
    const tokenized = tokenizeOrRefuse(candidate, { strict: true });
    const expected = [...tokens.slice(0, insertAt), ...inserted, ...tokens.slice(insertAt)];
    if (!("tokens" in tokenized) || !sameTokens(tokenized.tokens, expected)) {
      throw new Error("the server could not place the before-image OUTPUT clause");
    }
    return candidate;
  };
}

/**
 * Builds the target-column probe and the server-added `OUTPUT ... INTO` rewrite for a prepared
 * UPDATE, DELETE or MERGE statement. Returns undefined for INSERT (no pre-existing rows).
 *
 * @param {string} statement A prepared write statement from prepareWrite.
 * @param {'INSERT' | 'UPDATE' | 'DELETE' | 'MERGE'} kind
 */
export function prepareBeforeImageCapture(statement, kind) {
  if (kind === "INSERT") return undefined;
  const text = String(statement);
  const strict = tokenizeOrRefuse(text, { strict: true, offsets: true });
  if ("refusal" in strict) {
    throw new Error(`cannot prepare before-image capture: ${strict.refusal.reason}`);
  }
  const { tokens } = strict;
  const terminated = isSemicolon(tokens.at(-1));
  const body = terminated ? tokens.slice(0, -1) : tokens;
  const main = mainWordIndex(body);
  if (main < 0) throw new Error("cannot prepare before-image capture: missing DML keyword");

  const withPrefix = main > 0 ? text.slice(0, body[main].start).trim() : "";
  const { resolvedTarget, afterTarget } = resolveCaptureTarget(text, body, main, kind);
  const probeSql =
    withPrefix === ""
      ? `SELECT * FROM ${resolvedTarget}`
      : `${withPrefix} SELECT * FROM ${resolvedTarget}`;
  const insertAt = outputInsertIndex(body, kind, afterTarget);
  const offset =
    insertAt < body.length ? body[insertAt].start : terminated ? tokens.at(-1).start : text.length;
  const withAction = kind === "MERGE";

  return Object.freeze({
    probeSql,
    withAction,
    outputSql: createOutputSqlBuilder({ text, tokens, body, insertAt, offset, withAction }),
  });
}
