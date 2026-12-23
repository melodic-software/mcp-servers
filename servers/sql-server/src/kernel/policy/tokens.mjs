/** @typedef {{ kind: string, value: string }} Token */

/** @param {Token | undefined} t */
export const isName = (t) =>
  t?.kind === "ident" || (t?.kind === "word" && !t.value.startsWith("@"));
/** @param {Token | undefined} t */
export const isVariable = (t) => t?.kind === "word" && t.value.startsWith("@");
/** @param {Token | undefined} t @param {string} value */
export const isPunct = (t, value) => t?.kind === "punct" && t.value === value;
/** @param {Token | undefined} t @param {string[]} values */
export const isWord = (t, ...values) => t?.kind === "word" && values.includes(t.value);

/**
 * A name part as names are compared: upper-cased, without trailing spaces. Judgment: SQL Server
 * compares names the way it compares strings, ignoring trailing spaces
 * (https://learn.microsoft.com/sql/t-sql/language-elements/string-comparison-assignment), so
 * [x ] names x.
 * @param {string} value
 */
export const namePart = (value) => value.toUpperCase().replace(/ +$/u, "");

/**
 * Reads a dotted name starting at a name token, and the index after it; an empty part sits only
 * between two dots.
 * @param {Token[]} tokens
 * @param {number} start
 * @returns {{ parts: string[], next: number }}
 */
export function readNameAt(tokens, start) {
  if (!isName(tokens[start])) return { parts: [], next: start };
  const parts = [namePart(tokens[start].value)];
  let i = start + 1;
  while (isPunct(tokens[i], ".")) {
    if (isName(tokens[i + 1])) {
      parts.push(namePart(tokens[i + 1].value));
      i += 2;
    } else if (isPunct(tokens[i + 1], ".")) {
      parts.push("");
      i += 1;
    } else {
      break;
    }
  }
  return { parts, next: i };
}

/** @param {Token[]} tokens @param {number} start */
export const readName = (tokens, start) => readNameAt(tokens, start).parts;

const OPERATOR_PUNCT = ["+", "-", "*", "/", "%", "=", "<", ">", "!", "&", "|", "^", "~"];
const OPERATOR_WORDS = ["AND", "OR", "LIKE", "IN", "BETWEEN", "ESCAPE", "NOT"];

/**
 * Index after the parenthesized group opening at i, or the token that may not stand in it: a
 * group never holds NEXT, since a sequence value it draws survives the rollback.
 * @param {Token[]} tokens
 * @param {number} i
 * @returns {{ next: number } | { bad: Token }}
 */
export function skipGroup(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j += 1) {
    if (isPunct(tokens[j], "(")) depth += 1;
    else if (isPunct(tokens[j], ")")) depth -= 1;
    else if (isWord(tokens[j], "NEXT")) return { bad: tokens[j] };
    if (depth === 0) return { next: j + 1 };
  }
  return { bad: tokens[i] };
}

/**
 * Index after the CASE expression starting at i, through the END that closes it; nested CASE
 * expressions count. Like a group, it never holds NEXT.
 * @param {Token[]} tokens
 * @param {number} i
 * @returns {{ next: number } | { bad: Token }}
 */
function skipCase(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j += 1) {
    if (isWord(tokens[j], "CASE")) depth += 1;
    else if (isWord(tokens[j], "END")) depth -= 1;
    else if (isWord(tokens[j], "NEXT")) return { bad: tokens[j] };
    if (depth === 0) return { next: j + 1 };
  }
  return { bad: tokens[i] };
}

const isUnaryOperator = (t) =>
  (t.kind === "punct" && OPERATOR_PUNCT.includes(t.value)) || isWord(t, "NOT", "EXISTS");

const isBinaryOperator = (t) =>
  t !== undefined &&
  ((t.kind === "punct" && OPERATOR_PUNCT.includes(t.value) && t.value !== "~") ||
    isWord(t, ...OPERATOR_WORDS));

function skipNameAndCall(tokens, i, t) {
  let next = i + (isWord(t, "N") && tokens[i + 1]?.kind === "string" ? 2 : 1);
  while (isPunct(tokens[next], ".") && isName(tokens[next + 1])) next += 2;
  if (isPunct(tokens[next], "(") && (t.kind === "word" || t.kind === "ident")) {
    const call = skipGroup(tokens, next);
    if ("bad" in call) return call;
    next = call.next;
  }
  return { next, operand: false };
}

function skipOperand(tokens, i) {
  const t = tokens[i];
  if (t === undefined || isWord(t, "NEXT")) return { bad: t ?? tokens[i - 1] };
  if (isPunct(t, "(") || isWord(t, "CASE")) {
    const group = isWord(t, "CASE") ? skipCase(tokens, i) : skipGroup(tokens, i);
    return "bad" in group ? group : { next: group.next, operand: false };
  }
  if (isUnaryOperator(t)) return { next: i + 1, operand: true };
  if (t.kind === "punct") return { bad: t };
  return skipNameAndCall(tokens, i, t);
}

function skipAfterOperand(tokens, i) {
  const t = tokens[i];
  if (isBinaryOperator(t)) return { next: i + 1, operand: true };
  if (isWord(t, "IS")) {
    const next = i + (isWord(tokens[i + 1], "NOT") ? 2 : 1);
    if (!isWord(tokens[next], "NULL")) return { bad: tokens[next] ?? t };
    return { next: next + 1, operand: false };
  }
  return undefined;
}

/**
 * Index after the expression starting at i: operands (a literal, a variable, a name with an
 * optional call, a group or a CASE expression) joined by operators. The expression ends at the first token that
 * neither continues it nor joins another operand, so a statement after it is read as a statement.
 * @param {Token[]} tokens
 * @param {number} i
 * @returns {{ next: number } | { bad: Token }}
 */
export function skipExpression(tokens, i) {
  let operand = true;
  for (;;) {
    const step = operand ? skipOperand(tokens, i) : skipAfterOperand(tokens, i);
    if (step === undefined) return { next: i };
    if ("bad" in step) return step;
    i = step.next;
    operand = step.operand;
  }
}
