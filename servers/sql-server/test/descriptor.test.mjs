import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createRegistrar, USER_INTERACTION_META_KEY } from "@melodic-software/harness-registrar";

import {
  createSqlServerDescriptor,
  DEFAULT_ENTRY_PATH,
  forwardedEnvMap,
} from "#src/descriptor.mjs";
import { REQUIRES_USER_INTERACTION } from "#src/kernel/policy/tool-registry.mjs";
import { parseRegistrationArgs } from "#src/mcp/launch-args.mjs";

describe("createSqlServerDescriptor", () => {
  it("builds a read-only stdio descriptor with requiresInteractiveApproval false", () => {
    const descriptor = createSqlServerDescriptor({
      configPath: "/etc/sql-server/config.json",
      stateDir: "/var/state/sql-server-mcp",
      environments: ["alpha", "beta"],
      envNames: ["SQL_READER_USER", "SQL_READER_PASSWORD"],
    });
    assert.equal(descriptor.name, "sql-server");
    assert.equal(descriptor.transport.kind, "stdio");
    assert.equal(descriptor.transport.command, process.execPath);
    assert.equal(descriptor.transport.args[0], DEFAULT_ENTRY_PATH);
    assert.deepEqual(parseRegistrationArgs(descriptor.transport.args.slice(1)), {
      configPath: "/etc/sql-server/config.json",
      stateDir: "/var/state/sql-server-mcp",
      environments: ["alpha", "beta"],
      write: false,
    });
    assert.deepEqual(descriptor.transport.env, {
      SQL_READER_USER: `\${SQL_READER_USER}`,
      SQL_READER_PASSWORD: `\${SQL_READER_PASSWORD}`,
    });
    assert.deepEqual(descriptor.capabilities, {
      requiresInteractiveApproval: false,
      emitsUserInteractionMeta: true,
      eagerContextWarning: true,
    });
  });

  it("sets requiresInteractiveApproval true for remote --write and false for localWriteOnly", () => {
    const remote = createSqlServerDescriptor({
      command: process.execPath,
      entryPath: DEFAULT_ENTRY_PATH,
      configPath: "/etc/sql-server/config.json",
      environments: ["prod"],
      writeEnabled: true,
      localWriteOnly: false,
    });
    assert.equal(remote.capabilities.requiresInteractiveApproval, true);
    assert.equal(remote.capabilities.emitsUserInteractionMeta, true);
    assert.ok(remote.transport.args.includes("--write"));
    assert.equal(remote.transport.args.includes("--no-approval"), false);

    const local = createSqlServerDescriptor({
      configPath: "/etc/sql-server/config.json",
      environments: ["dev"],
      writeEnabled: true,
      localWriteOnly: true,
      approvalOptOut: true,
    });
    assert.equal(local.capabilities.requiresInteractiveApproval, false);
    assert.equal(local.capabilities.emitsUserInteractionMeta, false);
    assert.ok(local.transport.args.includes("--write"));
    assert.ok(local.transport.args.includes("--no-approval"));
  });

  const remoteWrite = {
    configPath: "/etc/sql-server/config.json",
    environments: ["prod"],
    writeEnabled: true,
  };

  for (const [key, launch] of [
    ["default launch", {}],
    ["custom command", { command: "custom-cmd" }],
    ["custom entryPath", { entryPath: "/custom/main.mjs" }],
  ]) {
    it(`rejects an approval exemption for remote writes with the ${key}`, () => {
      assert.throws(
        () =>
          createSqlServerDescriptor({
            ...remoteWrite,
            ...launch,
            requiresInteractiveApproval: false,
          }),
        TypeError,
      );
    });

    it(`rejects a metadata claim with approval opted out for the ${key}`, () => {
      assert.throws(
        () =>
          createSqlServerDescriptor({
            ...remoteWrite,
            ...launch,
            localWriteOnly: true,
            approvalOptOut: true,
            emitsUserInteractionMeta: true,
          }),
        TypeError,
      );
    });
  }

  it("honors explicit capability overrides on the default launch", () => {
    const { capabilities } = createSqlServerDescriptor({
      ...remoteWrite,
      localWriteOnly: true,
      requiresInteractiveApproval: true,
      emitsUserInteractionMeta: false,
    });
    assert.equal(capabilities.requiresInteractiveApproval, true);
    assert.equal(capabilities.emitsUserInteractionMeta, false);
  });

  for (const [key, launch] of [
    ["command", { command: "custom-cmd" }],
    ["entryPath", { entryPath: "/custom/main.mjs" }],
  ]) {
    it(`requires metadata attestation for remote writes with a custom ${key}`, async () => {
      const options = { ...remoteWrite, ...launch };
      const descriptor = createSqlServerDescriptor(options);
      assert.equal(descriptor.capabilities.requiresInteractiveApproval, true);
      const registrar = createRegistrar({
        exec: { exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      });
      await assert.rejects(registrar.apply("claude-code", descriptor), {
        code: "UNVERIFIED_WRITE_SERVER",
      });
      assert.equal(Object.hasOwn(descriptor.capabilities, "emitsUserInteractionMeta"), false);
      const optedOut = createSqlServerDescriptor({ ...options, approvalOptOut: true });
      assert.equal(optedOut.capabilities.emitsUserInteractionMeta, false);
      const attested = createSqlServerDescriptor({ ...options, emitsUserInteractionMeta: true });
      assert.equal((await registrar.apply("claude-code", attested)).applied, true);
      await assert.rejects(registrar.apply("codex", attested), {
        code: "UNVERIFIED_WRITE_HARNESS",
      });
    });

    it(`keeps approval undeclared for local writes with opt-out and a custom ${key}`, () => {
      const { capabilities } = createSqlServerDescriptor({
        ...remoteWrite,
        ...launch,
        localWriteOnly: true,
        approvalOptOut: true,
      });
      assert.equal(Object.hasOwn(capabilities, "requiresInteractiveApproval"), false);
      assert.equal(capabilities.emitsUserInteractionMeta, false);
    });
  }

  it("tracks approval metadata emission independently of the remote write requirement", () => {
    assert.equal(REQUIRES_USER_INTERACTION, USER_INTERACTION_META_KEY);
    const options = {
      configPath: "/etc/sql-server/config.json",
      environments: ["dev"],
      writeEnabled: true,
      localWriteOnly: true,
    };
    const approved = createSqlServerDescriptor(options);
    const optedOut = createSqlServerDescriptor({ ...options, approvalOptOut: true });
    assert.equal(approved.capabilities.emitsUserInteractionMeta, true);
    assert.equal(optedOut.capabilities.emitsUserInteractionMeta, false);
  });

  it("refuses remote writes with approval opted out even on Claude Code", async () => {
    const descriptor = createSqlServerDescriptor({
      configPath: "/etc/sql-server/config.json",
      environments: ["prod"],
      writeEnabled: true,
      approvalOptOut: true,
    });
    const registrar = createRegistrar({
      exec: { exec: () => assert.fail("unexpected registration") },
    });
    await assert.rejects(registrar.apply("claude-code", descriptor), {
      code: "UNVERIFIED_WRITE_SERVER",
    });
  });

  it("validates required fields and absolute state/project directories", () => {
    assert.throws(
      () => createSqlServerDescriptor({ configPath: "", environments: ["a"] }),
      TypeError,
    );
    assert.throws(
      () => createSqlServerDescriptor({ configPath: "/etc/c.json", environments: [] }),
      TypeError,
    );
    assert.throws(
      () =>
        createSqlServerDescriptor({
          configPath: "/etc/c.json",
          environments: ["a"],
          stateDir: "relative/state",
        }),
      TypeError,
    );
    assert.throws(
      () =>
        createSqlServerDescriptor({
          configPath: "/etc/c.json",
          environments: ["a"],
          projectDir: "relative/proj",
        }),
      TypeError,
    );
    assert.throws(
      () =>
        createSqlServerDescriptor({
          configPath: "/etc/c.json",
          environments: ["a"],
          writeEnabled: false,
          approvalOptOut: true,
        }),
      TypeError,
    );
    assert.equal(forwardedEnvMap([]), undefined);
  });
});
