import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TargetConfig } from "./config.ts";
import type { ExecPort, ExecResult } from "./exec.ts";
import { probeHostHealth } from "./probes/health.ts";
import { probeActiveProcesses } from "./probes/processes.ts";
import { probeGitWorkspaces } from "./probes/workspaces.ts";

interface RecordedCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

function mockExec(handler: (call: RecordedCall) => ExecResult | Promise<ExecResult>): {
  readonly port: ExecPort;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  return {
    calls,
    port: {
      async execFile(file, args, options) {
        const call: RecordedCall = { file, args: [...args], timeoutMs: options.timeoutMs };
        calls.push(call);
        return await handler(call);
      },
    },
  };
}

const LINUX_SSH_TARGET: TargetConfig = {
  name: "dev-laptop-linux",
  label: "Dev Laptop Linux",
  transport: "ssh",
  sshHost: "dev-laptop-linux",
  sshCommand: "/usr/bin/ssh",
  os: "linux",
  reposRoot: "/srv/repos",
  worktreeRoots: ["/srv/worktrees"],
  timeoutMs: 5000,
};

const WINDOWS_SSH_TARGET: TargetConfig = {
  name: "dev-laptop-win",
  label: "Dev Laptop Windows",
  transport: "ssh",
  sshHost: "dev-laptop-win",
  sshCommand: "/usr/bin/ssh",
  os: "windows",
  worktreeRoots: [],
  timeoutMs: 5000,
};

