import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { inflateRawSync } from "node:zlib";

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

const okResult = (stdout: string): ExecResult => ({
  stdout,
  stderr: "",
  exitCode: 0,
  timedOut: false,
});

function decodePowerShell(calls: readonly RecordedCall[]): string {
  const remoteCmd = calls[0]?.args.at(-1) ?? "";
  const encMatch = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(remoteCmd);
  if (encMatch?.[1] !== undefined) {
    return Buffer.from(encMatch[1], "base64").toString("utf16le");
  }
  const compMatch = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(remoteCmd);
  assert.ok(compMatch?.[1] !== undefined);
  return inflateRawSync(Buffer.from(compMatch[1], "base64")).toString("utf8");
}

const isolatedGitEnv = (globalConfigPath: string) => ({
  GIT_CONFIG_GLOBAL: globalConfigPath,
  GIT_CONFIG_NOSYSTEM: "1",
});

const execWithEnv = (env: Readonly<Record<string, string>>): ExecPort => ({
  execFile: (file, args, options) =>
    nodeExecPort.execFile(file, args, { ...options, env: { ...(options.env ?? {}), ...env } }),
});

function git(env: NodeJS.ProcessEnv, ...args: string[]): void {
  execFileSync("git", args, { env });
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
    const { port, calls } = mockExec(() =>
      okResult(
        [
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
      ),
    );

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
    const { port } = mockExec(() =>
      okResult(
        JSON.stringify({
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
      ),
    );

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
    const { port } = mockExec(() =>
      okResult(
        [
          "101 node 18.5 524288 01:12:03",
          "202 dotnet 42.1 1048576 00:05:10",
          "303 bash 0.2 8192 02:00:00",
        ].join("\n"),
      ),
    );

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
    const { port: darwinPort, calls: darwinCalls } = mockExec(() =>
      okResult(
        "404 5.0 65536 00:01:00 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n",
      ),
    );
    const darwinRes = await probeActiveProcesses(DARWIN_SSH_TARGET, { exec: darwinPort });
    assert.equal(darwinRes.online, true);
    assert.equal(darwinRes.processes[0]?.name, "Google Chrome");
    assert.ok(darwinCalls[0]?.args.at(-1)?.includes("pid=,pcpu=,rss=,etime=,comm="));

    const { port: linuxPort } = mockExec(() =>
      okResult(
        ["405 kworker/0:1-events 0.4 0 02:10:00", "406 tmux: server 0.1 16384 04:00:00"].join("\n"),
      ),
    );
    const linuxRes = await probeActiveProcesses(LINUX_SSH_TARGET, { exec: linuxPort });
    assert.equal(linuxRes.processes[0]?.name, "kworker/0:1-events");
    assert.equal(linuxRes.processes[1]?.name, "tmux: server");
  });

  it("uses Floor for Windows elapsed hours and computes CPU utilization percentage", async () => {
    const { port, calls } = mockExec(() =>
      okResult(
        JSON.stringify([
          { pid: 10, name: "pwsh", cpuPercent: 4.5, memoryMb: 120.5, elapsed: "01:45:00" },
        ]),
      ),
    );

    const result = await probeActiveProcesses(WINDOWS_SSH_TARGET, { exec: port });
    assert.equal(result.online, true);
    assert.equal(result.processes[0]?.elapsed, "01:45:00");
    const ps = decodePowerShell(calls);
    assert.ok(ps.includes("[math]::Floor($span.TotalHours)"));
    assert.ok(ps.includes("/ $elapsedSec"));
  });
});

const PWSH_BINARY = "pwsh";

