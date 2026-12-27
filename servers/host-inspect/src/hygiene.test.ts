import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { inflateRawSync } from "node:zlib";

import type { TargetConfig } from "./config.ts";
import { type ExecPort, type ExecResult, nodeExecPort } from "./exec.ts";
import { probeHostHygiene } from "./probes/hygiene.ts";
import {
  DEFAULT_SYSTEMD_UNIT_TYPES,
  normalizeSystemdUnitTypes,
  SYSTEMD_UNIT_TYPES,
} from "./probes/hygiene-scripts.ts";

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

const okResult = (stdout: string): ExecResult => ({
  stdout,
  stderr: "",
  exitCode: 0,
  timedOut: false,
});

function decodeEncodedPowerShell(call: RecordedCall | undefined): string {
  const args = call?.args ?? [];
  const encodedIdx = args.indexOf("-EncodedCommand");
  if (encodedIdx >= 0 && args[encodedIdx + 1] !== undefined) {
    return Buffer.from(args[encodedIdx + 1] ?? "", "base64").toString("utf16le");
  }
  const remoteCmd = args.at(-1) ?? "";
  const encMatch = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(remoteCmd);
  if (encMatch?.[1] !== undefined) {
    return Buffer.from(encMatch[1], "base64").toString("utf16le");
  }
  const compMatch = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(remoteCmd);
  assert.ok(compMatch?.[1] !== undefined);
  return inflateRawSync(Buffer.from(compMatch[1], "base64")).toString("utf8");
}

function git(env: NodeJS.ProcessEnv, ...args: string[]): void {
  execFileSync("git", args, { env });
}

const LINUX_SSH: TargetConfig = {
  name: "linux-box",
  label: "Linux Box",
  transport: "ssh",
  sshHost: "linux-box",
  sshCommand: "/usr/bin/ssh",
  os: "linux",
  reposRoot: "/srv/repos",
  worktreeRoots: [],
  timeoutMs: 5000,
};

const DARWIN_SSH: TargetConfig = {
  name: "mac-box",
  transport: "ssh",
  sshHost: "mac-box.local",
  sshCommand: "/usr/bin/ssh",
  os: "darwin",
  reposRoot: "/srv/repos",
  worktreeRoots: [],
  timeoutMs: 5000,
};

const WINDOWS_WSL_INTEROP: TargetConfig = {
  name: "win-host",
  label: "Windows Host",
  transport: "wsl-interop",
  sshCommand: "ssh",
  os: "windows",
  reposRoot: "X:\\workspace",
  worktreeRoots: [],
  timeoutMs: 5000,
};