describe("probeHostHealth", () => {
  it("parses remote Linux SSH health including battery when present", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: [
        "HOSTNAME=dev-laptop",
        "UNAME=Linux 6.6.87-microsoft-standard-WSL2 x86_64",
        "UPTIME=7245.50 14000.00",
        "LOADAVG=0.42 0.35 0.28 1/312 999",
        "CPUS=16",
        "MEM_TOTAL_KB=32768000",
        "MEM_AVAIL_KB=24576000",
        "DISK_ROOT=1000000000 250000000 750000000 25%",
        "BATTERY_CAPACITY=84",
        "BATTERY_STATUS=Charging",
        "AC_ONLINE=1",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeHostHealth(LINUX_SSH_TARGET, { exec: port });
    assert.equal(result.online, true);
    assert.equal(result.target, "dev-laptop-linux");
    assert.equal(result.hostname, "dev-laptop");
    assert.equal(result.cpuCount, 16);
    assert.deepEqual(result.loadAvg, [0.42, 0.35, 0.28]);
    assert.equal(result.memory?.totalMb, 32000);
    assert.equal(result.memory?.availableMb, 24000);
    assert.equal(result.memory?.usedPercent, 25);
    assert.equal(result.battery?.percent, 84);
    assert.equal(result.battery?.status, "Charging");
    assert.equal(result.battery?.onAcPower, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.file, "/usr/bin/ssh");
    assert.ok(calls[0]?.args.includes("BatchMode=yes"));
    assert.ok(calls[0]?.args.at(-1)?.startsWith("sh -c "));
  });

  it("parses remote Windows SSH health JSON including battery", async () => {
    const { port } = mockExec(() => ({
      stdout: JSON.stringify({
        hostname: "DEV-LAPTOP",
        osCaption: "Microsoft Windows 11 Pro",
        osVersion: "10.0.26100",
        uptimeSeconds: 18420,
        cpuCount: 16,
        cpuLoadPercent: 12,
        memTotalMb: 32768,
        memAvailableMb: 20480,
        disks: [{ mount: "C:", totalGb: 950.5, availableGb: 600.2, usedPercent: 36.9 }],
        battery: { percent: 91, status: "AC", onAcPower: true },
      }),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeHostHealth(WINDOWS_SSH_TARGET, { exec: port });
    assert.equal(result.online, true);
    assert.equal(result.hostname, "DEV-LAPTOP");
    assert.equal(result.os, "windows");
    assert.equal(result.cpuLoadPercent, 12);
    assert.equal(result.disks?.[0]?.mount, "C:");
    assert.equal(result.battery?.percent, 91);
    assert.equal(result.battery?.onAcPower, true);
  });

  it("fails soft with online: false when ssh times out or is unreachable", async () => {
    const { port } = mockExec(() => ({
      stdout: "",
      stderr: "ssh: connect to host dev-laptop-linux port 22: Connection timed out",
      exitCode: 255,
      timedOut: true,
    }));

    const result = await probeHostHealth(LINUX_SSH_TARGET, { exec: port });
    assert.equal(result.online, false);
    assert.equal(result.target, "dev-laptop-linux");
    assert.match(result.error ?? "", /timed out/i);
  });
});

describe("probeActiveProcesses", () => {
  it("returns strictly redacted process summaries without argv or env and applies filter/sort/limit", async () => {
    const { port } = mockExec(() => ({
      stdout: [
        "101 node 18.5 524288 01:12:03",
        "202 dotnet 42.1 1048576 00:05:10",
        "303 bash 0.2 8192 02:00:00",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeActiveProcesses(LINUX_SSH_TARGET, {
      exec: port,
      sortBy: "cpu",
      limit: 2,
    });
    assert.equal(result.online, true);
    assert.equal(result.processes.length, 2);
    assert.equal(result.processes[0]?.pid, 202);
    assert.equal(result.processes[0]?.name, "dotnet");
    assert.equal(result.processes[0]?.cpuPercent, 42.1);
    assert.equal(result.processes[0]?.memoryMb, 1024);
    assert.deepEqual(
      Object.keys(result.processes[0] ?? {}).sort((a, b) => a.localeCompare(b)),
      ["cpuPercent", "elapsed", "memoryMb", "name", "pid"],
    );

    const filtered = await probeActiveProcesses(LINUX_SSH_TARGET, {
      exec: port,
      filter: "NOD",
      sortBy: "memory",
      limit: 10,
    });
    assert.equal(filtered.processes.length, 1);
    assert.equal(filtered.processes[0]?.name, "node");
  });

  it("strips any path prefix from process names and never exposes arguments", async () => {
    const { port } = mockExec(() => ({
      stdout: "404 /usr/bin/python3 --secret=hunter2 5.0 65536 00:01:00\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeActiveProcesses(LINUX_SSH_TARGET, { exec: port });
    assert.equal(result.online, true);
    assert.equal(result.processes.length, 1);
    assert.equal(result.processes[0]?.name, "python3");
    assert.ok(!JSON.stringify(result).includes("hunter2"));
  });
});

describe("probeGitWorkspaces", () => {
  it("parses remote read-only git status blocks and filters clean default-branch repos by default", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: [
        "===REPO===",
        "PATH=/srv/repos/acme/clean-repo",
        "IS_WORKTREE=0",
        "# branch.head main",
        "# branch.upstream origin/main",
        "# branch.ab +0 -0",
        "===REPO===",
        "PATH=/srv/repos/acme/dirty-repo",
        "IS_WORKTREE=0",
        "# branch.head feat/new-ui",
        "# branch.upstream origin/feat/new-ui",
        "# branch.ab +2 -1",
        "1 .M N... 100644 100644 100644 abc def src/app.ts",
        "? scratch.txt",
        "===REPO===",
        "PATH=/srv/worktrees/acme/wt-fix",
        "IS_WORKTREE=1",
        "# branch.head fix/hotfix",
        "# branch.ab +0 -0",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const filtered = await probeGitWorkspaces(LINUX_SSH_TARGET, {
      exec: port,
      includeClean: false,
    });
    assert.equal(filtered.online, true);
    assert.equal(filtered.scannedCount, 3);
    assert.equal(filtered.workspaces.length, 2);
    assert.equal(filtered.workspaces[0]?.path, "/srv/repos/acme/dirty-repo");
    assert.equal(filtered.workspaces[0]?.branch, "feat/new-ui");
    assert.equal(filtered.workspaces[0]?.ahead, 2);
    assert.equal(filtered.workspaces[0]?.behind, 1);
    assert.equal(filtered.workspaces[0]?.dirtyCount, 2);
    assert.equal(filtered.workspaces[1]?.isWorktree, true);

    const all = await probeGitWorkspaces(LINUX_SSH_TARGET, {
      exec: port,
      includeClean: true,
    });
    assert.equal(all.workspaces.length, 3);
    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    assert.ok(!remoteCmd.includes("\n"));
    const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh -s --/.exec(remoteCmd);
    assert.ok(match?.[1] !== undefined);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    assert.ok(decoded.includes("--no-optional-locks"));
    assert.ok(decoded.includes("walk()"));
  });
});
