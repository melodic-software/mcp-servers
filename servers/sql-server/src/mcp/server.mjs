import { createInterface } from "node:readline";

import { CATALOG, OutcomeError } from "../kernel/policy/outcomes.mjs";
import { ToolInputError } from "../kernel/policy/refusals.mjs";
import { isPlainObject } from "../kernel/policy/values.mjs";
import { describeError } from "../kernel/session/session.mjs";

export const PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_VERSIONS = Object.freeze([PROTOCOL_VERSION]);

const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
const LEGACY_CAPABILITIES = Object.freeze({
  tools: Object.freeze({ listChanged: false }),
  resources: Object.freeze({}),
});
const CAPABILITIES = Object.freeze({
  ...LEGACY_CAPABILITIES,
  extensions: Object.freeze({ [SKILLS_EXTENSION]: Object.freeze({}) }),
});

export const CACHE_HINTS = Object.freeze({ ttlMs: 300_000, cacheScope: "public" });

const NO_SKILLS = Object.freeze({
  resources: Object.freeze([]),
  skills: Object.freeze([]),
  read: () => undefined,
  get: () => undefined,
});

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

const clientName = (info) =>
  isPlainObject(info) && typeof info.name === "string" && info.name !== "" ? info.name : undefined;

export const ERROR_CODES = Object.freeze({
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unsupportedProtocolVersion: -32022,
  resourceNotFound: -32002,
});

class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const isId = (value) => typeof value === "string" || Number.isInteger(value);
const isCancelledError = (error) => isPlainObject(error) && Boolean(error.cancelled);

