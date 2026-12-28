import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
import { describe, it } from "node:test";
import { inflateRawSync } from "node:zlib";

import type { TargetConfig } from "./config.ts";
import type { ExecPort, ExecResult } from "./exec.ts";
import { probeHostHealth } from "./probes/health.ts";
import { probeHostHygiene } from "./probes/hygiene.ts";
import {
  buildJournalctlRecentErrorArgs,
  buildPosixHygieneCommand,
  buildSystemdFailedUnitsArgs,
  DEFAULT_SYSTEMD_UNIT_TYPES,
  type SystemdUnitType,
} from "./probes/hygiene-scripts.ts";
import { probeActiveProcesses } from "./probes/processes.ts";
import { probeGitWorkspaces } from "./probes/workspaces.ts";

const POWERSHELL_BASE_PREFIX = "powershell -NoProfile -NonInteractive -InputFormat None ";
const POWERSHELL_ENCODED_PREFIX = `${POWERSHELL_BASE_PREFIX}-EncodedCommand `;
const POWERSHELL_COMPRESSED_PREFIX = `${POWERSHELL_BASE_PREFIX}-Command "& ([scriptblock]::Create(`;

function sshTarget(os: TargetConfig["os"]): TargetConfig {
  return {
    name: "remote",
    label: "Remote",
    transport: "ssh",
    sshHost: "remote-host",
    sshCommand: "ssh",
    os,
    reposRoot: "/srv/it's",
    worktreeRoots: [],
    timeoutMs: 5000,
  };
}

function recordingExec(overrides: Partial<ExecResult> = {}) {
  const calls: string[][] = [];
  const exec: ExecPort = {
    async execFile(file, args) {
      calls.push([file, ...args]);
      return { stdout: "", stderr: "", exitCode: 0, timedOut: false, ...overrides };
    },
  };
  return { exec, calls, lastArg: () => calls.at(-1)?.at(-1) ?? "" };
}

function decodePowerShell(command: string): string {
  if (command.startsWith(POWERSHELL_ENCODED_PREFIX)) {
    return Buffer.from(command.slice(POWERSHELL_ENCODED_PREFIX.length), "base64").toString(
      "utf16le",
    );
  }
  assert.ok(command.startsWith(POWERSHELL_COMPRESSED_PREFIX));
  const compressed = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(command);
  assert.ok(compressed?.[1] !== undefined);
  return inflateRawSync(Buffer.from(compressed[1], "base64")).toString("utf8");
}