function workspaceFixture(t: TestContext, transport: TargetConfig["transport"]) {
  const root = mkdtempSync(join(os.tmpdir(), "host-inspect-workspaces-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const gitEnv = isolatedGitEnv(join(root, "empty.gitconfig"));
  const env = { ...process.env, ...gitEnv };
  const local = execWithEnv(gitEnv);
  const exec: ExecPort =
    transport === "ssh"
      ? { execFile: (_file, args, opts) => local.execFile("sh", ["-c", args.at(-1) ?? ""], opts) }
      : local;
  const target: TargetConfig = {
    ...LINUX_SSH_TARGET,
    transport,
    os: transport === "wsl-interop" ? "windows" : "linux",
    powershellCommand: PWSH_BINARY,
    timeoutMs: 15_000,
    reposRoot: join(root, "repos"),
    worktreeRoots: [],
  };
  function init(name: string): string {
    const repo = join(root, name);
    git(env, "init", "-q", "-b", "main", repo);
    return repo;
  }
  function committedRepo(name: string): string {
    const repo = init(name);
    writeFileSync(join(repo, "tracked"), "example\n");
    git(env, "-C", repo, "add", "tracked");
    git(
      env,
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "init",
    );
    return repo;
  }
  return { root, env, target, exec, init, committedRepo };
}

describe("probeGitWorkspaces", () => {
  const pwshError = spawnSync(PWSH_BINARY, ["--version"], {
    timeout: WINDOWS_SSH_TARGET.timeoutMs,
  }).error;
  for (const transport of ["local", "ssh", "wsl-interop"] as const) {
    const skip =
      transport === "wsl-interop" &&
      (pwshError as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    for (const overflow of [false, true]) {
      it(`${transport} reports truncated=${overflow} at maxRepos${overflow ? " + 1" : ""}`, {
        skip,
      }, async (t) => {
        const { target, exec, init } = workspaceFixture(t, transport);
        const first = init("repos/one");
        const second = init("repos/two");
        const worktreeRoots = [first];
        if (overflow) worktreeRoots.push(init("extra"));

        const result = await probeGitWorkspaces(
          { ...target, worktreeRoots },
          { exec, includeClean: true, maxRepos: 2 },
        );
        assert.equal(result.online, true, result.error);
        assert.equal(result.scannedCount, 2);
        assert.equal(result.failedCount, 0);
        assert.deepEqual(
          result.workspaces.map((ws) => ws.path),
          [first, second],
        );
        assert.equal(result.truncated, overflow);
        assert.equal(result.partial, overflow ? true : undefined);
      });
    }

    for (const name of ["dup", "dup/one"]) {
      it(`${transport} counts /dup and /${name}/ only once at the limit`, { skip }, async (t) => {
        const { root, target, exec, init } = workspaceFixture(t, transport);
        const repo = init(name);
        const result = await probeGitWorkspaces(
          { ...target, reposRoot: join(root, "dup"), worktreeRoots: [`${repo}/`] },
          { exec, includeClean: true, maxRepos: 1 },
        );
        assert.equal(result.online, true, result.error);
        assert.deepEqual(
          result.workspaces.map((ws) => ws.path),
          [repo],
        );
        assert.equal(result.truncated, false);
        assert.equal(result.partial, undefined);
      });
    }

    it(`${transport} detects overflow before filtering clean cross-user checkouts`, {
      skip,
    }, async (t) => {
      const { target, exec, init } = workspaceFixture(t, transport);
      init("repos/one");
      init("repos/two");
      const result = await probeGitWorkspaces(
        { ...target, allowCrossUserGitRepos: true },
        { exec, maxRepos: 1 },
      );
      assert.equal(result.scannedCount, 1);
      assert.deepEqual(result.workspaces, []);
      assert.equal(result.truncated, true);
      assert.equal(result.partial, true);
    });

    it(`${transport} diagnoses core.bare=true only for a broken checkout`, { skip }, async (t) => {
      const { root, env, target, exec, committedRepo } = workspaceFixture(t, transport);
      const checkout = committedRepo("repos/checkout");
      const origin = join(root, "repos/origin.git");
      const corrupt = join(root, "repos/corrupt");
      git(env, "clone", "-q", "--bare", checkout, origin);
      git(env, "-C", origin, "worktree", "add", "-q", corrupt, "main");
      writeFileSync(join(origin, "worktrees", "corrupt", "index"), "invalid");
      git(env, "-C", checkout, "config", "--local", "core.bare", "true");

      const result = await probeGitWorkspaces(target, { exec });
      assert.equal(result.online, true, result.error);
      assert.equal(result.scannedCount, 2);
      assert.equal(result.failedCount, 2);
      const [broken, unrelated] = result.workspaces;
      assert.equal(unrelated?.path, corrupt);
      assert.equal(unrelated.isWorktree, true);
      assert.ok(unrelated.error);
      assert.doesNotMatch(unrelated.error, /core\.bare/);
      assert.equal(broken?.path, checkout);
      assert.match(
        broken.error ?? "",
        /core\.bare=true.*if .*working tree.*git -C <repo> config --local core\.bare false/i,
      );
    });

    it(`${transport} avoids checkout advice for bare hubs with a gitfile or .git directory`, {
      skip,
    }, async (t) => {
      const { root, env, target, exec, committedRepo } = workspaceFixture(t, transport);
      const source = committedRepo("source");
      const pointer = join(root, "repos/pointer");
      const direct = join(root, "repos/direct");
      const directoryIndex = join(root, "repos/directory-index");
      git(env, "clone", "-q", "--bare", source, join(pointer, ".bare"));
      writeFileSync(join(pointer, ".git"), "gitdir: ./.bare\n");
      git(env, "clone", "-q", "--bare", source, join(direct, ".git"));
      git(env, "clone", "-q", "--bare", source, join(directoryIndex, ".git"));
      mkdirSync(join(directoryIndex, ".git/index"));

      for (const allowCrossUserGitRepos of [false, true]) {
        const result = await probeGitWorkspaces(
          { ...target, allowCrossUserGitRepos },
          { exec, includeClean: true },
        );
        assert.equal(result.online, true, result.error);
        assert.deepEqual(
          result.workspaces.map((ws) => ws.path),
          [direct, directoryIndex, pointer],
        );
        for (const ws of result.workspaces) {
          assert.doesNotMatch(ws.error ?? "", /core\.bare|bare-checkout/);
        }
      }
    });

    for (const allowCrossUserGitRepos of [false, true]) {
      it(`${transport} preserves the origin and diagnoses the effective bare scope (cross-user=${allowCrossUserGitRepos})`, {
        skip,
      }, async (t) => {
        const { root, env, target, exec, committedRepo } = workspaceFixture(t, transport);
        const local = committedRepo("repos/local checkout");
        const worktree = committedRepo("repos/worktree");
        const scopedLink = join(root, "repos/worktree-linked");
        const hub = join(root, "hub.git");
        const linked = join(root, "repos/linked");
        git(env, "clone", "-q", "--bare", local, hub);
        git(env, "-C", hub, "worktree", "add", "-q", linked, "main");
        for (const repo of [local, worktree]) {
          git(env, "-C", repo, "remote", "add", "origin", "https://example.test/acme/widget.git");
        }
        git(env, "-C", local, "config", "--local", "core.bare", "true");
        git(env, "-C", worktree, "config", "extensions.worktreeConfig", "true");
        git(env, "-C", worktree, "worktree", "add", "-q", "-b", "topic", scopedLink);
        git(env, "-C", worktree, "config", "--worktree", "core.bare", "true");
        git(env, "-C", scopedLink, "config", "--worktree", "core.bare", "true");

        const result = await probeGitWorkspaces(
          { ...target, allowCrossUserGitRepos },
          { exec, includeClean: true },
        );
        assert.equal(result.online, true, result.error);
        assert.equal(result.scannedCount, 4);
        const [healthy, brokenLocal, brokenWorktree, brokenLink] = result.workspaces;
        assert.equal(healthy?.path, linked);
        assert.equal(healthy.branch, "main", healthy.error);
        assert.equal(brokenLocal?.repoSlug, "acme/widget");
        assert.match(brokenLocal.error ?? "", /config --local core\.bare false/);
        assert.equal(brokenWorktree?.repoSlug, "acme/widget");
        assert.match(brokenWorktree.error ?? "", /config --worktree core\.bare false/);
        assert.equal(brokenLink?.path, scopedLink);
        assert.equal(brokenLink.isWorktree, true);
        assert.match(brokenLink.error ?? "", /config --worktree core\.bare false/);
        assert.equal(result.failedCount, 3);
      });
    }
  }

  it("retains PowerShell truncation if the probe times out before the first Git row", {
    skip: (pwshError as NodeJS.ErrnoException | undefined)?.code === "ENOENT",
  }, async (t) => {
    const { target, exec, init } = workspaceFixture(t, "wsl-interop");
    init("repos/one");
    init("repos/two");
    const firstLineOnly: ExecPort = {
      async execFile(file, args, options) {
        const res = await exec.execFile(file, args, options);
        assert.equal(res.exitCode, 0, res.stderr);
        return {
          ...res,
          stdout: res.stdout.split(/\r?\n/)[0] ?? "",
          timedOut: true,
          exitCode: null,
        };
      },
    };
    const result = await probeGitWorkspaces(target, { exec: firstLineOnly, maxRepos: 1 });
    assert.equal(result.truncated, true);
    assert.equal(result.partial, true);
    assert.equal(result.scannedCount, 0);
  });

  it("avoids guessing a config scope if a remote bare-checkout row is cut short", async () => {
    const { port } = mockExec(() => ({
      ...okResult(
        "===REPO===\t/srv/repos/flat\t0\tbare-checkout\t\t\t0\t0\t0\t\tacme/widget\twork",
      ),
      timedOut: true,
    }));
    const result = await probeGitWorkspaces(LINUX_SSH_TARGET, { exec: port });
    assert.equal(result.partial, true);
    assert.equal(result.workspaces[0]?.repoSlug, "acme/widget");
    assert.match(result.workspaces[0]?.error ?? "", /--show-scope --get core\.bare/);
  });

  it("parses remote atomic summary lines, verifies portable POSIX script, and reports partial results on timeout", async () => {
    const { port, calls } = mockExec(() =>
      okResult(
        [
          "===UNAVAILABLE===\t/srv/missing-root",
          "===REPO===\t/srv/workspace/acme/clean-repo\t0\tok\tmain\torigin/main\t0\t0\t0\t0",
          "===REPO===\t/srv/workspace/acme/stale-clean\t0\tok\tmain\torigin/main\t0\t0\t0\t3",
          "===REPO===\t/srv/workspace/acme/dirty-repo\t0\tok\tfeat/new-ui\torigin/feat/new-ui\t2\t1\t2\t",
          "===REPO===\t/srv/worktrees/acme/wt-fix\t1\tok\tfix/hotfix\t\t0\t0\t0\t",
          "===REPO===\t/srv/workspace/acme/broken\t0\texit-128\t\t\t0\t0\t0\t",
        ].join("\n"),
      ),
    );

    const filtered = await probeGitWorkspaces(LINUX_SSH_TARGET, {
      exec: port,
      includeClean: false,
    });
    assert.equal(filtered.online, true);
    assert.equal(filtered.scannedCount, 5);
    assert.equal(filtered.failedCount, 1);
    assert.deepEqual(filtered.unavailableRoots, ["/srv/missing-root"]);
    assert.equal(filtered.workspaces.length, 4);
    const staleClean = filtered.workspaces.find(
      (w) => w.path === "/srv/workspace/acme/stale-clean",
    );
    assert.equal(staleClean?.goneBranchCount, 3);
    const dirtyRepo = filtered.workspaces.find((w) => w.path === "/srv/workspace/acme/dirty-repo");
    assert.equal(dirtyRepo?.goneBranchCount, undefined);
    const wtFix = filtered.workspaces.find((w) => w.path === "/srv/worktrees/acme/wt-fix");
    assert.equal(wtFix?.goneBranchCount, undefined);

    const remoteCmd = calls[0]?.args.at(-1) ?? "";
    assert.ok(!remoteCmd.includes("\n"));
    const match = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d \| sh -s --/.exec(remoteCmd);
    assert.ok(match?.[1] !== undefined);
    const decoded = Buffer.from(match[1], "base64").toString("utf8");
    assert.ok(decoded.includes("GIT_NO_LAZY_FETCH=1"));
    assert.ok(decoded.includes("config --show-scope --list --includes"));
    assert.ok(decoded.includes("-c core.fsmonitor=false"));
    assert.ok(decoded.includes("--ignore-submodules=all"));
    assert.ok(decoded.includes("for-each-ref --format="));
    assert.ok(decoded.includes("%(worktreepath)%09%(upstream:track)"));
    assert.ok(decoded.includes('[ ! -L "$child" ]'));
    assert.ok(!decoded.includes("head -z"));
    assert.ok(!decoded.includes("sort -z"));
    assert.ok(!decoded.includes("xargs -0 -r"));

    const { port: darwinPort, calls: darwinCalls } = mockExec(() => okResult(""));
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
    assert.equal(partialRes.truncated, false);
    assert.equal(partialRes.workspaces.length, 1);
  });

  it("emits valid PowerShell walk, prefix filter guard, gone-branch count, and maxRepos for Windows SSH", async () => {
    const { port, calls } = mockExec(() =>
      okResult(
        [
          "===REPO===\tX:\\workspace\\demo\t0\tok\tfeat/win\torigin/feat/win\t1\t0\t1\t2",
          "===REPO===\tX:\\workspace\\denied\t0\taccess-denied\t\t\t0\t0\t0\t",
        ].join("\n"),
      ),
    );

    const result = await probeGitWorkspaces(WINDOWS_SSH_TARGET, {
      exec: port,
      maxRepos: 25,
    });
    assert.equal(result.online, true);
    assert.equal(result.workspaces[0]?.path, "X:\\workspace\\demo");
    assert.equal(result.workspaces[0]?.goneBranchCount, 2);
    assert.equal(result.workspaces[1]?.error, "git probe failed (access-denied)");
    assert.equal(result.failedCount, 1);

    const ps = decodePowerShell(calls);
    assert.ok(ps.includes("$roots = @('X:\\workspace')"));
    assert.ok(ps.includes("function Walk-Dir"));
    assert.ok(ps.includes("config --show-scope --list --includes"));
    assert.ok(ps.includes("(filter\\.|lfs\\.extension\\.)"));
    assert.ok(ps.includes("-c core.fsmonitor=false"));
    assert.ok(ps.includes("for-each-ref '--format=%(worktreepath)%09%(upstream:track)'"));
    assert.ok(ps.includes("$maxRepos = 25"));
  });

  it("executes generated POSIX script end-to-end and matches local results including clean upstream repos", async () => {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-e2e-"));
    const fakeGlobalCfg = join(tmpRoot, "empty.gitconfig");
    writeFileSync(fakeGlobalCfg, "", "utf8");
    const gitEnv = isolatedGitEnv(fakeGlobalCfg);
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
      const cleanRepo = join(reposDir, "clean");
      git(env, "init", "-q", "-b", "main", cleanRepo);
      writeFileSync(join(cleanRepo, "README.md"), "hello\n", "utf8");
      git(env, "-C", cleanRepo, "add", "README.md");
      git(env, "-C", cleanRepo, "commit", "-q", "-m", "init");
      git(env, "-C", cleanRepo, "remote", "add", "origin", originBare);
      git(env, "-C", cleanRepo, "push", "-q", "-u", "origin", "main");

      const dirtyRepo = join(reposDir, "dirty");
      git(env, "init", "-q", "-b", "feat/work", dirtyRepo);
      writeFileSync(join(dirtyRepo, "untracked.txt"), "x\n", "utf8");

      const goneOriginBare = join(tmpRoot, "gone-origin.git");
      git(env, "init", "-q", "--bare", goneOriginBare);
      const goneRepo = join(reposDir, "gone-branches");
      git(env, "init", "-q", "-b", "main", goneRepo);
      writeFileSync(join(goneRepo, "README.md"), "hello\n", "utf8");
      git(env, "-C", goneRepo, "add", "README.md");
      git(env, "-C", goneRepo, "commit", "-q", "-m", "init");
      git(env, "-C", goneRepo, "remote", "add", "origin", goneOriginBare);
      git(env, "-C", goneRepo, "push", "-q", "-u", "origin", "main");
      git(env, "-C", goneRepo, "checkout", "-q", "-b", "feat/stale-one");
      git(env, "-C", goneRepo, "push", "-q", "-u", "origin", "feat/stale-one");
      git(env, "-C", goneRepo, "checkout", "-q", "-b", "feat/stale-wt");
      git(env, "-C", goneRepo, "push", "-q", "-u", "origin", "feat/stale-wt");
      git(env, "-C", goneRepo, "checkout", "-q", "main");
      const linkedWt = join(tmpRoot, "linked-wt");
      git(env, "-C", goneRepo, "worktree", "add", "-q", linkedWt, "feat/stale-wt");
      git(env, "-C", goneRepo, "update-ref", "-d", "refs/remotes/origin/feat/stale-one");
      git(env, "-C", goneRepo, "update-ref", "-d", "refs/remotes/origin/feat/stale-wt");

      const localExec = execWithEnv(gitEnv);
      const sshLoopbackExec: ExecPort = {
        execFile: (_file, args, options) =>
          localExec.execFile("sh", ["-c", args.at(-1) ?? ""], options),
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

      assert.equal(localRes.scannedCount, 3);
      assert.equal(remoteRes.scannedCount, 3);
      assert.equal(localRes.workspaces.length, 2);
      assert.equal(remoteRes.workspaces.length, 2);
      const dirtySummary = remoteRes.workspaces.find((w) => w.path === dirtyRepo);
      assert.equal(dirtySummary?.dirtyCount, 1);
      assert.equal(dirtySummary?.goneBranchCount, 0);
      const goneSummary = remoteRes.workspaces.find((w) => w.path === goneRepo);
      assert.equal(goneSummary?.branch, "main");
      assert.equal(goneSummary?.goneBranchCount, 1);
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
    const gitEnv = isolatedGitEnv(fakeGlobalCfg);
    const initRepoWithConfig = (name: string, key: string): string => {
      const repo = join(tmpRoot, name);
      const env = { ...process.env, ...gitEnv };
      git(env, "init", "-q", "-b", "main", repo);
      git(env, "-C", repo, "config", key, `touch ${markerPath}`);
      return repo;
    };

    try {
      const fsmonRepo = initRepoWithConfig("fsmon-repo", "core.fsmonitor");
      const unicodeFilterRepo = initRepoWithConfig("unicode-filter-repo", "filter.a\u2028b.clean");
      const lfsExtRepo = initRepoWithConfig("lfs-ext-repo", "lfs.extension.evil.clean");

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
        exec: execWithEnv(gitEnv),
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
        ...okResult("local\tcore.bare=false\n"),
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

describe("probeGitWorkspaces dirty paths", () => {
  const byName = (a: string, b: string) => a.localeCompare(b);
  const PORCELAIN_HASH = "0".repeat(40);
  const ordinary = (path: string) =>
    `1 .M N... 100644 100644 100644 ${PORCELAIN_HASH} ${PORCELAIN_HASH} ${path}`;
  const porcelain = [
    "# branch.head main",
    ordinary("src/with space.ts"),
    `2 R. N... 100644 100644 100644 ${PORCELAIN_HASH} ${PORCELAIN_HASH} R100 new name.ts\told name.ts`,
    `u UU N... 100644 100644 100644 100644 ${PORCELAIN_HASH} ${PORCELAIN_HASH} ${PORCELAIN_HASH} conflict file.ts`,
    "? untracked file.txt",
    '? "notes-\\303\\251 \\"quoted\\".txt"',
  ].join("\n");
  const expectedPaths = [
    "src/with space.ts",
    "new name.ts",
    "conflict file.ts",
    "untracked file.txt",
    'notes-\u00e9 "quoted".txt',
  ];

  async function probeLocal(options: Parameters<typeof probeGitWorkspaces>[1]) {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-dirty-mock-"));
    try {
      execFileSync("git", ["init", "-q", join(tmpRoot, "repo")]);
      const { port, calls } = mockExec((call) =>
        okResult(call.args.includes("status") ? porcelain : ""),
      );
      const result = await probeGitWorkspaces(
        {
          name: "local-dirty",
          transport: "local",
          sshCommand: "ssh",
          os: "linux",
          reposRoot: tmpRoot,
          worktreeRoots: [],
          timeoutMs: 5000,
        },
        { ...options, exec: port },
      );
      return { workspace: result.workspaces[0], calls };
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  it("parses ordinary, rename, unmerged, untracked, spaced and quoted local paths", async () => {
    const { workspace, calls } = await probeLocal({ includeDirtyPaths: true });
    assert.equal(workspace?.dirtyCount, 5);
    assert.deepEqual(workspace?.dirtyPaths, expectedPaths);
    assert.equal(workspace?.dirtyPathsTruncated, false);
    assert.equal(calls.filter((c) => c.args.includes("status")).length, 1);
  });

  it("truncates local dirty paths at maxDirtyPaths and clamps values below 1", async () => {
    const capped = await probeLocal({ includeDirtyPaths: true, maxDirtyPaths: 2 });
    assert.deepEqual(capped.workspace?.dirtyPaths, expectedPaths.slice(0, 2));
    assert.equal(capped.workspace?.dirtyPathsTruncated, true);
    const clamped = await probeLocal({ includeDirtyPaths: true, maxDirtyPaths: 0 });
    assert.deepEqual(clamped.workspace?.dirtyPaths, expectedPaths.slice(0, 1));
  });

  it("adds no dirty-path keys by default", async () => {
    const { workspace } = await probeLocal({ maxDirtyPaths: 2 });
    assert.equal(workspace?.dirtyCount, 5);
    assert.ok(workspace !== undefined && !("dirtyPaths" in workspace));
    assert.ok(workspace !== undefined && !("dirtyPathsTruncated" in workspace));
  });

  it("reports the same dirty paths locally and from the generated POSIX scripts", async () => {
    const tmpRoot = mkdtempSync(join(os.tmpdir(), "host-inspect-dirty-e2e-"));
    const fakeGlobalCfg = join(tmpRoot, "empty.gitconfig");
    writeFileSync(fakeGlobalCfg, "", "utf8");
    const gitEnv = isolatedGitEnv(fakeGlobalCfg);
    const env = {
      ...process.env,
      ...gitEnv,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    try {
      const reposDir = join(tmpRoot, "repos");
      const repo = join(reposDir, "dirty repo");
      git(env, "init", "-q", "-b", "main", repo);
      const write = (name: string, text: string) => writeFileSync(join(repo, name), text, "utf8");
      const commit = (message: string) => {
        git(env, "-C", repo, "add", "-A");
        git(env, "-C", repo, "commit", "-q", "-m", message);
      };
      write("conflict file.txt", "base\n");
      write("old name.txt", "rename me\n");
      commit("base");
      git(env, "-C", repo, "checkout", "-q", "-b", "other");
      write("conflict file.txt", "other\n");
      commit("other");
      git(env, "-C", repo, "checkout", "-q", "main");
      write("conflict file.txt", "main\n");
      commit("main");
      assert.throws(() =>
        execFileSync("git", ["-C", repo, "merge", "-q", "other"], { env, stdio: "ignore" }),
      );
      renameSync(join(repo, "old name.txt"), join(repo, "new name.txt"));
      git(env, "-C", repo, "add", "old name.txt", "new name.txt");
      write("untracked notes-\u00e9.txt", "x\n");

      const localExec = execWithEnv(gitEnv);
      const sshLoopbackExec: ExecPort = {
        execFile: (_file, args, options) =>
          localExec.execFile("sh", ["-c", args.at(-1) ?? ""], options),
      };
      const base = {
        sshCommand: "ssh",
        os: "linux",
        reposRoot: reposDir,
        worktreeRoots: [],
        timeoutMs: 5000,
      } as const;

      for (const allowCrossUserGitRepos of [false, true]) {
        for (const maxDirtyPaths of [2, 25]) {
          const options = { includeDirtyPaths: true, maxDirtyPaths };
          const localRes = await probeGitWorkspaces(
            { ...base, name: "local", transport: "local", allowCrossUserGitRepos },
            { ...options, exec: localExec },
          );
          const remoteRes = await probeGitWorkspaces(
            { ...base, name: "remote", transport: "ssh", sshHost: "loop", allowCrossUserGitRepos },
            { ...options, exec: sshLoopbackExec },
          );
          const paths = ["conflict file.txt", "new name.txt", "untracked notes-\u00e9.txt"];
          const actual = localRes.workspaces[0]?.dirtyPaths ?? [];
          assert.deepEqual(
            [...actual].sort(byName),
            (maxDirtyPaths === 2 ? paths.slice(0, 2) : [...paths]).sort(byName),
          );
          assert.equal(localRes.workspaces[0]?.dirtyPathsTruncated, maxDirtyPaths === 2);
          assert.deepEqual(remoteRes.workspaces, localRes.workspaces);
        }
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
