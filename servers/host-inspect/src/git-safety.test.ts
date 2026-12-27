import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { TargetConfig } from "./config.ts";
import { type ExecPort, nodeExecPort } from "./exec.ts";
import {
  checkLocalCrossUserRepoSafety,
  hasDangerousGitConfigContent,
  UNSAFE_CROSS_USER_CONFIG_REASON,
} from "./probes/git-safety.ts";
import { probeHostHygiene } from "./probes/hygiene.ts";
import { probeGitWorkspaces } from "./probes/workspaces.ts";

function git(env: NodeJS.ProcessEnv, ...args: string[]): void {
  execFileSync("git", args, { env });
}

describe("hasDangerousGitConfigContent", () => {
  it("accepts clean standard git configs including normal remote LFS URLs", () => {
    const clean = [
      "[core]",
      "\trepositoryformatversion = 0",
      "\tfilemode = true",
      "\tbare = false",
      "\tlogallrefupdates = true",
      "\tautocrlf = false",
      '[remote "origin"]',
      "\turl = https://example.com/org/repo.git",
      "\tfetch = +refs/heads/*:refs/remotes/origin/*",
      '[branch "main"]',
      "\tremote = origin",
      "\tmerge = refs/heads/main",
      '[lfs "https://example.com/org/repo.git/info/lfs"]',
      "\tlocksverify = true",
    ].join("\n");
    assert.equal(hasDangerousGitConfigContent(clean), false);
  });

  it("rejects dangerous sections, keys, inline directives, continuations, NUL bytes, and oversized configs", () => {
    const dangerousPayloads = [
      '[filter "evil"]\n\tclean = touch /tmp/pwn\n',
      '[lfs "extension.evil"]\n\turl = x\n',
      "[core]\n\tfsmonitor = evil\n",
      "[core]\n\tsshCommand = evil\n",
      "[core]\n\thooksPath = /tmp/hooks\n",
      "[core]\n\tpager = evil\n",
      "[diff]\n\texternal = evil\n",
      "[credential]\n\thelper = !evil\n",
      "[include]\n\tpath = /tmp/other.cfg\n",
      '[includeIf "gitdir:/srv/"]\n\tpath = /tmp/other.cfg\n',
      '[remote "origin"]\n\tuploadpack = evil\n',
      '[remote "origin"]\n\treceivepack = evil\n',
      "[alias]\n\tst = !evil\n",
      "[core] fsmonitor = inline-evil\n",
      "[core]\n\tfsmon\\\nitor = split-line\n",
      "\uFEFF[INCLUDE]\n\tpath = /tmp/bom\n",
      "[core]\n\tbare = false\0\n",
      `[core]\n\t${"a".repeat(270_000)}\n`,
    ];

    for (const payload of dangerousPayloads) {
      assert.equal(
        hasDangerousGitConfigContent(payload),
        true,
        `Expected dangerous payload to be rejected: ${payload.slice(0, 60)}`,
      );
    }
  });
});

