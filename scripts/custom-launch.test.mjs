import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createRegistrar } from "@melodic-software/harness-registrar";

import { createCloudDelegateDescriptor } from "../servers/cloud-delegate/src/server.ts";
import { createHostInspectDescriptor } from "../servers/host-inspect/src/server.ts";
import { createMiroDescriptor } from "../servers/miro/src/server.ts";
import { createSqlServerDescriptor } from "../servers/sql-server/src/descriptor.mjs";

const registrar = createRegistrar({
  exec: { exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
});

const command = { command: "custom-cmd" };
const args = { args: ["custom-arg"] };
const sql = { configPath: "/etc/sql-server/config.json", environments: ["dev"] };
const local = { ...sql, writeEnabled: true, localWriteOnly: true };
const entryPath = { entryPath: "/custom/main.mjs" };

for (const [server, create] of [
  ["cloud-delegate", createCloudDelegateDescriptor],
  ["host-inspect", createHostInspectDescriptor],
  ["miro", createMiroDescriptor],
  ["sql-server", () => createSqlServerDescriptor(sql)],
]) {
  it(`starts ${server} from this checkout by default`, () => {
    const manifestUrl = new URL(`../servers/${server}/package.json`, import.meta.url);
    const { bin } = JSON.parse(readFileSync(manifestUrl, "utf8"));
    const { transport } = create();
    assert.equal(transport.command, process.execPath);
    assert.equal(transport.args[0], fileURLToPath(new URL(bin[`${server}-mcp`], manifestUrl)));
  });
}

for (const [name, create, options] of [
  ["cloud-delegate custom command", createCloudDelegateDescriptor, command],
  ["cloud-delegate custom args", createCloudDelegateDescriptor, args],
  ["host-inspect custom command", createHostInspectDescriptor, command],
  ["host-inspect custom args", createHostInspectDescriptor, args],
  ["sql-server read-only custom command", createSqlServerDescriptor, { ...sql, ...command }],
  ["sql-server read-only custom entryPath", createSqlServerDescriptor, { ...sql, ...entryPath }],
  ["sql-server local writes custom command", createSqlServerDescriptor, { ...local, ...command }],
  [
    "sql-server local writes custom entryPath",
    createSqlServerDescriptor,
    { ...local, ...entryPath },
  ],
]) {
  describe(name, () => {
    it("leaves both approval capabilities undeclared", () => {
      const { capabilities } = create(options);
      assert.equal(Object.hasOwn(capabilities, "requiresInteractiveApproval"), false);
      assert.equal(Object.hasOwn(capabilities, "emitsUserInteractionMeta"), false);
    });

    for (const [harness, code] of [
      ["codex", "UNVERIFIED_WRITE_HARNESS"],
      ["claude-code", "UNVERIFIED_WRITE_SERVER"],
    ]) {
      it(`refuses registration on ${harness} with ${code} unless overridden`, async () => {
        const descriptor = create(options);
        await assert.rejects(registrar.apply(harness, descriptor), { code });
        const result = await registrar.apply(harness, descriptor, {
          unsafeAllowUnverifiedWrite: true,
        });
        assert.equal(result.applied, true);
        assert.match(result.plan.warnings.join("\n"), /Unsafe override/);
      });

      it(`allows an explicit approval exemption on ${harness}`, async () => {
        const descriptor = create({ ...options, requiresInteractiveApproval: false });
        assert.equal(descriptor.capabilities.requiresInteractiveApproval, false);
        assert.equal((await registrar.apply(harness, descriptor)).applied, true);
      });
    }

    it("accepts metadata attestation only on a verified harness", async () => {
      const descriptor = create({ ...options, emitsUserInteractionMeta: true });
      assert.equal((await registrar.apply("claude-code", descriptor)).applied, true);
      await assert.rejects(registrar.apply("codex", descriptor), {
        code: "UNVERIFIED_WRITE_HARNESS",
      });
      assert.equal(Object.hasOwn(descriptor.capabilities, "requiresInteractiveApproval"), false);
      assert.equal(descriptor.capabilities.emitsUserInteractionMeta, true);
    });

    it("preserves explicit approval and negative metadata attestations", () => {
      const { capabilities } = create({
        ...options,
        requiresInteractiveApproval: true,
        emitsUserInteractionMeta: false,
      });
      assert.equal(capabilities.requiresInteractiveApproval, true);
      assert.equal(capabilities.emitsUserInteractionMeta, false);
    });
  });
}
