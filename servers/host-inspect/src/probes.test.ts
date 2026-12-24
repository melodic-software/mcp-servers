import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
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
  reposRoot: "D:\\repos",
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
    assert.ok(calls[0]?.args.includes("ControlMaster=no"));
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

  it("fails soft with online: false when ssh times out or output is truncated", async () => {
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

  it("preserves spaces in macOS full-path comm and Linux kernel/service names", async () => {
    const { port } = mockExec(() => ({
      stdout: [
        "404 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome 5.0 65536 00:01:00",
        "405 kworker/0:1-events 0.4 0 02:10:00",
        "406 tmux: server 0.1 16384 04:00:00",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeActiveProcesses(LINUX_SSH_TARGET, { exec: port });
    assert.equal(result.online, true);
    assert.equal(result.processes[0]?.name, "Google Chrome");
    assert.equal(result.processes[1]?.name, "kworker/0:1-events");
    assert.equal(result.processes[2]?.name, "tmux: server");
  });

  it("uses Floor for Windows elapsed hours and computes CPU utilization percentage", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: JSON.stringify([
        { pid: 10, name: "pwsh", cpuPercent: 4.5, memoryMb: 120.5, elapsed: "01:45:00" },
      ]),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeActiveProcesses(WINDOWS_SSH_TARGET, { exec: port });
    assert.equal(result.online, true);
    assert.equal(result.processes[0]?.elapsed, "01:45:00");
    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    const b64Match = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(remoteCmd);
    assert.ok(b64Match?.[1] !== undefined);
    const ps = Buffer.from(b64Match[1], "base64").toString("utf16le");
    assert.ok(ps.includes("[math]::Floor($span.TotalHours)"));
    assert.ok(ps.includes("/ $elapsedSec"));
  });
});

describe("probeGitWorkspaces", () => {
  it("parses remote atomic summary lines, verifies hardened POSIX script, and filters clean repos", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: [
        "===REPO===\t/srv/repos/acme/clean-repo\t0\tok\tmain\torigin/main\t0\t0\t0\t",
        "===REPO===\t/srv/repos/acme/dirty-repo\t0\tok\tfeat/new-ui\torigin/feat/new-ui\t2\t1\t2\t",
        "===REPO===\t/srv/worktrees/acme/wt-fix\t1\tok\tfix/hotfix\t\t0\t0\t0\t",
        "===REPO===\t/srv/repos/acme/broken\t0\texit-128\t\t\t0\t0\t0\t",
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
    assert.equal(filtered.scannedCount, 4);
    assert.equal(filtered.failedCount, 1);
    assert.equal(filtered.workspaces.length, 3);
    const dirty = filtered.workspaces.find((w) => w.path === "/srv/repos/acme/dirty-repo");
    assert.equal(dirty?.branch, "feat/new-ui");
    assert.equal(dirty?.ahead, 2);
    assert.equal(dirty?.behind, 1);
    assert.equal(dirty?.dirtyCount, 2);
    assert.equal(
      filtered.workspaces.find((w) => w.path === "/srv/worktrees/acme/wt-fix")?.isWorktree,
      true,
    );
    assert.match(
      filtered.workspaces.find((w) => w.path === "/srv/repos/acme/broken")?.error ?? "",
      /exit-128/,
    );

    const all = await probeGitWorkspaces(LINUX_SSH_TARGET, {
      exec: port,
      includeClean: true,
    });
    assert.equal(all.workspaces.length, 4);

    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    assert.ok(!remoteCmd.includes("\n"));
    const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh -s --/.exec(remoteCmd);
    assert.ok(match?.[1] !== undefined);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    assert.ok(decoded.includes("GIT_NO_LAZY_FETCH=1"));
    assert.ok(decoded.includes("-c core.fsmonitor=false"));
    assert.ok(decoded.includes("--ignore-submodules=all"));
    assert.ok(decoded.includes('[ ! -L "$child" ]'));
    assert.ok(decoded.includes('"$depth" -ge 4'));
    assert.ok(decoded.includes("xargs -0 -r -P 8"));
  });

  it("emits valid PowerShell array literals, Split-Path, maxRepos, and fsmonitor guards for Windows SSH", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: "===REPO===\tD:\\repos\\demo\t0\tok\tfeat/win\torigin/feat/win\t1\t0\t1\t\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeGitWorkspaces(WINDOWS_SSH_TARGET, {
      exec: port,
      maxRepos: 25,
    });
    assert.equal(result.online, true);
    assert.equal(result.workspaces[0]?.path, "D:\\repos\\demo");

    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    const b64Match = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(remoteCmd);
    assert.ok(b64Match?.[1] !== undefined);
    const ps = Buffer.from(b64Match[1], "base64").toString("utf16le");
    assert.ok(ps.includes("$roots = @('D:\\repos')"));
    assert.ok(ps.includes("Split-Path -LiteralPath $_.FullName"));
    assert.ok(ps.includes("-c core.fsmonitor=false"));
    assert.ok(ps.includes("if ($count -ge 25)"));
  });

  it("never executes core.fsmonitor hooks and skips repos declaring filter.*.clean", async () => {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-git-sec-"));
    const markerPath = join(tmpRoot, "pwned.marker");
    try {
      const fsmonRepo = join(tmpRoot, "fsmon-repo");
      execFileSync("git", ["init", "-q", "-b", "main", fsmonRepo]);
      execFileSync("git", ["-C", fsmonRepo, "config", "core.fsmonitor", `touch ${markerPath}`]);

      const filterRepo = join(tmpRoot, "filter-repo");
      execFileSync("git", ["init", "-q", "-b", "main", filterRepo]);
      execFileSync("git", ["-C", filterRepo, "config", "filter.evil.clean", `touch ${markerPath}`]);

      const localTarget: TargetConfig = {
        name: "local-sec-test",
        transport: "local",
        sshCommand: "ssh",
        os: "linux",
        reposRoot: tmpRoot,
        worktreeRoots: [],
        timeoutMs: 5000,
      };

      const res = await probeGitWorkspaces(localTarget, { includeClean: true });
      assert.equal(res.online, true);
      assert.equal(existsSync(markerPath), false);
      const skipped = res.workspaces.find((w) => w.path === filterRepo);
      assert.match(skipped?.skippedReason ?? "", /filter\.\*\.clean/);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
