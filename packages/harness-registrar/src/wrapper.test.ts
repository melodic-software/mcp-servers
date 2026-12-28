import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createHttpDescriptor, createStdioDescriptor, RegistrarError } from "./descriptor.ts";
import { composeWrapper } from "./wrapper.ts";

describe("composeWrapper", () => {
  const capabilities = { requiresInteractiveApproval: false };
  const demo = createStdioDescriptor({
    name: "demo",
    command: "node",
    args: ["server.js"],
    capabilities,
  });

  it("returns transport unchanged when wrapper is omitted or empty", () => {
    assert.deepEqual(composeWrapper(demo.transport), demo.transport);
    assert.deepEqual(composeWrapper(demo.transport, []), demo.transport);
  });

  it("prepends an arbitrary command wrapper onto stdio transports and preserves env", () => {
    const descriptor = createStdioDescriptor({
      name: "demo",
      command: "node",
      args: ["server.js", "--flag"],
      env: { LOG_LEVEL: "info" },
      capabilities,
    });
    const wrapped = composeWrapper(descriptor.transport, ["env-inject", "--profile", "dev", "--"]);
    assert.deepEqual(wrapped, {
      kind: "stdio",
      command: "env-inject",
      args: ["--profile", "dev", "--", "node", "server.js", "--flag"],
      env: { LOG_LEVEL: "info" },
    });
  });

  it("preserves empty and whitespace-containing wrapper arguments verbatim", () => {
    const wrapped = composeWrapper(demo.transport, [
      "env-inject",
      "--profile",
      "",
      " spaced value ",
    ]);
    assert.deepEqual(wrapped, {
      kind: "stdio",
      command: "env-inject",
      args: ["--profile", "", " spaced value ", "node", "server.js"],
    });
  });

  it("refuses an empty wrapper executable name", () => {
    assert.throws(
      () => composeWrapper(demo.transport, ["   ", "--flag"]),
      (error: unknown) => error instanceof RegistrarError && error.code === "INVALID_OPTIONS",
    );
  });

  it("refuses applying a command wrapper to an HTTP transport", () => {
    const descriptor = createHttpDescriptor({
      name: "remote",
      url: "https://mcp.example.com/mcp",
      capabilities,
    });
    assert.throws(
      () => composeWrapper(descriptor.transport, ["env-inject", "--"]),
      (error: unknown) =>
        error instanceof RegistrarError && error.code === "WRAPPER_UNSUPPORTED_FOR_HTTP",
    );
  });
});
