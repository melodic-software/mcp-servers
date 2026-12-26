import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { DiagnosticPayload } from "./errors.ts";

export function jsonResponse(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
  };
}

export function errorResponse(payload: string | DiagnosticPayload): CallToolResult {
  return {
    content: [
      { type: "text", text: typeof payload === "string" ? payload : JSON.stringify(payload) },
    ],
    isError: true,
  };
}
