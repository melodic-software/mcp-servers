import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";

import { createRegistrar, runCli } from "@melodic-software/harness-registrar";

for (const [path, server, harnesses] of [
  ["README.md", "miro", ["claude-code", "antigravity"]],
  [
    "servers/miro/README.md",
    "miro",
    ["claude-code", "claude-code", "codex", "antigravity", "json"],
  ],
  ["servers/cloud-delegate/README.md", "cloud-delegate", ["antigravity", "claude-code", "codex"]],
  ["servers/host-inspect/README.md", "host-inspect", ["antigravity"]],
]) {
  it(`dry-runs the ${server} registration examples in ${path}`, async () => {
    const markdown = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    const launcher = "node packages/harness-registrar/dist/bin.js";
    const examples = markdown
      .replaceAll(/\\\r?\n[ \t]*/g, "")
      .split("\n")
      .filter(
        (line) => line.startsWith(`${launcher} register `) && line.includes(`--name ${server} `),
      );
    assert.equal(examples.length, harnesses.length);
    for (const [index, example] of examples.entries()) {
      const args = example
        .slice(launcher.length)
        .match(/"[^"]*"|\S+/g)
        .map((arg) => arg.replaceAll('"', ""));
      if (!args.includes("--dry-run")) args.splice(1, 0, "--dry-run");
      const stdout = [];
      const stderr = [];
      const code = await runCli(args, {
        registrar: createRegistrar({
          exec: { exec: () => assert.fail("unexpected registration") },
        }),
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
      });
      assert.equal(code, 0, [...stderr, ...stdout].join(""));
      assert.deepEqual(stderr, []);
      const plan = stdout.join("");
      const harness = harnesses[index];
      assert.ok(plan.startsWith(`# Plan (${harness}: ${server})`));
      assert.ok(plan.includes(`servers/${server}/dist/index.js`));
      if (harness === "claude-code") {
        assert.match(plan, /\$ claude mcp add/);
        assert.match(plan, /WARNING: .*attested via --emits-user-interaction-meta/);
        assert.doesNotMatch(plan, /Unsafe override/);
      }
    }
  });
}
