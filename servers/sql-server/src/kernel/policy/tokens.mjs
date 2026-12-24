export const isName = (t) =>
  t?.kind === "ident" || (t?.kind === "word" && !t.value.startsWith("@"));
export const isVariable = (t) => t?.kind === "word" && t.value.startsWith("@");
export const isPunct = (t, value) => t?.kind === "punct" && t.value === value;
export const isWord = (t, ...values) => t?.kind === "word" && values.includes(t.value);

// Trailing spaces: https://learn.microsoft.com/sql/t-sql/language-elements/string-comparison-assignment
export const namePart = (value) => value.toUpperCase().replace(/ +$/u, "");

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

export const readName = (tokens, start) => readNameAt(tokens, start).parts;

export const quoteIdent = (name) => `[${String(name).replaceAll("]", "]]")}]`;

export function groupEnd(tokens, i) {
  let depth = 0;
  for (let j = i; j < tokens.length; j += 1) {
    if (isPunct(tokens[j], "(")) depth += 1;
    else if (isPunct(tokens[j], ")")) depth -= 1;
    if (depth === 0) return j + 1;
  }
  return tokens.length;
}

export function skipTop(tokens, i) {
  if (!isWord(tokens[i], "TOP") || !isPunct(tokens[i + 1], "(")) return i;
  const next = groupEnd(tokens, i + 1);
  return isWord(tokens[next], "PERCENT") ? next + 1 : next;
}

export const skipTableHint = (tokens, i) =>
  isWord(tokens[i], "WITH") && isPunct(tokens[i + 1], "(") ? groupEnd(tokens, i + 1) : i;

const OPERATOR_PUNCT = ["+", "-", "*", "/", "%", "=", "<", ">", "!", "&", "|", "^", "~"];
const OPERATOR_WORDS = ["AND", "OR", "LIKE", "IN", "BETWEEN", "ESCAPE", "NOT"];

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
