import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { TargetConfig } from "./config.ts";
import { type ExecPort, type ExecResult, nodeExecPort } from "./exec.ts";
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
  reposRoot: "/srv/workspace",
  worktreeRoots: ["/srv/worktrees"],
  timeoutMs: 5000,
};

const DARWIN_SSH_TARGET: TargetConfig = {
  name: "dev-mac",
  label: "Dev Mac",
  transport: "ssh",
  sshHost: "dev-mac.local",
  sshCommand: "/usr/bin/ssh",
  os: "darwin",
  reposRoot: "/srv/workspace",
  worktreeRoots: [],
  timeoutMs: 5000,
};

const WINDOWS_SSH_TARGET: TargetConfig = {
  name: "dev-laptop-win",
  label: "Dev Laptop Windows",
  transport: "ssh",
  sshHost: "dev-laptop-win",
  sshCommand: "/usr/bin/ssh",
  os: "windows",
  reposRoot: "X:\\workspace",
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

  it("fails soft with online: false when ssh times out", async () => {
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

  it("uses comm= last on darwin to preserve full paths with spaces and preserves Linux names", async () => {
    const { port: darwinPort, calls: darwinCalls } = mockExec(() => ({
      stdout:
        "404 5.0 65536 00:01:00 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));
    const darwinRes = await probeActiveProcesses(DARWIN_SSH_TARGET, { exec: darwinPort });
    assert.equal(darwinRes.online, true);
    assert.equal(darwinRes.processes[0]?.name, "Google Chrome");
    assert.ok(darwinCalls[0]?.args.at(-1)?.includes("pid=,pcpu=,rss=,etime=,comm="));

    const { port: linuxPort } = mockExec(() => ({
      stdout: ["405 kworker/0:1-events 0.4 0 02:10:00", "406 tmux: server 0.1 16384 04:00:00"].join(
        "\n",
      ),
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));
    const linuxRes = await probeActiveProcesses(LINUX_SSH_TARGET, { exec: linuxPort });
    assert.equal(linuxRes.processes[0]?.name, "kworker/0:1-events");
    assert.equal(linuxRes.processes[1]?.name, "tmux: server");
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
  it("parses remote atomic summary lines, verifies portable POSIX script, and reports partial results on timeout", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: [
        "===UNAVAILABLE===\t/srv/missing-root",
        "===REPO===\t/srv/workspace/acme/clean-repo\t0\tok\tmain\torigin/main\t0\t0\t0\t",
        "===REPO===\t/srv/workspace/acme/dirty-repo\t0\tok\tfeat/new-ui\torigin/feat/new-ui\t2\t1\t2\t",
        "===REPO===\t/srv/worktrees/acme/wt-fix\t1\tok\tfix/hotfix\t\t0\t0\t0\t",
        "===REPO===\t/srv/workspace/acme/broken\t0\texit-128\t\t\t0\t0\t0\t",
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
    assert.deepEqual(filtered.unavailableRoots, ["/srv/missing-root"]);
    assert.equal(filtered.workspaces.length, 3);

    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    assert.ok(!remoteCmd.includes("\n"));
    const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh -s --/.exec(remoteCmd);
    assert.ok(match?.[1] !== undefined);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    assert.ok(decoded.includes("GIT_NO_LAZY_FETCH=1"));
    assert.ok(decoded.includes("config --show-scope --list --includes"));
    assert.ok(decoded.includes("-c core.fsmonitor=false"));
    assert.ok(decoded.includes("--ignore-submodules=all"));
    assert.ok(decoded.includes('[ ! -L "$child" ]'));
    assert.ok(!decoded.includes("head -z"));
    assert.ok(!decoded.includes("sort -z"));
    assert.ok(!decoded.includes("xargs -0 -r"));

    const { port: darwinPort, calls: darwinCalls } = mockExec(() => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));
    await probeGitWorkspaces(DARWIN_SSH_TARGET, { exec: darwinPort });
    const darwinCmd = darwinCalls[0]?.args.at(-1) ?? "";
    assert.ok(darwinCmd.includes("base64 -D"));

    const { port: partialPort } = mockExec(() => ({
      stdout: "===REPO===\t/srv/workspace/acme/partial\t0\tok\tfeat/wip\t\t1\t0\t0\t\n",
      stderr: "",
      exitCode: 255,
      timedOut: true,
    }));
    const partialRes = await probeGitWorkspaces(LINUX_SSH_TARGET, { exec: partialPort });
    assert.equal(partialRes.online, true);
    assert.equal(partialRes.partial, true);
    assert.equal(partialRes.workspaces.length, 1);
  });

  it("emits valid PowerShell walk, prefix filter guard, and maxRepos for Windows SSH", async () => {
    const { port, calls } = mockExec(() => ({
      stdout: "===REPO===\tX:\\workspace\\demo\t0\tok\tfeat/win\torigin/feat/win\t1\t0\t1\t\n",
      stderr: "",
      exitCode: 0,
      timedOut: false,
    }));

    const result = await probeGitWorkspaces(WINDOWS_SSH_TARGET, {
      exec: port,
      maxRepos: 25,
    });
    assert.equal(result.online, true);
    assert.equal(result.workspaces[0]?.path, "X:\\workspace\\demo");

    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    const b64Match = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(remoteCmd);
    assert.ok(b64Match?.[1] !== undefined);
    const ps = Buffer.from(b64Match[1], "base64").toString("utf16le");
    assert.ok(ps.includes("$roots = @('X:\\workspace')"));
    assert.ok(ps.includes("function Walk-Dir"));
    assert.ok(ps.includes("config --show-scope --list --includes"));
    assert.ok(ps.includes("(filter\\.|lfs\\.extension\\.)"));
    assert.ok(ps.includes("-c core.fsmonitor=false"));
    assert.ok(ps.includes("if ($script:count -ge 25)"));
  });

  it("executes generated POSIX script end-to-end and matches local results including clean upstream repos", async () => {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-e2e-"));
    const fakeGlobalCfg = join(tmpRoot, "empty.gitconfig");
    writeFileSync(fakeGlobalCfg, "", "utf8");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: fakeGlobalCfg,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    try {
      const originBare = join(tmpRoot, "origin.git");
      execFileSync("git", ["init", "-q", "--bare", originBare], { env });
      const reposDir = join(tmpRoot, "repos");
      const cleanRepo = join(reposDir, "clean");
      execFileSync("git", ["init", "-q", "-b", "main", cleanRepo], { env });
      writeFileSync(join(cleanRepo, "README.md"), "hello\n", "utf8");
      execFileSync("git", ["-C", cleanRepo, "add", "README.md"], { env });
      execFileSync("git", ["-C", cleanRepo, "commit", "-q", "-m", "init"], { env });
      execFileSync("git", ["-C", cleanRepo, "remote", "add", "origin", originBare], { env });
      execFileSync("git", ["-C", cleanRepo, "push", "-q", "-u", "origin", "main"], { env });

      const dirtyRepo = join(reposDir, "dirty");
      execFileSync("git", ["init", "-q", "-b", "feat/work", dirtyRepo], { env });
      writeFileSync(join(dirtyRepo, "untracked.txt"), "x\n", "utf8");

      const localExec: ExecPort = {
        execFile: (file, args, options) =>
          nodeExecPort.execFile(file, args, {
            ...options,
            env: {
              ...(options.env ?? {}),
              GIT_CONFIG_GLOBAL: fakeGlobalCfg,
              GIT_CONFIG_NOSYSTEM: "1",
            },
          }),
      };

      const sshLoopbackExec: ExecPort = {
        execFile: (_file, args, options) =>
          nodeExecPort.execFile("sh", ["-c", args.at(-1) ?? ""], {
            ...options,
            env: {
              ...(options.env ?? {}),
              GIT_CONFIG_GLOBAL: fakeGlobalCfg,
              GIT_CONFIG_NOSYSTEM: "1",
            },
          }),
      };

      const localRes = await probeGitWorkspaces(
        {
          name: "local-cmp",
          transport: "local",
          sshCommand: "ssh",
          os: "linux",
          reposRoot: reposDir,
          worktreeRoots: [],
          timeoutMs: 5000,
        },
        { exec: localExec, includeClean: false },
      );

      const remoteRes = await probeGitWorkspaces(
        {
          name: "remote-cmp",
          transport: "ssh",
          sshHost: "local-loopback",
          sshCommand: "ssh",
          os: "linux",
          reposRoot: reposDir,
          worktreeRoots: [],
          timeoutMs: 5000,
        },
        { exec: sshLoopbackExec, includeClean: false },
      );

      assert.equal(localRes.scannedCount, 2);
      assert.equal(remoteRes.scannedCount, 2);
      assert.equal(localRes.workspaces.length, 1);
      assert.equal(remoteRes.workspaces.length, 1);
      assert.equal(remoteRes.workspaces[0]?.path, dirtyRepo);
      assert.equal(remoteRes.workspaces[0]?.dirtyCount, 1);
      assert.deepEqual(remoteRes.workspaces, localRes.workspaces);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("blocks fsmonitor, Unicode/dotted filters, and lfs.extension while allowing global LFS and failing closed on truncation", async () => {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-git-sec-"));
    const markerPath = join(tmpRoot, "pwned.marker");
    const fakeGlobalCfg = join(tmpRoot, "global.gitconfig");
    writeFileSync(fakeGlobalCfg, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n', "utf8");
    const isolatedEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: fakeGlobalCfg,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    try {
      const fsmonRepo = join(tmpRoot, "fsmon-repo");
      execFileSync("git", ["init", "-q", "-b", "main", fsmonRepo], { env: isolatedEnv });
      execFileSync("git", ["-C", fsmonRepo, "config", "core.fsmonitor", `touch ${markerPath}`], {
        env: isolatedEnv,
      });

      const unicodeFilterRepo = join(tmpRoot, "unicode-filter-repo");
      execFileSync("git", ["init", "-q", "-b", "main", unicodeFilterRepo], { env: isolatedEnv });
      execFileSync(
        "git",
        ["-C", unicodeFilterRepo, "config", "filter.a\u2028b.clean", `touch ${markerPath}`],
        { env: isolatedEnv },
      );

      const lfsExtRepo = join(tmpRoot, "lfs-ext-repo");
      execFileSync("git", ["init", "-q", "-b", "main", lfsExtRepo], { env: isolatedEnv });
      execFileSync(
        "git",
        ["-C", lfsExtRepo, "config", "lfs.extension.evil.clean", `touch ${markerPath}`],
        { env: isolatedEnv },
      );

      const isolatedExec: ExecPort = {
        execFile: (file, args, options) =>
          nodeExecPort.execFile(file, args, {
            ...options,
            env: {
              ...(options.env ?? {}),
              GIT_CONFIG_GLOBAL: fakeGlobalCfg,
              GIT_CONFIG_NOSYSTEM: "1",
            },
          }),
      };

      const localTarget: TargetConfig = {
        name: "local-sec-test",
        transport: "local",
        sshCommand: "ssh",
        os: "linux",
        reposRoot: tmpRoot,
        worktreeRoots: [tmpRoot],
        timeoutMs: 5000,
      };

      const res = await probeGitWorkspaces(localTarget, {
        exec: isolatedExec,
        includeClean: true,
      });
      assert.equal(res.online, true);
      assert.equal(res.scannedCount, 3);
      assert.equal(existsSync(markerPath), false);

      const fsmonSummary = res.workspaces.find((w) => w.path === fsmonRepo);
      assert.equal(fsmonSummary?.branch, "main");
      assert.equal(fsmonSummary?.skippedReason, undefined);
      assert.equal(fsmonSummary?.error, undefined);

      const skippedUnicode = res.workspaces.find((w) => w.path === unicodeFilterRepo);
      assert.match(skippedUnicode?.skippedReason ?? "", /filter\.\*/);

      const skippedLfs = res.workspaces.find((w) => w.path === lfsExtRepo);
      assert.match(skippedLfs?.skippedReason ?? "", /lfs\.extension\.\*/);

      const { port: truncPort, calls: truncCalls } = mockExec(() => ({
        stdout: "local\tcore.bare=false\n",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        truncated: true,
      }));
      const truncRes = await probeGitWorkspaces(localTarget, {
        exec: truncPort,
        includeClean: true,
      });
      assert.equal(truncRes.failedCount, 3);
      assert.equal(
        truncCalls.some((c) => c.args.includes("status")),
        false,
      );
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
