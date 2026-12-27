import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";

import { RegistrarError } from "./descriptor.ts";
import { createNodeExecPort, nodeExecPort, nodeFsPort } from "./node-ports.ts";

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

it("nodeExecPort enforces configurable timeoutMs and resolves normal exit codes", async () => {
  const ok = await nodeExecPort.exec(process.execPath, ["-e", "process.stdout.write('ok')"]);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.stdout, "ok");

  const nonZero = await nodeExecPort.exec(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(nonZero.exitCode, 3);

  const shortTimeoutPort = createNodeExecPort(100);
  await assert.rejects(
    () => shortTimeoutPort.exec(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"]),
    (error: unknown) =>
      error instanceof RegistrarError &&
      error.code === "COMMAND_FAILED" &&
      /timed out after 100ms/i.test(error.message) &&
      /check existing registrations before retrying/i.test(error.message),
  );
});