describe("probeHostHygiene", () => {
  it("parses Linux SSH systemd user timers, failed units, recent errors, and gone branches", async () => {
    const { port, calls } = mockExec(() =>
      okResult(
        [
          "===SYSTEMD_AVAIL===\t1",
          "===SYSTEMD_UNIT_TYPES===\tservice,timer",
          "===SYSTEMD_TIMERS===\t6",
          "===SYSTEMD_FAILED===\tbackup-sync.service",
          "===SYSTEMD_FAILED===\tcleanup.timer",
          "===SYSTEMD_RECENT_ERR===\t4",
          "===GONE===\t/srv/repos/alpha\tok\t0",
          "===GONE===\t/srv/repos/beta\tok\t2",
          "===GONE===\t/srv/repos/gamma\tok\t5",
          "===GONE===\t/srv/repos/hooked\tfilter\t0",
          "===GONE===\t/srv/repos/other-owner\taccess-denied\t0",
          "===GONE===\t/srv/repos/corrupt\tfailed\t0",
        ].join("\n"),
      ),
    );

    const res = await probeHostHygiene(LINUX_SSH, { exec: port });
    assert.equal(res.online, true);
    assert.deepEqual(res.systemdUser, {
      available: true,
      unitTypes: ["service", "timer"],
      totalTimers: 6,
      failedUnitCount: 2,
      failedUnits: ["backup-sync.service", "cleanup.timer"],
      recentFailureCount: 4,
    });
    assert.deepEqual(res.goneBranches, {
      scannedCount: 3,
      totalGoneBranches: 7,
      skippedCount: 1,
      accessDeniedCount: 1,
      failedCount: 1,
      repos: [
        { path: "/srv/repos/gamma", goneCount: 5 },
        { path: "/srv/repos/beta", goneCount: 2 },
      ],
    });

    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh -s --/.exec(remoteCmd);
    assert.ok(match?.[1] !== undefined);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    assert.ok(decoded.includes("systemctl --user list-timers"));
    assert.ok(
      decoded.includes(
        "systemctl --user list-units --failed --type=service,timer --no-legend --no-pager --plain",
      ),
    );
    assert.ok(
      decoded.includes(
        "journalctl --user --since '24 hours ago' -p err --unit='*.service' --unit='*.timer' --no-pager -q -n 1000 -o json --output-fields=PRIORITY",
      ),
    );
    assert.ok(decoded.includes("printf \"===SYSTEMD_UNIT_TYPES===\\t%s\\n\" 'service,timer'"));
    assert.ok(decoded.includes("GIT_NO_LAZY_FETCH=1"));
    assert.ok(decoded.includes("config --show-scope --list --includes"));
    assert.ok(decoded.includes("for-each-ref --format="));
    assert.ok(decoded.includes("%(worktreepath)%09%(upstream:track)"));
  });

  it("normalizes systemdUnitTypes with deduplication and canonical ordering", () => {
    assert.deepEqual(normalizeSystemdUnitTypes(), [...DEFAULT_SYSTEMD_UNIT_TYPES]);
    assert.deepEqual(normalizeSystemdUnitTypes([]), ["service", "timer"]);
    assert.deepEqual(normalizeSystemdUnitTypes(["service", "timer", "scope"]), [
      "service",
      "timer",
      "scope",
    ]);
    assert.deepEqual(normalizeSystemdUnitTypes(["scope", "timer", "service", "scope"]), [
      "service",
      "timer",
      "scope",
    ]);
    assert.deepEqual(normalizeSystemdUnitTypes([...SYSTEMD_UNIT_TYPES].reverse()), [
      ...SYSTEMD_UNIT_TYPES,
    ]);
  });

  it("scopes Linux SSH and local Node systemd probes symmetrically for default and custom systemdUnitTypes", async () => {
    const customInput = ["scope", "timer", "service", "scope"] as const;
    const expectedTypes = ["service", "timer", "scope"] as const;

    const { port: sshPort, calls: sshCalls } = mockExec(() =>
      okResult(
        [
          "===SYSTEMD_AVAIL===\t1",
          "===SYSTEMD_UNIT_TYPES===\tscope,service,timer",
          "===SYSTEMD_TIMERS===\t3",
          "===SYSTEMD_FAILED===\ttransient-job.scope",
          "===SYSTEMD_RECENT_ERR===\t7",
        ].join("\n"),
      ),
    );

    const sshRes = await probeHostHygiene(
      { ...LINUX_SSH, reposRoot: undefined },
      { exec: sshPort, systemdUnitTypes: customInput },
    );
    assert.equal(sshRes.online, true);
    assert.deepEqual(sshRes.systemdUser, {
      available: true,
      unitTypes: [...expectedTypes],
      totalTimers: 3,
      failedUnitCount: 1,
      failedUnits: ["transient-job.scope"],
      recentFailureCount: 7,
    });

    const remoteCmd = sshCalls[0]?.args.at(-1) ?? "";
    const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh -s --/.exec(remoteCmd);
    assert.ok(match?.[1] !== undefined);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    assert.ok(
      decoded.includes(
        "systemctl --user list-units --failed --type=service,timer,scope --no-legend --no-pager --plain",
      ),
    );
    assert.ok(
      decoded.includes(
        "journalctl --user --since '24 hours ago' -p err --unit='*.service' --unit='*.timer' --unit='*.scope' --no-pager -q -n 1000 -o json --output-fields=PRIORITY",
      ),
    );
    assert.ok(
      decoded.includes("printf \"===SYSTEMD_UNIT_TYPES===\\t%s\\n\" 'service,timer,scope'"),
    );

    const localTarget: TargetConfig = {
      name: "local-linux",
      transport: "local",
      sshCommand: "ssh",
      os: "linux",
      worktreeRoots: [],
      timeoutMs: 5000,
    };

    const { port: defaultLocalPort, calls: defaultLocalCalls } = mockExec((call) => {
      if (call.file === "systemctl" && call.args.includes("list-timers")) {
        return okResult("Mon 2026-01-01 00:00:00 UTC 1h left n/a n/a sync.timer sync.service\n");
      }
      if (call.file === "systemctl") {
        return okResult("sync.service loaded failed failed Sync Service\n");
      }
      return okResult('{"PRIORITY":"3"}\n{"PRIORITY":"3"}\n');
    });

    const defaultLocalRes = await probeHostHygiene(localTarget, { exec: defaultLocalPort });
    assert.deepEqual(defaultLocalRes.systemdUser, {
      available: true,
      unitTypes: ["service", "timer"],
      totalTimers: 1,
      failedUnitCount: 1,
      failedUnits: ["sync.service"],
      recentFailureCount: 2,
    });
    assert.deepEqual(defaultLocalCalls[1]?.args, [
      "--user",
      "list-units",
      "--failed",
      "--type=service,timer",
      "--no-legend",
      "--no-pager",
      "--plain",
    ]);
    assert.deepEqual(defaultLocalCalls[2]?.args, [
      "--user",
      "--since",
      "24 hours ago",
      "-p",
      "err",
      "--unit=*.service",
      "--unit=*.timer",
      "--no-pager",
      "-q",
      "-n",
      "1000",
      "-o",
      "json",
      "--output-fields=PRIORITY",
    ]);

    const { port: customLocalPort, calls: customLocalCalls } = mockExec((call) => {
      if (call.file === "systemctl" && call.args.includes("list-timers")) {
        return okResult("Mon 2026-01-01 00:00:00 UTC 1h left n/a n/a sync.timer sync.service\n");
      }
      if (call.file === "systemctl") {
        return okResult("transient-job.scope loaded failed failed Transient Job\n");
      }
      return okResult('{"PRIORITY":"3"}\n');
    });

    const customLocalRes = await probeHostHygiene(localTarget, {
      exec: customLocalPort,
      systemdUnitTypes: customInput,
    });
    assert.deepEqual(customLocalRes.systemdUser, {
      available: true,
      unitTypes: [...expectedTypes],
      totalTimers: 1,
      failedUnitCount: 1,
      failedUnits: ["transient-job.scope"],
      recentFailureCount: 1,
    });
    assert.deepEqual(customLocalCalls[1]?.args, [
      "--user",
      "list-units",
      "--failed",
      "--type=service,timer,scope",
      "--no-legend",
      "--no-pager",
      "--plain",
    ]);
    assert.deepEqual(customLocalCalls[2]?.args, [
      "--user",
      "--since",
      "24 hours ago",
      "-p",
      "err",
      "--unit=*.service",
      "--unit=*.timer",
      "--unit=*.scope",
      "--no-pager",
      "-q",
      "-n",
      "1000",
      "-o",
      "json",
      "--output-fields=PRIORITY",
    ]);
  });

  it("flags recentFailureCapped when journal errors hit the 1000-entry cap", async () => {
    const { port } = mockExec(() =>
      okResult(
        [
          "===SYSTEMD_AVAIL===\t1",
          "===SYSTEMD_TIMERS===\t2",
          "===SYSTEMD_RECENT_ERR===\t1000",
        ].join("\n"),
      ),
    );
    const res = await probeHostHygiene({ ...LINUX_SSH, reposRoot: undefined }, { exec: port });
    assert.equal(res.systemdUser?.recentFailureCount, 1000);
    assert.equal(res.systemdUser?.recentFailureCapped, true);
  });

  it("fails soft when systemd user bus is unavailable on Linux and omits systemd on darwin", async () => {
    const { port: linuxPort } = mockExec(() =>
      okResult("===SYSTEMD_AVAIL===\t0\tFailed to connect to bus: No medium found\n"),
    );
    const linuxRes = await probeHostHygiene(
      { ...LINUX_SSH, reposRoot: undefined },
      { exec: linuxPort },
    );
    assert.equal(linuxRes.online, true);
    assert.equal(linuxRes.systemdUser?.available, false);
    assert.equal(linuxRes.systemdUser?.unitTypes, undefined);
    assert.match(linuxRes.systemdUser?.note ?? "", /Failed to connect to bus/);
    assert.equal(linuxRes.goneBranches, undefined);

    const { port: macPort, calls: macCalls } = mockExec(() =>
      okResult("===UNAVAILABLE===\t/srv/repos\n"),
    );
    const macRes = await probeHostHygiene(DARWIN_SSH, { exec: macPort });
    assert.equal(macRes.online, true);
    assert.equal(macRes.systemdUser, undefined);
    assert.equal(macRes.goneBranches?.unavailableRoot, "/srv/repos");
    assert.ok(macCalls[0]?.args.at(-1)?.includes("base64 -D"));
  });

  it("parses Windows VHDX, Scheduled Tasks, and safe.directory fail-soft over wsl-interop", async () => {
    const { port, calls } = mockExec((call) => {
      const script = decodeEncodedPowerShell(call);
      if (script.includes("Get-ScheduledTask")) {
        return okResult(
          JSON.stringify({
            vhdx: { label: "Ubuntu", fileName: "ext4.vhdx", sizeGb: 42.5, sparse: true },
            scheduledTasks: {
              available: true,
              totalCount: 4,
              runningCount: 1,
              unhealthyCount: 1,
              tasks: {
                name: "RepoSync",
                path: "\\Ops\\",
                state: "Ready",
                lastTaskResult: 1,
                lastRunTime: "2026-04-01T12:00:00.0000000Z",
                author: "OpsBot",
              },
              note: null,
            },
          }),
        );
      }
      return okResult(
        JSON.stringify({
          scannedCount: 2,
          totalGoneBranches: 3,
          skippedCount: 1,
          accessDeniedCount: 2,
          failedCount: 0,
          unavailableRoot: null,
          repos: { path: "X:\\workspace\\service-a", goneCount: 3 },
        }),
      );
    });

    const unicodeBreakout = "Ops'\u2018\u2019\u201A\u201B; Start-Process calc; $x=";
    const res = await probeHostHygiene(WINDOWS_WSL_INTEROP, {
      exec: port,
      taskAuthor: unicodeBreakout,
      includeHealthyTasks: false,
    });

    assert.equal(res.online, true);
    assert.equal(res.transport, "wsl-interop");
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.file, "pwsh.exe");
    assert.equal(calls[1]?.file, "pwsh.exe");
    assert.deepEqual(res.vhdx, {
      totalCount: 1,
      totalSizeGb: 42.5,
      files: [{ label: "Ubuntu", fileName: "ext4.vhdx", sizeGb: 42.5, sparse: true }],
    });
    assert.deepEqual(res.scheduledTasks, {
      available: true,
      totalCount: 4,
      runningCount: 1,
      unhealthyCount: 1,
      tasks: [
        {
          name: "RepoSync",
          path: "\\Ops\\",
          state: "Ready",
          lastTaskResult: 1,
          lastRunTime: "2026-04-01T12:00:00.0000000Z",
          author: "OpsBot",
        },
      ],
    });
    assert.deepEqual(res.goneBranches, {
      scannedCount: 2,
      totalGoneBranches: 3,
      skippedCount: 1,
      accessDeniedCount: 2,
      failedCount: 0,
      repos: [{ path: "X:\\workspace\\service-a", goneCount: 3 }],
    });

    const hostPs = decodeEncodedPowerShell(calls[0]);
    assert.ok(hostPs.includes("$env:LOCALAPPDATA"));
    assert.ok(hostPs.includes("HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss"));
    assert.ok(!hostPs.includes("Start-Process calc"));
    assert.ok(hostPs.includes(Buffer.from(unicodeBreakout, "utf8").toString("base64")));
    assert.ok(hostPs.includes("$includeHealthy = $false"));
    assert.ok(hostPs.includes("$healthyCodes = @(0, 267008, 267009, 267010, 267011)"));
    assert.ok(!hostPs.includes(".Actions"));

    const gonePs = decodeEncodedPowerShell(calls[1]);
    assert.ok(gonePs.includes("dubious ownership|safe\\.directory"));
    assert.ok(gonePs.includes("(filter\\.|lfs\\.extension\\.)"));
    assert.ok(gonePs.includes("'--format=%(worktreepath)%09%(upstream:track)'"));
    assert.ok(gonePs.includes("$global:LASTEXITCODE = 1"));
  });

  it("omits goneBranches on Windows when reposRoot is unset and rejects control chars in taskAuthor", async () => {
    const { port, calls } = mockExec(() =>
      okResult(
        JSON.stringify({
          vhdx: [],
          scheduledTasks: {
            available: false,
            totalCount: 0,
            runningCount: 0,
            unhealthyCount: 0,
            tasks: [],
            note: "Access is denied.",
          },
        }),
      ),
    );
    const noReposTarget: TargetConfig = { ...WINDOWS_WSL_INTEROP, reposRoot: undefined };
    const res = await probeHostHygiene(noReposTarget, {
      exec: port,
      includeHealthyTasks: true,
    });
    assert.equal(res.online, true);
    assert.equal(calls.length, 1);
    assert.equal(res.goneBranches, undefined);
    assert.equal(res.scheduledTasks?.available, false);
    assert.equal(res.scheduledTasks?.note, "Access is denied.");
    const ps = decodeEncodedPowerShell(calls[0]);
    assert.ok(ps.includes("$includeHealthy = $true"));

    const badAuthor = await probeHostHygiene(noReposTarget, {
      exec: port,
      taskAuthor: "bad\nauthor",
    });
    assert.equal(badAuthor.online, false);
    assert.match(badAuthor.error ?? "", /taskAuthor/i);
  });

  it("runs local Linux hygiene end-to-end matching SSH loopback while respecting filter hooks and worktrees", async () => {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-hygiene-"));
    const fakeGlobalCfg = join(tmpRoot, "empty.gitconfig");
    writeFileSync(fakeGlobalCfg, "", "utf8");
    const gitEnv = { GIT_CONFIG_GLOBAL: fakeGlobalCfg, GIT_CONFIG_NOSYSTEM: "1" };
    const env = {
      ...process.env,
      ...gitEnv,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    try {
      const originBare = join(tmpRoot, "origin.git");
      git(env, "init", "-q", "--bare", originBare);

      const reposDir = join(tmpRoot, "repos");
      const staleRepo = join(reposDir, "stale-repo");
      git(env, "init", "-q", "-b", "main", staleRepo);
      writeFileSync(join(staleRepo, "README.md"), "ok\n", "utf8");
      git(env, "-C", staleRepo, "add", "README.md");
      git(env, "-C", staleRepo, "commit", "-q", "-m", "init");
      git(env, "-C", staleRepo, "remote", "add", "origin", originBare);
      git(env, "-C", staleRepo, "push", "-q", "-u", "origin", "main");
      for (const br of ["feat/gone-a", "feat/gone-b", "feat/gone-wt"]) {
        git(env, "-C", staleRepo, "checkout", "-q", "-b", br);
        git(env, "-C", staleRepo, "push", "-q", "-u", "origin", br);
      }
      git(env, "-C", staleRepo, "checkout", "-q", "main");
      git(
        env,
        "-C",
        staleRepo,
        "worktree",
        "add",
        "-q",
        join(reposDir, "wt-linked"),
        "feat/gone-wt",
      );
      for (const br of ["feat/gone-a", "feat/gone-b", "feat/gone-wt"]) {
        git(env, "-C", staleRepo, "update-ref", "-d", `refs/remotes/origin/${br}`);
      }

      const markerPath = join(tmpRoot, "should-not-exist");
      const hookedRepo = join(reposDir, "hooked-repo");
      git(env, "init", "-q", "-b", "main", hookedRepo);
      git(env, "-C", hookedRepo, "config", "filter.evil.clean", `touch ${markerPath}`);

      const localExec: ExecPort = {
        execFile: (file, args, options) => {
          if (file === "systemctl") {
            return Promise.resolve({
              stdout: "",
              stderr: "Failed to connect to bus: test stub",
              exitCode: 1,
              timedOut: false,
            });
          }
          return nodeExecPort.execFile(file, args, {
            ...options,
            env: { ...(options.env ?? {}), ...gitEnv },
          });
        },
      };

      const localRes = await probeHostHygiene(
        {
          name: "local-hygiene",
          transport: "local",
          sshCommand: "ssh",
          os: "linux",
          reposRoot: reposDir,
          worktreeRoots: [],
          timeoutMs: 5000,
        },
        { exec: localExec },
      );

      assert.equal(localRes.online, true);
      assert.equal(existsSync(markerPath), false);
      assert.equal(localRes.systemdUser?.available, false);
      assert.deepEqual(localRes.goneBranches, {
        scannedCount: 1,
        totalGoneBranches: 2,
        skippedCount: 1,
        accessDeniedCount: 0,
        failedCount: 0,
        repos: [{ path: staleRepo, goneCount: 2 }],
      });

      const sshLoopbackExec: ExecPort = {
        execFile: (_file, args, options) =>
          nodeExecPort.execFile("sh", ["-c", args.at(-1) ?? ""], {
            ...options,
            env: { ...(options.env ?? {}), ...gitEnv },
          }),
      };
      const sshRes = await probeHostHygiene(
        {
          name: "ssh-hygiene",
          transport: "ssh",
          sshHost: "loopback",
          sshCommand: "ssh",
          os: "linux",
          reposRoot: reposDir,
          worktreeRoots: [],
          timeoutMs: 5000,
        },
        { exec: sshLoopbackExec },
      );

      assert.equal(sshRes.online, true);
      assert.deepEqual(sshRes.goneBranches, localRes.goneBranches);
      assert.equal(existsSync(markerPath), false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