function errorResponse(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function toolResult(data) {
  const text = data === undefined ? "null" : JSON.stringify(data);
  return {
    content: [{ type: "text", text }],
    isError: false,
  };
}

const withNotes = (data, notes) =>
  Object.keys(notes).length === 0 || !isPlainObject(data) ? data : { ...data, ...notes };

const toolError = (message, refusal) => ({
  content: [
    {
      type: "text",
      text: refusal === undefined ? message : `${message}\n${JSON.stringify(refusal)}`,
    },
  ],
  ...(refusal === undefined ? {} : { structuredContent: { ...refusal, message } }),
  isError: true,
});

const noop = () => {};

function parseModernMeta(params) {
  const meta = isPlainObject(params._meta) ? params._meta : {};
  const modern = Object.hasOwn(meta, META_VERSION);
  if (!modern) return { meta, modern: false };
  if (meta[META_VERSION] !== PROTOCOL_VERSION) {
    throw new RpcError(ERROR_CODES.unsupportedProtocolVersion, "Unsupported protocol version", {
      supported: SUPPORTED_VERSIONS,
      requested: meta[META_VERSION],
    });
  }
  if (!isPlainObject(meta[META_CAPABILITIES])) {
    throw new RpcError(ERROR_CODES.invalidParams, `_meta is missing ${META_CAPABILITIES}`);
  }
  return { meta, modern: true };
}

function validateEnvelope(message) {
  if (!isPlainObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return {
      response: errorResponse(
        isPlainObject(message) && isId(message.id) ? message.id : null,
        ERROR_CODES.invalidRequest,
        "Invalid Request",
      ),
    };
  }
  if (!Object.hasOwn(message, "id")) return { response: null };
  if (!isId(message.id)) {
    return {
      response: errorResponse(
        null,
        ERROR_CODES.invalidRequest,
        "Invalid Request: the id must be a string or an integer",
      ),
    };
  }
  const params = message.params ?? {};
  if (!isPlainObject(params)) {
    return {
      response: errorResponse(message.id, ERROR_CODES.invalidParams, "params must be an object"),
    };
  }
  return { id: message.id, method: message.method, params };
}

export function createServer({
  registry,
  state,
  serverInfo = { name: "sql-server", version: "0.0.0" },
  log = noop,
  clock,
  skills = NO_SKILLS,
  stats,
  fence,
}) {
  const generations = typeof state.current === "function" ? state : undefined;
  let initializedClient;

  function failure(name, error, notes) {
    const refused = (message, refusal) =>
      toolError(message, refusal === undefined ? undefined : { ...refusal, ...notes });
    if (error instanceof ToolInputError) {
      if (error.cause !== undefined) {
        log(
          `sql-server: event=policy-check-failed tool=${name} error=${describeError(error.cause)}`,
        );
      }
      return refused(error.message, error.refusal);
    }
    const message = `the ${name} call failed: ${error instanceof Error ? error.message : String(error)}`;
    if (error instanceof OutcomeError) return refused(message, error.refusal);
    const code = Object.hasOwn(CATALOG, error?.outcome) ? error.outcome : "internal";
    if (code === "internal") {
      log(`sql-server: event=internal-error tool=${name} error=${describeError(error)}`);
    }
    const environment =
      typeof error?.environment === "string" ? { environment: error.environment } : {};
    return refused(message, { code, ...environment, next: CATALOG[code] });
  }

  async function dispatchToolCall(params, { meta, modern, signal }) {
    const { name } = params;
    if (!registry.has(name)) {
      throw new RpcError(ERROR_CODES.invalidParams, `Unknown tool: ${String(name)}`);
    }
    const startedAt = clock?.monotonic();
    const served = generations === undefined ? state : generations.current();
    const notes = () => (generations === undefined ? {} : generations.notes());
    try {
      const client = modern ? clientName(meta[META_CLIENT_INFO]) : initializedClient;
      const record = stats === undefined ? undefined : (fields) => stats.record(fields);
      const data = await registry.call(served, name, params.arguments, {
        signal,
        startedAt,
        client,
        clock,
        stats: record,
        fence,
      });
      return toolResult(withNotes(data, notes()));
    } catch (error) {
      if (isCancelledError(error)) throw error;
      return failure(name, error, notes());
    }
  }

  function dispatchReadOnly(method, params, { modern, complete, cacheable }) {
    const modernOnly = () => {
      if (!modern) throw new RpcError(ERROR_CODES.methodNotFound, `Method not found: ${method}`);
    };
    switch (method) {
      case "server/discover":
        if (!modern) {
          throw new RpcError(ERROR_CODES.invalidParams, `_meta is missing ${META_VERSION}`);
        }
        return cacheable({ supportedVersions: SUPPORTED_VERSIONS, capabilities: CAPABILITIES });
      case "ping":
        return complete({});
      case "tools/list":
        return cacheable({ tools: registry.tools });
      case "resources/list":
        return cacheable({ resources: skills.resources });
      case "resources/templates/list":
        return cacheable({ resourceTemplates: [] });
      case "resources/read": {
        const contents = skills.read(params.uri);
        if (contents === undefined) {
          throw new RpcError(
            modern ? ERROR_CODES.invalidParams : ERROR_CODES.resourceNotFound,
            "Resource not found",
          );
        }
        return cacheable({ contents: [contents] });
      }
      case "skills/list":
        modernOnly();
        return cacheable({ skills: skills.skills });
      case "skills/get": {
        modernOnly();
        const skill = skills.get(params.uri);
        if (skill === undefined) throw new RpcError(ERROR_CODES.invalidParams, "Skill not found");
        return cacheable({ skill });
      }
      default:
        throw new RpcError(ERROR_CODES.methodNotFound, `Method not found: ${method}`);
    }
  }

  async function dispatch(method, params, { signal } = {}) {
    if (method === "initialize") {
      initializedClient = clientName(params.clientInfo);
      return {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: LEGACY_CAPABILITIES,
        serverInfo,
      };
    }
    const { meta, modern } = parseModernMeta(params);
    const complete = (result) =>
      modern
        ? { resultType: "complete", ...result, _meta: { [META_SERVER_INFO]: serverInfo } }
        : result;
    const cacheable = (result) => complete(modern ? { ...result, ...CACHE_HINTS } : result);
    if (method === "tools/call") {
      return complete(await dispatchToolCall(params, { meta, modern, signal }));
    }
    return dispatchReadOnly(method, params, { modern, complete, cacheable });
  }

  async function handle(message, context = {}) {
    const validated = validateEnvelope(message);
    if ("response" in validated) return validated.response;
    const { id, method, params } = validated;
    try {
      return { jsonrpc: "2.0", id, result: await dispatch(method, params, context) };
    } catch (error) {
      if (isCancelledError(error)) return null;
      if (error instanceof RpcError) {
        return errorResponse(id, error.code, error.message, error.data);
      }
      log(
        `sql-server: event=internal-error method=${JSON.stringify(method)} error=${describeError(error)}`,
      );
      return errorResponse(id, ERROR_CODES.internal, "Internal error");
    }
  }

  return { handle };
}

const EOF_GRACE_MS = 1_000;

const isCancel = (message) =>
  isPlainObject(message) &&
  message.method === "notifications/cancelled" &&
  !Object.hasOwn(message, "id");

const mapStrings = (value, redact) => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, redact));
  return isPlainObject(value)
    ? Object.fromEntries(
        Object.entries(value).map(([key, item]) => [key, mapStrings(item, redact)]),
      )
    : value;
};