describe("probe commands", () => {
  it("sends every Windows script through the same PowerShell invocation", async () => {
    const target = sshTarget("windows");
    const { exec, lastArg } = recordingExec();

    await probeHostHealth(target, { exec });
    assert.ok(decodePowerShell(lastArg()).includes("Win32_OperatingSystem"));
    await probeActiveProcesses(target, { exec });
    assert.ok(decodePowerShell(lastArg()).includes("Get-Process"));
    await probeGitWorkspaces(target, { exec });
    const script = decodePowerShell(lastArg());
    assert.ok(script.includes("$roots = @('/srv/it''s')\n"));
    assert.ok(script.includes("-match '^# branch\\.ab \\+(\\d+)\\s+-(\\d+)'"));
    assert.ok(
      script.includes(
        "$skip = @('node_modules','.git','dist','bin','obj','target','.work','.venv','__pycache__')\n",
      ),
    );
    assert.ok(script.includes("'--format=%(worktreepath)%09%(upstream:track)'"));
    assert.ok(script.includes("$global:LASTEXITCODE = 1"));
    assert.ok(script.includes("access-denied"));
  });

  it("trims repeated separators without changing POSIX and drive roots", async () => {
    const { exec, lastArg } = recordingExec();
    await probeGitWorkspaces(
      { ...sshTarget("linux"), reposRoot: "/", worktreeRoots: ["/", "/dup///", "/dup"] },
      { exec },
    );
    assert.ok(lastArg().endsWith("sh -s -- '/' '/dup'"));
    await probeGitWorkspaces(
      {
        ...sshTarget("windows"),
        reposRoot: "C:\\",
        worktreeRoots: ["D:/", "X:\\dup\\\\", "X:\\dup"],
      },
      { exec },
    );
    assert.ok(decodePowerShell(lastArg()).includes("$roots = @('C:\\', 'D:/', 'X:\\dup')"));
  });

  it("keeps every Windows SSH command below Windows cmd.exe 8191-char limit and escapes Unicode quotes", async (t) => {
    const unicodeQuotes = ["'", "\u2018", "\u2019", "\u201A", "\u201B"];
    const payload = `${unicodeQuotes.join("")}; Start-Process calc; $x=`;
    const vhdxRoots = [`X:\\profile\\${unicodeQuotes.join("")}wsl`, "X:\\profile\\Docker\\wsl"];
    const target: TargetConfig = {
      ...sshTarget("windows"),
      reposRoot: `X:\\ws\\${unicodeQuotes.join("")}dir`,
      worktreeRoots: ["X:\\wt\\one", "X:\\wt\\two"],
      vhdxSearchRoots: vhdxRoots,
      allowCrossUserGitRepos: true,
    };
    const { exec, calls } = recordingExec();

    await probeHostHealth(target, { exec });
    await probeActiveProcesses(target, { exec });
    await probeGitWorkspaces(target, { exec });
    await probeHostHygiene(target, { exec, taskAuthor: payload });
    await probeGitWorkspaces({ ...target, allowCrossUserGitRepos: false }, { exec });

    assert.equal(calls.length, 6);
    t.diagnostic(
      `Windows SSH workspace command lengths: default ${calls[5]?.at(-1)?.length}, cross-user ${calls[2]?.at(-1)?.length}`,
    );
    for (const call of calls) {
      const remoteCmd = call.at(-1) ?? "";
      assert.ok(
        remoteCmd.length < 8191,
        `SSH Windows command exceeded 8191 chars (${remoteCmd.length})`,
      );
      assert.equal(remoteCmd.includes("safe.directory=*"), false);
      assert.equal(remoteCmd.includes(".Invoke()"), false);
    }

    const wsScript = decodePowerShell(calls[2]?.at(-1) ?? "");
    const expectedEscaped = unicodeQuotes.map((q) => `${q}${q}`).join("");
    assert.ok(wsScript.includes(`$roots = @('X:\\ws\\${expectedEscaped}dir'`));
    assert.ok(wsScript.includes("'--format=%(worktreepath)%09%(upstream:track)'"));
    assert.ok(wsScript.includes("New-CrossUserGitEnv"));
    assert.equal(wsScript.includes("safe.directory=*"), false);

    const hygieneHostScript = decodePowerShell(calls[3]?.at(-1) ?? "");
    assert.ok(!hygieneHostScript.includes("Start-Process calc"));
    assert.ok(hygieneHostScript.includes(Buffer.from(payload, "utf8").toString("base64")));
    assert.ok(
      hygieneHostScript.includes(Buffer.from(JSON.stringify(vhdxRoots), "utf8").toString("base64")),
    );
    assert.ok(hygieneHostScript.includes("$parsedVhdxRoots ="));
    assert.ok(hygieneHostScript.includes("foreach ($xr in @($parsedVhdxRoots))"));
    assert.ok(hygieneHostScript.includes("Scan-VhdxDir $base 0 ($rel -replace '\\\\', '/') $true"));
    assert.ok(hygieneHostScript.includes("Scan-VhdxDir $xrStr 0 $leaf $false"));
    assert.ok(hygieneHostScript.includes("ReparsePoint"));

    const hygieneGoneScript = decodePowerShell(calls[4]?.at(-1) ?? "");
    assert.ok(hygieneGoneScript.includes(`$reposRoot = 'X:\\ws\\${expectedEscaped}dir'`));
    assert.ok(hygieneGoneScript.includes("'--format=%(worktreepath)%09%(upstream:track)'"));
    assert.ok(hygieneGoneScript.includes("$global:LASTEXITCODE = 1"));
    assert.ok(hygieneGoneScript.includes("New-CrossUserGitEnv"));
    assert.ok(hygieneGoneScript.includes("SetAccessRuleProtection($true, $false)"));
    assert.ok(
      hygieneGoneScript.includes("Set-Acl -LiteralPath $priv -AclObject $acl -ErrorAction Stop"),
    );
    assert.ok(hygieneGoneScript.includes("AreAccessRulesProtected"));
    assert.equal(hygieneGoneScript.includes("safe.directory=*"), false);
  });

  it("compresses long PowerShell probes on wsl-interop and local Windows below CreateProcess 32767-char limit", async (t) => {
    const wslTarget: TargetConfig = {
      name: "win-wsl-xuser",
      transport: "wsl-interop",
      sshCommand: "ssh",
      os: "windows",
      reposRoot: "X:\\workspace",
      worktreeRoots: ["X:\\worktrees"],
      allowCrossUserGitRepos: true,
      timeoutMs: 5000,
    };
    const { exec, calls } = recordingExec();

    await probeGitWorkspaces(wslTarget, { exec });
    await probeHostHygiene(wslTarget, { exec });
    t.mock.property(process, "platform", "win32");
    await probeHostHygiene({ ...wslTarget, transport: "local", name: "win-local-xuser" }, { exec });

    assert.equal(calls.length, 5);
    for (const call of calls) {
      const totalArgvLen = call.join(" ").length;
      assert.ok(
        totalArgvLen < 32_767,
        `PowerShell argv length exceeded CreateProcess limit (${totalArgvLen})`,
      );
    }

    const wsCall = calls[0] ?? [];
    assert.equal(wsCall.includes("-Command"), true);
    assert.equal(wsCall.includes("-EncodedCommand"), false);
    const wsExpr = wsCall[wsCall.indexOf("-Command") + 1] ?? "";
    assert.ok(wsExpr.startsWith("& ([scriptblock]::Create("));
    const wsMatch = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(wsExpr);
    assert.ok(wsMatch?.[1] !== undefined);
    const wsDecoded = inflateRawSync(Buffer.from(wsMatch[1], "base64")).toString("utf8");
    assert.ok(wsDecoded.includes("SetAccessRuleProtection($true, $false)"));
    assert.ok(wsDecoded.includes("refstorage"));
    assert.ok(wsDecoded.includes("$isWt"));

    for (const goneCall of [calls[2] ?? [], calls[4] ?? []]) {
      assert.equal(goneCall.includes("-Command"), true);
      assert.equal(goneCall.includes("-EncodedCommand"), false);
      assert.ok(
        (goneCall[goneCall.indexOf("-Command") + 1] ?? "").startsWith("& ([scriptblock]::Create("),
      );
    }
  });

  it("invokes pwsh.exe directly for wsl-interop and falls back to powershell.exe on ENOENT", async () => {
    const target: TargetConfig = {
      name: "win-host",
      transport: "wsl-interop",
      sshCommand: "ssh",
      os: "windows",
      reposRoot: "X:\\workspace",
      worktreeRoots: [],
      timeoutMs: 5000,
    };

    const calls: string[][] = [];
    const fallbackExec: ExecPort = {
      async execFile(file, args) {
        calls.push([file, ...args]);
        if (file === "pwsh.exe") {
          return { stdout: "", stderr: "spawn pwsh.exe ENOENT", exitCode: null, timedOut: false };
        }
        const encoded = args[args.indexOf("-EncodedCommand") + 1] ?? "";
        const script = Buffer.from(encoded, "base64").toString("utf16le");
        if (script.includes("Get-ScheduledTask")) {
          return {
            stdout: JSON.stringify({
              vhdx: [],
              scheduledTasks: {
                available: true,
                totalCount: 0,
                runningCount: 0,
                unhealthyCount: 0,
                tasks: [],
              },
            }),
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        }
        return {
          stdout: JSON.stringify({
            scannedCount: 0,
            totalGoneBranches: 0,
            skippedCount: 0,
            accessDeniedCount: 0,
            failedCount: 0,
            repos: [],
          }),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const res = await probeHostHygiene(target, { exec: fallbackExec });
    assert.equal(res.online, true);
    assert.equal(calls.length, 4);
    assert.equal(calls.filter((c) => c[0] === "pwsh.exe").length, 2);
    assert.equal(calls.filter((c) => c[0] === "powershell.exe").length, 2);

    const pinnedCalls: string[][] = [];
    const pinnedExec: ExecPort = {
      async execFile(file, args) {
        pinnedCalls.push([file, ...args]);
        return { stdout: "", stderr: "spawn custom-pwsh ENOENT", exitCode: null, timedOut: false };
      },
    };
    const pinnedRes = await probeHostHealth(
      { ...target, powershellCommand: "custom-pwsh" },
      { exec: pinnedExec },
    );
    assert.equal(pinnedRes.online, false);
    assert.equal(pinnedCalls.length, 1);
    assert.equal(pinnedCalls[0]?.[0], "custom-pwsh");
  });

  it("skips the same directories in the POSIX script and quotes the roots", async () => {
    const { exec, lastArg } = recordingExec();
    await probeGitWorkspaces(sshTarget("linux"), { exec });
    const command = lastArg();
    assert.ok(command.endsWith("| base64 -d | sh -s -- '/srv/it'\\''s'"));
    const script = Buffer.from(command.split(" ")[2] ?? "", "base64").toString("utf8");
    assert.ok(
      script.includes(
        'case "$child" in */node_modules|*/dist|*/bin|*/obj|*/target|*/.work|*/.venv|*/__pycache__) continue ;; esac',
      ),
    );
  });

  it("runs the same ps command locally and over SSH", async () => {
    const linux = recordingExec();
    await probeActiveProcesses({ ...sshTarget("linux"), transport: "local" }, linux);
    await probeActiveProcesses(sshTarget("linux"), linux);
    const linuxCommand = "ps -eo pid=,comm=,pcpu=,rss=,etime= --sort=-pcpu";
    assert.deepEqual([linux.calls[0]?.join(" "), linux.lastArg()], [linuxCommand, linuxCommand]);

    const darwin = recordingExec();
    await probeActiveProcesses({ ...sshTarget("darwin"), transport: "local" }, darwin);
    await probeActiveProcesses(sshTarget("darwin"), darwin);
    const darwinCommand = "ps -axo pid=,pcpu=,rss=,etime=,comm=";
    assert.deepEqual(
      [darwin.calls[0]?.join(" "), darwin.lastArg()],
      [darwinCommand, darwinCommand],
    );
  });

  it("parses ps output for a local windows target on another platform", async (t) => {
    t.mock.property(process, "platform", "linux");
    const { exec, calls } = recordingExec({ stdout: "101 node 18.5 524288 01:12:03\n" });
    const target: TargetConfig = { ...sshTarget("windows"), transport: "local" };
    const result = await probeActiveProcesses(target, { exec });
    assert.equal(calls[0]?.[0], "ps");
    assert.equal(result.error, undefined);
    assert.equal(result.processes[0]?.name, "node");
  });

  it("strips directories from executable names", async () => {
    const { exec } = recordingExec({
      stdout: JSON.stringify([
        { pid: 1, name: "/usr/bin/a\\b" },
        { pid: 2, name: "X:\\bin\\tool" },
        { pid: 3, name: "plain" },
      ]),
    });
    const result = await probeActiveProcesses(sshTarget("windows"), { exec });
    assert.deepEqual(
      result.processes.map((row) => row.name),
      ["a\\b", "tool", "plain"],
    );
  });
});

describe("probe results", () => {
  it("reports the same battery locally and over SSH", async (t) => {
    const readings: Record<string, string> = {
      capacity: "80\n",
      status: "Charging\n",
      online: "0\n",
    };
    t.mock.property(process, "platform", "linux");
    t.mock.method(fsPromises, "readdir", async () => ["AC", "BAT0"]);
    t.mock.method(fsPromises, "readFile", async (path: string) => readings[basename(path)] ?? "");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const { exec } = recordingExec({
      stdout: "BATTERY_CAPACITY=80\nBATTERY_STATUS=Charging\nAC_ONLINE=0\n",
    });
    const local = await probeHostHealth({ ...sshTarget("linux"), transport: "local" }, { exec });
    const remote = await probeHostHealth(sshTarget("linux"), { exec });
    assert.deepEqual(local.battery, { percent: 80, status: "Charging", onAcPower: true });
    assert.deepEqual(remote.battery, local.battery);
  });

  it("reports truncated output as offline", async () => {
    const { exec } = recordingExec({ truncated: true });
    const error = "Probe output exceeded maximum buffer limit and was truncated.";
    const target = sshTarget("linux");

    const health = await probeHostHealth(target, { exec });
    assert.equal(
      JSON.stringify({ ...health, durationMs: 0 }),
      `{"target":"remote","label":"Remote","transport":"ssh","os":"linux","online":false,"durationMs":0,"error":"${error}"}`,
    );
    const processes = await probeActiveProcesses(target, { exec });
    assert.equal(processes.online, false);
    assert.equal(processes.error, error);
    const workspaces = await probeGitWorkspaces(target, { exec });
    assert.equal(
      JSON.stringify({ ...workspaces, durationMs: 0 }),
      `{"target":"remote","online":false,"durationMs":0,"error":"${error}","truncated":false,"scannedCount":0,"failedCount":0,"workspaces":[]}`,
    );
  });

  it("keeps the fields of skipped, failed and empty workspace results", async () => {
    const { exec } = recordingExec({
      stdout: [
        "===REPO===\t/a\t1\tfilter\t\t\t0\t0\t0\t",
        "===REPO===\t/b\t0\texit-128\t\t\t0\t0\t0\t",
        "===REPO===-other\t/c\t0\tok\tx\t\t0\t0\t0\t",
      ].join("\n"),
    });
    const target = sshTarget("linux");
    const result = await probeGitWorkspaces(target, { exec });
    const zeroed = { ahead: 0, behind: 0, dirtyCount: 0, isDetached: false };
    assert.equal(
      JSON.stringify(result.workspaces),
      JSON.stringify([
        {
          path: "/a",
          branch: "(skipped)",
          ...zeroed,
          isWorktree: true,
          skippedReason:
            "Repository defines repo-local Git filter or LFS extension hooks (filter.* / lfs.extension.*); skipped for read-only safety.",
        },
        {
          path: "/b",
          branch: "(error)",
          ...zeroed,
          isWorktree: false,
          error: "git probe failed (exit-128)",
        },
      ]),
    );

    const noRoots = await probeGitWorkspaces({ ...target, reposRoot: undefined }, { exec });
    assert.equal(
      JSON.stringify({ ...noRoots, durationMs: 0 }),
      '{"target":"remote","online":true,"durationMs":0,"truncated":false,"scannedCount":0,"failedCount":0,"workspaces":[]}',
    );
  });

  it("emits symmetric systemd unit-type filters across local argv, SSH, and wsl-exec hygiene commands", () => {
    const cases: ReadonlyArray<{
      readonly input?: readonly SystemdUnitType[];
      readonly expected: readonly SystemdUnitType[];
    }> = [
      { expected: DEFAULT_SYSTEMD_UNIT_TYPES },
      { input: ["scope", "service", "timer", "scope"], expected: ["service", "timer", "scope"] },
    ];

    for (const testCase of cases) {
      const unitTypesCsv = testCase.expected.join(",");
      const failedArgs = buildSystemdFailedUnitsArgs(testCase.input ?? DEFAULT_SYSTEMD_UNIT_TYPES);
      const journalArgs = buildJournalctlRecentErrorArgs(
        testCase.input ?? DEFAULT_SYSTEMD_UNIT_TYPES,
      );

      assert.equal(failedArgs.includes(`--type=${unitTypesCsv}`), true);
      for (const unitType of testCase.expected) {
        assert.equal(journalArgs.includes(`--unit=*.${unitType}`), true);
      }

      const cmd = buildPosixHygieneCommand(
        sshTarget("linux"),
        testCase.input === undefined ? {} : { systemdUnitTypes: testCase.input },
      );
      const b64Match = /printf %s ([A-Za-z0-9+/=]+)/.exec(cmd);
      assert.ok(b64Match?.[1] !== undefined);
      const decoded = Buffer.from(b64Match[1], "base64").toString("utf8");
      assert.ok(
        decoded.includes(
          `systemctl --user list-units --failed --type=${unitTypesCsv} --no-legend --no-pager --plain`,
        ),
      );
      const expectedJournalUnits = testCase.expected
        .map((unitType) => `--unit='*.${unitType}'`)
        .join(" ");
      assert.ok(
        decoded.includes(
          `journalctl --user --since '24 hours ago' -p err ${expectedJournalUnits} --no-pager -q -n 1000 -o json --output-fields=PRIORITY`,
        ),
      );
      assert.ok(decoded.includes(`printf "===SYSTEMD_UNIT_TYPES===\\t%s\\n" '${unitTypesCsv}'`));
    }
  });

  it("routes all POSIX probes over wsl.exe -d <distro> --exec sh -lc for wsl-exec targets", async () => {
    const target: TargetConfig = {
      name: "own-wsl",
      label: "Own (WSL)",
      transport: "wsl-exec",
      sshCommand: "ssh",
      wslDistro: "Ubuntu-26.04",
      wslCommand: "wsl.exe",
      os: "linux",
      reposRoot: "/srv/repos",
      worktreeRoots: ["/srv/worktrees"],
      timeoutMs: 5000,
    };
    const { exec, calls } = recordingExec();

    await probeHostHealth(target, { exec });
    await probeActiveProcesses(target, { exec });
    await probeGitWorkspaces(target, { exec });
    await probeHostHygiene(target, { exec });

    assert.equal(calls.length, 4);
    for (const call of calls) {
      assert.deepEqual(call.slice(0, 6), ["wsl.exe", "-d", "Ubuntu-26.04", "--exec", "sh", "-lc"]);
      assert.ok((call[6] ?? "").length > 0);
    }
    assert.ok((calls[0]?.[6] ?? "").includes("HOSTNAME="));
    assert.ok((calls[1]?.[6] ?? "").startsWith("ps -eo "));
    assert.ok((calls[2]?.[6] ?? "").includes("base64 -d | sh -s -- '/srv/repos' '/srv/worktrees'"));
    assert.ok((calls[3]?.[6] ?? "").includes("base64 -d | sh -s -- '/srv/repos'"));
  });
});

describe("workspace dirty-path emission", () => {
  const posixScript = (command: string) =>
    Buffer.from(command.split(" ")[2] ?? "", "base64").toString("utf8");
  const variants = [
    { os: "linux", decode: posixScript, cap: (n: number) => `if(dc<=${n})` },
    { os: "windows", decode: decodePowerShell, cap: (n: number) => `if ($dc -le ${n})` },
  ] as const;

  for (const { os, decode, cap } of variants) {
    for (const allowCrossUserGitRepos of [false, true]) {
      it(`emits capped ${os} dirty paths only on request (cross-user: ${allowCrossUserGitRepos})`, async () => {
        const target = { ...sshTarget(os), allowCrossUserGitRepos };
        const { exec, lastArg } = recordingExec();

        await probeGitWorkspaces(target, { exec, maxDirtyPaths: 7 });
        assert.ok(!decode(lastArg()).includes("===DIRTY==="));

        await probeGitWorkspaces(target, { exec, includeDirtyPaths: true });
        assert.ok(decode(lastArg()).includes("===DIRTY==="));
        assert.ok(decode(lastArg()).includes(cap(25)));

        await probeGitWorkspaces(target, { exec, includeDirtyPaths: true, maxDirtyPaths: 1000 });
        assert.ok(decode(lastArg()).includes(cap(100)));
        if (os === "windows") {
          assert.ok(decode(lastArg()).includes("-c core.quotePath=true"));
          assert.ok(
            lastArg().length < 8191,
            `SSH Windows command with includeDirtyPaths exceeded 8191 chars (${lastArg().length})`,
          );
        }
      });
    }
  }

  it("attaches dirty lines to their repository and re-applies the cap", async () => {
    const stdout = [
      "===DIRTY===\t/srv/a\t? one file.txt",
      "===DIRTY===\t/srv/b\t? other.txt",
      "===DIRTY===\t/srv/a\t? two.txt",
      "===DIRTY===\t/srv/a\t? three.txt",
      "===REPO===\t/srv/a\t0\tok\tmain\t\t0\t0\t3\t0",
      "===REPO===\t/srv/b\t0\tok\tmain\t\t0\t0\t1\t0",
      "===REPO===\t/srv/c\t0\texit-128\t\t\t0\t0\t0\t",
    ].join("\n");
    const { exec } = recordingExec({ stdout });

    const result = await probeGitWorkspaces(sshTarget("linux"), {
      exec,
      includeDirtyPaths: true,
      maxDirtyPaths: 2,
    });
    assert.deepEqual(
      result.workspaces.map((w) => [w.path, w.dirtyPaths, w.dirtyPathsTruncated]),
      [
        ["/srv/a", ["one file.txt", "two.txt"], true],
        ["/srv/b", ["other.txt"], false],
        ["/srv/c", undefined, undefined],
      ],
    );

    const off = await probeGitWorkspaces(sshTarget("linux"), { exec });
    assert.ok(off.workspaces.every((w) => !("dirtyPaths" in w) && !("dirtyPathsTruncated" in w)));
  });
});
