import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { DEFAULT_ENTRY_PATH } from "#src/descriptor.mjs";
import { parseRegistrationArgs } from "#src/mcp/launch-args.mjs";

import {
  formatRegistrationPlan,
  printedCommands,
  registrationDescriptor,
} from "../../skills/setup/scripts/launch-command.mjs";

const stateDir = mkdtempSync(join(tmpdir(), "sql-server-setup-launch-"));
after(() => rmSync(stateDir, { recursive: true, force: true }));

const nodePath = process.execPath;
const configPath = join(stateDir, "sql-server.json");
const base = {
  envNames: ["SQL_READER_USER", "SQL_READER_PASSWORD"],
  nodePath,
  entryPath: DEFAULT_ENTRY_PATH,
  configPath,
  stateDir,
  environments: ["alpha", "beta"],
  write: false,
};

const descriptorOf = (overrides = {}) => {
  const result = registrationDescriptor({ ...base, ...overrides });
  assert.equal(result.ok, true, result.reason);
  return result.descriptor;
};

describe("registrationDescriptor builds the canonical sql-server descriptor", () => {
  it("builds a stdio descriptor with forwarded env references and round-trips through parseRegistrationArgs", () => {
    for (const [write, localWriteOnly, approvalOptOut] of [
      [false, false, false],
      [true, false, false],
      [true, true, false],
      [true, true, true],
    ]) {
      const descriptor = descriptorOf({ write, localWriteOnly, approvalOptOut });
      assert.equal(descriptor.name, "sql-server");
      assert.equal(descriptor.transport.command, nodePath);
      assert.equal(descriptor.transport.args[0], DEFAULT_ENTRY_PATH);
      assert.deepEqual(parseRegistrationArgs(descriptor.transport.args.slice(1)), {
        configPath,
        stateDir,
        environments: ["alpha", "beta"],
        write,
        ...(approvalOptOut ? { approvalOptOut: true } : {}),
      });
      assert.equal(descriptor.capabilities.requiresInteractiveApproval, write && !localWriteOnly);
    }
  });

  it("uses custom registration name and omits env when envNames is empty", () => {
    const descriptor = descriptorOf({ name: "db-tools", envNames: [] });
    assert.equal(descriptor.name, "db-tools");
    assert.equal(descriptor.transport.env, undefined);
  });

  it("refuses --no-approval without --write", () => {
    const result = registrationDescriptor({ ...base, approvalOptOut: true });
    assert.equal(result.ok, false);
    assert.match(result.reason, /--no-approval needs --write/);
  });

  for (const [label, overrides, named] of [
    ["an env name with a hyphen", { envNames: ["SQL-READER"] }, /SQL-READER/],
    ["an env name starting with a digit", { envNames: ["1PASSWORD"] }, /1PASSWORD/],
    ["an env name holding =", { envNames: ["A=B"] }, /A=B/],
    ["no environments", { environments: [] }, /environment/],
    ["a duplicate environment", { environments: ["alpha", "alpha"] }, /alpha/],
    ["an empty environment", { environments: [""] }, /environment/],
    ["an empty registration name", { name: "" }, /name/],
    ["a registration name starting with -", { name: "-x" }, /-x/],
    ["a relative node path", { nodePath: "node" }, /nodePath/],
    ["a relative entry path", { entryPath: "src/main.mjs" }, /entryPath/],
    ["a relative config path", { configPath: "sql-server.json" }, /configPath/],
    ["a relative state dir", { stateDir: "state" }, /stateDir/],
    [
      "a typographic apostrophe in name",
      { name: "x’;calc;’" },
      /control character or a quote look-alike/,
    ],
    [
      "a control character in configPath",
      { configPath: join(stateDir, "cfg\u0007.json") },
      /control character/,
    ],
  ]) {
    it(`refuses ${label}`, () => {
      const result = registrationDescriptor({ ...base, ...overrides });
      assert.equal(result.ok, false);
      assert.equal(result.descriptor, undefined);
      assert.match(result.reason, named);
    });
  }
});

describe("printedCommands and formatRegistrationPlan", () => {
  const args = [
    "mcp",
    "add",
    "--transport",
    "stdio",
    "--scope",
    "user",
    "sql-server",
    "-e",
    `A=\${A}`,
    "--",
    "/usr/bin/node",
    "/opt/sql-server/src/main.mjs",
    "--config",
    "/etc/sql.json",
    "--environment",
    "alpha",
  ];

  it("prints one bash and one powershell command with safe quoting", () => {
    const [bash, powershell] = printedCommands("claude", args, { platform: "linux" });
    assert.equal(bash.shell, "bash");
    assert.equal(powershell.shell, "powershell");
    assert.ok(bash.text.includes(`'A=\${A}'`), bash.text);
    assert.ok(powershell.text.includes(`'A=\${A}'`), powershell.text);
  });

  it("doubles every apostrophe form PowerShell reads as a single quote", () => {
    const [bash, powershell] = printedCommands("claude", ["mcp", "get", "x’;calc;’"], {
      platform: "linux",
    });
    assert.equal(powershell.text, "claude mcp get 'x’’;calc;’’'");
    assert.equal(bash.text, "claude mcp get 'x’;calc;’'");
  });

  it("prints Windows paths with forward slashes in bash and includes MSYS_NO_PATHCONV note", () => {
    const winArgs = [
      "mcp",
      "add",
      "sql-server",
      "--",
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\srv\\sql-server\\src\\main.mjs",
    ];
    const [bash, powershell] = printedCommands("claude", winArgs, { platform: "win32" });
    assert.ok(bash.text.includes("'C:/Program Files/nodejs/node.exe'"), bash.text);
    assert.match(bash.note, /MSYS_NO_PATHCONV=1/);
    assert.equal(powershell.note, undefined);
  });

  it("formats blocked plans, warnings, notes, commands, and file writes", () => {
    const rendered = formatRegistrationPlan(
      {
        harness: "codex",
        serverName: "sql-server",
        blockedReason: "requires interactive approval",
        actions: [{ kind: "command", command: "codex", args: ["mcp", "add", "sql-server"] }],
        warnings: ["warn one"],
        notes: ["note one"],
      },
      { platform: "linux" },
    );
    assert.match(rendered, /^# Plan \(codex: sql-server\)/m);
    assert.match(rendered, /^BLOCKED: requires interactive approval$/m);
    assert.match(rendered, /^bash: codex mcp add sql-server$/m);
    assert.match(rendered, /^WARNING: warn one$/m);
    assert.match(rendered, /^NOTE: note one$/m);
  });

  it("formats each kind of action and trims the content of files and printed text", () => {
    assert.equal(
      formatRegistrationPlan(
        {
          harness: "json",
          serverName: "lab",
          actions: [
            { kind: "write-file", path: "/a.json", content: "{}\n\n" },
            { kind: "remove-path", path: "/b.json" },
            { kind: "print", content: "paste this\n" },
            { kind: "command", command: "C:\\cli.exe", args: ["add"] },
          ],
          warnings: [],
          notes: [],
        },
        { platform: "win32" },
      ),
      [
        "# Plan (json: lab)",
        "WRITE /a.json\n{}",
        "REMOVE /b.json",
        "paste this",
        "bash: C:/cli.exe add",
        "  (In Git Bash, prefix the command with MSYS_NO_PATHCONV=1 if an argument still reaches the CLI converted)",
        "powershell: 'C:\\cli.exe' add",
        "",
      ].join("\n"),
    );
  });
});