function scrubStrings(value, redactor) {
  if (typeof value === "string") return redactor.redact(value);
  if (Array.isArray(value)) return value.map((item) => scrubStrings(item, redactor));
  if (!isPlainObject(value)) return value;
  const scrubbed = Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, scrubStrings(item, redactor)]),
  );
  const text = scrubbedResultText(value, scrubbed, redactor);
  return text === undefined
    ? scrubbed
    : { ...scrubbed, content: [{ ...scrubbed.content[0], text }, ...scrubbed.content.slice(1)] };
}

function scrubbedResultText(value, scrubbed, redactor) {
  const text = value.content?.[0]?.text;
  if (typeof text !== "string") return undefined;
  if (Object.is(value.isError, false) && !Object.hasOwn(value, "structuredContent")) {
    try {
      return JSON.stringify(mapStrings(JSON.parse(text), redactor.redactValues));
    } catch {
      return undefined;
    }
  }
  if (!Object.is(value.isError, true) || !isPlainObject(value.structuredContent)) return undefined;
  const { message, ...fields } = value.structuredContent;
  if (text !== `${message}\n${JSON.stringify(fields)}`) return undefined;
  const { message: scrubbedMessage, ...scrubbedFields } = scrubbed.structuredContent;
  return `${scrubbedMessage}\n${JSON.stringify(scrubbedFields)}`;
}

function handleCancelNotification(message, calls) {
  const requestId = isPlainObject(message.params) ? message.params.requestId : undefined;
  const call = isId(requestId) ? calls.get(requestId) : undefined;
  if (call !== undefined) {
    call.cancelled = true;
    call.controller.abort();
  }
}

function trackToolCall(message, calls) {
  if (
    !isPlainObject(message) ||
    message.method !== "tools/call" ||
    !isId(message.id) ||
    calls.has(message.id)
  ) {
    return undefined;
  }
  const call = { controller: new AbortController(), cancelled: false };
  calls.set(message.id, call);
  return call;
}

export function serveStdio(
  server,
  { input = process.stdin, output = process.stdout, redact, redactValues = redact } = {},
) {
  const redactor = { redact, redactValues };
  const write = (message) =>
    output.write(
      `${JSON.stringify(redact === undefined ? message : scrubStrings(message, redactor))}\n`,
    );
  const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
  output.on("error", () => lines.close());
  const inFlight = new Set();
  const calls = new Map();
  lines.on("line", (line) => {
    if (line.trim() === "") return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write(errorResponse(null, ERROR_CODES.parse, "Parse error"));
      return;
    }
    if (isCancel(message)) {
      handleCancelNotification(message, calls);
      return;
    }
    const call = trackToolCall(message, calls);
    const task = server
      .handle(message, { signal: call?.controller.signal })
      .then((response) => {
        if (response && !call?.cancelled && !output.destroyed) write(response);
      })
      .finally(() => {
        inFlight.delete(task);
        if (call !== undefined) calls.delete(message.id);
      });
    inFlight.add(task);
  });
  return new Promise((resolve) => {
    lines.once("close", () => {
      const grace = setTimeout(() => {
        for (const call of calls.values()) call.controller.abort();
      }, EOF_GRACE_MS);
      void Promise.allSettled([...inFlight]).then(() => {
        clearTimeout(grace);
        resolve();
      });
    });
  });
}
