export interface ConsoleEventTarget {
  readonly repository: string;
  readonly kind: "issue" | "pr" | "run";
  readonly id: number;
}

const KIND_SPECIFIC_ID_KEYS: Readonly<Record<"issue" | "pr" | "run", readonly string[]>> =
  Object.freeze({
    issue: ["issueNumber"],
    pr: ["prNumber", "pullNumber"],
    run: ["runId", "workflowRunId"],
  });

const KIND_ALIASES: Readonly<Record<"issue" | "pr" | "run", ReadonlySet<string>>> = Object.freeze({
  issue: new Set(["issue"]),
  pr: new Set(["pr", "pull_request", "pull-request"]),
  run: new Set(["run", "workflow_run", "workflow-run"]),
});

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function extractNumericId(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return undefined;
}

function resolveRecordKind(record: Record<string, unknown>): string {
  return (asString(record.targetKind) || asString(record.entityKind) || asString(record.kind) || "")
    .trim()
    .toLowerCase();
}

function recordMatchesTarget(
  record: Record<string, unknown>,
  target: ConsoleEventTarget,
  inheritedRepo: string,
): boolean {
  const localRepo = asString(record.repository).toLowerCase();
  const effectiveRepo = localRepo || inheritedRepo;
  if (effectiveRepo !== target.repository.toLowerCase()) return false;

  for (const key of KIND_SPECIFIC_ID_KEYS[target.kind]) {
    if (extractNumericId(record[key]) === target.id) return true;
  }

  const recordKind = resolveRecordKind(record);
  if (KIND_ALIASES[target.kind].has(recordKind)) {
    return (
      extractNumericId(record.id) === target.id ||
      extractNumericId(record.entityId) === target.id ||
      extractNumericId(record.targetNumber) === target.id
    );
  }
  return false;
}

function matchesConsoleEvent(payload: unknown, target: ConsoleEventTarget): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const record = payload as Record<string, unknown>;
  const outerRepo = asString(record.repository).toLowerCase();
  if (outerRepo !== "" && outerRepo !== target.repository.toLowerCase()) return false;
  if (recordMatchesTarget(record, target, outerRepo)) return true;

  for (const nested of [record.data, record.target]) {
    if (
      typeof nested === "object" &&
      nested !== null &&
      recordMatchesTarget(nested as Record<string, unknown>, target, outerRepo)
    ) {
      return true;
    }
  }
  return false;
}

function parseJsonSafe(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractMatchingSseData(
  buffer: string,
  target: ConsoleEventTarget,
): { readonly matched: unknown | undefined; readonly remaining: string } {
  const lines = buffer.split(/\r?\n/);
  const remaining = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const raw = line.slice(5).trim();
    if (raw === "") continue;
    const decoded = parseJsonSafe(raw);
    if (decoded !== undefined && matchesConsoleEvent(decoded, target)) {
      return { matched: decoded, remaining };
    }
  }
  return { matched: undefined, remaining };
}

export async function readFirstMatchingSseEvent(
  body: ReadableStream<Uint8Array>,
  target: ConsoleEventTarget,
): Promise<unknown | undefined> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return undefined;
      buffer += decoder.decode(chunk.value, { stream: true });
      const parsed = extractMatchingSseData(buffer, target);
      buffer = parsed.remaining;
      if (parsed.matched !== undefined) return parsed.matched;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
