import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { DEFAULT_ENTRY_PATH } from "#src/descriptor.mjs";

import {
  printedCommands,
  registrationDescriptor,
} from "../../skills/setup/scripts/launch-command.mjs";

const root = mkdtempSync(join(tmpdir(), "sql-server-setup-hardening-"));
after(() => rmSync(root, { recursive: true, force: true }));

describe("registrationDescriptor refuses control characters and PowerShell quote lookalike characters", () => {
  const base = {
    nodePath: process.execPath,
    entryPath: DEFAULT_ENTRY_PATH,
    configPath: join(root, "sql-server.json"),
    stateDir: root,
    environments: ["alpha"],
  };

  for (const [label, overrides] of [
    ["a registration name holding a typographic apostrophe", { name: "x’;calc;’" }],
    ["an environment holding a typographic apostrophe", { environments: ["x’;calc;’"] }],
    ["a registration name holding a control character", { name: "a\tb" }],
    ["a config path holding a control character", { configPath: join(root, "cfg\u0007.json") }],
    ["a state dir holding a C1 control character", { stateDir: join(root, "d\u0085") }],
  ]) {
    it(`refuses ${label}`, () => {
      const result = registrationDescriptor({ ...base, ...overrides });
      assert.equal(result.ok, false);
      assert.match(result.reason, /control character or a quote look-alike/);
    });
  }

  it("accepts a config path and state dir holding non-ASCII letters", () => {
    const result = registrationDescriptor({
      ...base,
      configPath: join(root, "café.json"),
      stateDir: join(root, "données"),
    });
    assert.equal(result.ok, true, result.reason);
    assert.ok(result.descriptor.transport.args.includes(join(root, "café.json")));
  });

  it("doubles every apostrophe form PowerShell reads as a single quote", () => {
    const [, every] = printedCommands("claude", ["a'b‘c’d‚e‛f"], { platform: "linux" });
    assert.equal(every.text, "claude 'a''b‘‘c’’d‚‚e‛‛f'");
  });
});