describe("checkLocalCrossUserRepoSafety", () => {
  it("allows safe canonical repos and linked worktrees while rejecting symlinks, traversal, and dangerous configs", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "host-inspect-xuser-"));
    const fakeCfg = join(tmp, "empty.gitconfig");
    writeFileSync(fakeCfg, "", "utf8");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: fakeCfg,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    try {
      const safeRepo = join(tmp, "safe-repo");
      git(env, "init", "-q", "-b", "main", safeRepo);
      writeFileSync(join(safeRepo, "a.txt"), "ok\n");
      git(env, "-C", safeRepo, "add", "a.txt");
      git(env, "-C", safeRepo, "commit", "-q", "-m", "init");

      const safeWt = join(tmp, "safe-wt");
      git(env, "-C", safeRepo, "worktree", "add", "-q", safeWt, "-b", "feat/wt");

      const resRepo = await checkLocalCrossUserRepoSafety(safeRepo);
      assert.equal(resRepo.safe, true);
      if (resRepo.safe) {
        assert.equal(resRepo.safeDir.includes("*"), false);
        assert.ok(resRepo.safeDir.endsWith("/safe-repo"));
      }

      const resWt = await checkLocalCrossUserRepoSafety(safeWt);
      assert.equal(resWt.safe, true);

      const badWtConfig = join(tmp, "bad-wt-cfg");
      git(env, "init", "-q", "-b", "main", badWtConfig);
      writeFileSync(join(badWtConfig, ".git", "config.worktree"), "[core]\n\tpager = evil\n");
      assert.equal((await checkLocalCrossUserRepoSafety(badWtConfig)).safe, false);

      const symlinkCfgRepo = join(tmp, "symlink-cfg");
      git(env, "init", "-q", "-b", "main", symlinkCfgRepo);
      const targetFile = join(tmp, "real-clean.cfg");
      writeFileSync(targetFile, "[core]\n\tbare = false\n");
      rmSync(join(symlinkCfgRepo, ".git", "config"));
      symlinkSync(targetFile, join(symlinkCfgRepo, ".git", "config"));
      assert.equal((await checkLocalCrossUserRepoSafety(symlinkCfgRepo)).safe, false);

      const traversalWt = join(tmp, "traversal-wt");
      mkdirSync(traversalWt, { recursive: true });
      writeFileSync(join(traversalWt, ".git"), "gitdir: ../safe-repo/.git\n");
      assert.equal((await checkLocalCrossUserRepoSafety(traversalWt)).safe, false);

      const escapingCommon = join(tmp, "escaping-common-wt");
      const fakeGitDir = join(tmp, "fake-gitdir");
      mkdirSync(escapingCommon, { recursive: true });
      mkdirSync(fakeGitDir, { recursive: true });
      writeFileSync(join(escapingCommon, ".git"), `gitdir: ${fakeGitDir}\n`);
      writeFileSync(join(fakeGitDir, "commondir"), "../safe-repo/.git\n");
      assert.equal((await checkLocalCrossUserRepoSafety(escapingCommon)).safe, false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("allowCrossUserGitRepos end-to-end enforcement", () => {
  it("scopes safe.directory strictly per safe repo, skips unsafe repos before running git, and matches POSIX SSH", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "host-inspect-xuser-e2e-"));
    const fakeCfg = join(tmp, "empty.gitconfig");
    writeFileSync(fakeCfg, "", "utf8");
    const gitEnv = { GIT_CONFIG_GLOBAL: fakeCfg, GIT_CONFIG_NOSYSTEM: "1" };
    const env = {
      ...process.env,
      ...gitEnv,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    };

    try {
      const reposDir = join(tmp, "repos");
      const safeRepo = join(reposDir, "safe");
      git(env, "init", "-q", "-b", "feat/ok", safeRepo);

      const evilInclude = join(reposDir, "evil-include");
      git(env, "init", "-q", "-b", "main", evilInclude);
      writeFileSync(
        join(evilInclude, ".git", "config"),
        "[core]\n\tbare = false\n[include]\n\tpath = /srv/evil.cfg\n",
      );

      const defaultCalls: string[][] = [];
      const recordingLocalExec = (bucket: string[][]): ExecPort => ({
        execFile: (file, args, options) => {
          bucket.push([file, ...args]);
          return nodeExecPort.execFile(file, args, {
            ...options,
            env: { ...(options.env ?? {}), ...gitEnv },
          });
        },
      });

      const defaultTarget: TargetConfig = {
        name: "default-local",
        transport: "local",
        sshCommand: "ssh",
        os: "linux",
        reposRoot: reposDir,
        worktreeRoots: [],
        timeoutMs: 5000,
      };
      await probeGitWorkspaces(defaultTarget, {
        exec: recordingLocalExec(defaultCalls),
        includeClean: true,
      });
      assert.equal(
        defaultCalls.some((c) => c.some((a) => a.includes("safe.directory"))),
        false,
      );

      const optInCalls: string[][] = [];
      const optInTarget: TargetConfig = { ...defaultTarget, allowCrossUserGitRepos: true };
      const localWs = await probeGitWorkspaces(optInTarget, {
        exec: recordingLocalExec(optInCalls),
        includeClean: true,
      });

      const evilSummary = localWs.workspaces.find((w) => w.path === evilInclude);
      assert.equal(evilSummary?.skippedReason, UNSAFE_CROSS_USER_CONFIG_REASON);
      const safeSummary = localWs.workspaces.find((w) => w.path === safeRepo);
      assert.equal(safeSummary?.branch, "feat/ok");

      assert.equal(
        optInCalls.some((c) => c.includes(evilInclude)),
        false,
      );
      const safeGitCalls = optInCalls.filter((c) => c[0] === "git");
      assert.ok(safeGitCalls.length >= 2);
      for (const call of safeGitCalls) {
        assert.ok(call.includes(`safe.directory=${safeRepo}`));
        assert.equal(call.includes("safe.directory=*"), false);
      }

      const sshLoopbackExec: ExecPort = {
        execFile: (_file, args, options) =>
          nodeExecPort.execFile("sh", ["-c", args.at(-1) ?? ""], {
            ...options,
            env: { ...(options.env ?? {}), ...gitEnv },
          }),
      };
      const sshTarget: TargetConfig = {
        ...optInTarget,
        name: "cross-user-ssh",
        transport: "ssh",
        sshHost: "loopback",
      };
      const sshWs = await probeGitWorkspaces(sshTarget, {
        exec: sshLoopbackExec,
        includeClean: true,
      });
      assert.deepEqual(sshWs.workspaces, localWs.workspaces);

      const localHygiene = await probeHostHygiene(optInTarget, {
        exec: {
          execFile: (file, args, options) => {
            if (file === "systemctl") {
              return Promise.resolve({
                stdout: "",
                stderr: "no bus",
                exitCode: 1,
                timedOut: false,
              });
            }
            return nodeExecPort.execFile(file, args, {
              ...options,
              env: { ...(options.env ?? {}), ...gitEnv },
            });
          },
        },
      });
      const sshHygiene = await probeHostHygiene(sshTarget, { exec: sshLoopbackExec });
      assert.equal(localHygiene.goneBranches?.scannedCount, 1);
      assert.equal(localHygiene.goneBranches?.skippedCount, 1);
      assert.deepEqual(sshHygiene.goneBranches, localHygiene.goneBranches);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
