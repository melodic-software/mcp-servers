import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { serverProcess } from "../scripts/measure-read-safety-topology.mjs";

const script = fileURLToPath(new URL("../scripts/measure-read-safety.mjs", import.meta.url));
const START =
  "<!-- BEGIN GENERATED: measure-read-safety-results. Run node servers/sql-server/scripts/measure-read-safety.mjs -->";
const END = "<!-- END GENERATED: measure-read-safety-results -->";

const runScript = (...args) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: "" } });

function runOn(t, text) {
  const dir = mkdtempSync(join(tmpdir(), "sql-server-measure-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, "doc.md");
  writeFileSync(target, text);
  return runScript("--doc", target);
}

describe("scripts/measure-read-safety.mjs", () => {
  it("refuses a doc without the results markers before it starts any container", (t) => {
    const run = runOn(t, "# no markers\n");
    assert.equal(run.status, 1);
    assert.match(run.stderr, /has no results markers/);
    assert.doesNotMatch(run.stderr, /starting sql-server-measure-/);
  });

  it("refuses a doc carrying the retired start/end markers, naming them and the two expected lines", (t) => {
    const run = runOn(
      t,
      "# old\n<!-- measure-read-safety:results:start -->\n<!-- measure-read-safety:results:end -->\n",
    );
    assert.equal(run.status, 1);
    assert.doesNotMatch(run.stderr, /has no results markers/);
    assert.match(
      run.stderr,
      /carries the retired results markers <!-- measure-read-safety:results:start -->/,
    );
    assert.ok(run.stderr.includes(`replace them with ${START} and ${END}`), run.stderr);
    assert.doesNotMatch(run.stderr, /starting sql-server-measure-/);
  });

  it("S137 refuses a run without --old-ref, or with a ref that is not a plain name, before it starts any container", () => {
    for (const extra of [[], ["--old-ref=-x"], ["--old-ref", "a b"]]) {
      const run = runScript(...extra);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /--old-ref is required/);
      assert.doesNotMatch(run.stderr, /starting sql-server-measure-/);
    }
  });

  it("shows what a failing npm step printed to stdout while preparing the old commit", (t) => {
    const bin = mkdtempSync(join(tmpdir(), "sql-server-measure-test-"));
    t.after(() => rmSync(bin, { recursive: true, force: true }));
    const diagnostic = "src/a.ts(1,1): error TS2322: planted";
    const [name, text] =
      process.platform === "win32"
        ? ["npm.cmd", `@echo ${diagnostic}\r\n@exit /b 2\r\n`]
        : ["npm", `#!/bin/sh\necho '${diagnostic}'\nexit 2\n`];
    writeFileSync(join(bin, name), text, { mode: 0o755 });
    const run = spawnSync(process.execPath, [script, "--old-ref", "HEAD"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /Command failed: npm ci/);
    assert.ok(run.stderr.includes(diagnostic), run.stderr);
    assert.equal(run.stdout, "");
  });

  it("fails a measured server that exits before it answers", { timeout: 30_000 }, async () => {
    const children = [];
    const config = join(tmpdir(), "no-such-config.json");
    const measured = serverProcess({ config, reader: "r", calls: 1, sql: "SELECT 1", children });
    children[0].kill();
    await assert.rejects(measured, /the server exited before it answered/);
  });

  it("refuses a --runs value that is not a whole number of at least 1 before it starts any container", () => {
    for (const runs of ["0", "1.5", "x"]) {
      const run = runScript("--runs", runs);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /--runs takes a whole number of at least 1/);
      assert.doesNotMatch(run.stderr, /starting sql-server-measure-/);
    }
  });
});
