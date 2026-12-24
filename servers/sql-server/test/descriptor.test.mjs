import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  createSqlServerDescriptor,
  DEFAULT_ENTRY_PATH,
  forwardedEnvMap,
} from "#src/descriptor.mjs";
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
      eagerContextWarning: true,
    });
  });

  it("sets requiresInteractiveApproval true for remote --write and false for localWriteOnly", () => {
    const remote = createSqlServerDescriptor({
      configPath: "/etc/sql-server/config.json",
      environments: ["prod"],
      writeEnabled: true,
      localWriteOnly: false,
    });
    assert.equal(remote.capabilities.requiresInteractiveApproval, true);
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
    assert.ok(local.transport.args.includes("--write"));
    assert.ok(local.transport.args.includes("--no-approval"));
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
