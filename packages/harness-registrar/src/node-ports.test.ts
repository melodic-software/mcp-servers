import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { builtinDescriptors } from "./descriptor.ts";
import { nodeFsPort } from "./node-ports.ts";

it("nodeFsPort treats only a missing path as absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-ports-test-"));
  try {
    const file = join(root, "config.json");
    assert.equal(await nodeFsPort.readFile(file), undefined);
    assert.equal(await nodeFsPort.removePath(file), false);
    await nodeFsPort.writeFileAtomic(file, "{}");
    assert.equal(await nodeFsPort.readFile(file), "{}");
    await assert.rejects(nodeFsPort.readFile(root), { code: "EISDIR" });
    assert.equal(await nodeFsPort.removePath(file), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("nodeFsPort leaves no temporary file behind when the write fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "node-ports-test-"));
  try {
    const failing = (async function* () {
      yield "{";
      throw new Error("disk full");
    })();
    await assert.rejects(
      nodeFsPort.writeFileAtomic(join(root, "config.json"), failing as unknown as string),
      /disk full/,
    );
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("the miro descriptor describes both transports the same way", () => {
  const shared = {
    name: "miro",
    description: "Miro MCP server for boards, sticky notes, shapes, frames, connectors, and tags.",
    capabilities: { requiresInteractiveApproval: true, eagerContextWarning: true },
  };
  assert.deepEqual(builtinDescriptors.miro({ url: "https://mcp.example.com/mcp" }), {
    ...shared,
    transport: { kind: "http", url: "https://mcp.example.com/mcp" },
  });
  assert.deepEqual(builtinDescriptors.miro({ command: "node" }), {
    ...shared,
    transport: { kind: "stdio", command: "node", args: [] },
  });
});
