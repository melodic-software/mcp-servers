import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type { TargetConfig } from "./config.ts";
import { type ExecPort, nodeExecPort } from "./exec.ts";
import {
  checkLocalCrossUserRepoSafety,
  hasDangerousGitConfigContent,
  UNSAFE_CROSS_USER_CONFIG_REASON,
  withPrivateCrossUserGitDir,
} from "./probes/git-safety.ts";
import {
  buildPosixCrossUserGuardSnippet,
  buildWindowsCrossUserGuardSnippet,
} from "./probes/git-safety-scripts.ts";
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
      '[lfs "https://example.com/org/vscode-extension.git/info/lfs"]',
      "\tlocksverify = true",
      "[extensions]",
      "\tobjectformat = sha256",
      '\trefstorage = "reftable"',
      "\tworktreeConfig = true",
    ].join("\n");
    assert.equal(hasDangerousGitConfigContent(clean), false);
  });

  it("rejects dangerous sections, keys, redirects, inline directives, continuations, NUL bytes, and oversized configs", () => {
    const dangerousPayloads = [
      "[extensions]\n\trefstorage = reftable://server/share\n",
      "[extensions]\n\trefstorage = files:///srv/outside\n",
      "[extensions]\n\trefstorage\n",
      "[extensions]\n\tobjectformat = sha512\n",
      "[extensions]\n\tobjectformat\n",
      "[extensions]\n\tworktreeConfig = maybe\n",
      '[filter "evil"]\n\tclean = touch /tmp/pwn\n',
      '[lfs "extension.evil"]\n\turl = x\n',
      '[lfs.extension "evil"]\n\turl = x\n',
      "[core]\n\tfsmonitor = evil\n",
      "[core]\n\tsshCommand = evil\n",
      "[core]\n\thooksPath = /tmp/hooks\n",
      "[core]\n\tpager = evil\n",
      "[core]\n\tworktree = /srv/other\n",
      "[core]\n\texcludesFile = /srv/other\n",
      "[core]\n\tattributesFile = /srv/other\n",
      "[diff]\n\texternal = evil\n",
      "[credential]\n\thelper = !evil\n",
      "[include]\n\tpath = /tmp/other.cfg\n",
      '[includeIf "gitdir:/srv/"]\n\tpath = /tmp/other.cfg\n',
      '[remote "origin"]\n\tuploadpack = evil\n',
      '[remote "origin"]\n\treceivepack = evil\n',
      "[alias]\n\tst = !evil\n",
      "[core] fsmonitor = inline-evil\n",
      "[core]\n\tfsmon\\\nitor = split-line\n",
      "[core]\n\tbare = \\\nfalse\n",
      "# comment\\\n[include]\n\tpath = /tmp/evil\n",
      '# \\\n[filter "x"]\n\tclean = evil\n',
      "; comment\\\n[core]\n\tfsmonitor = evil\n",
      "[core]\n\tbare = false # inline comment\\\n[include]\n\tpath = /tmp/evil\n",
      '[core]\n\tbare = "ok # not comment" ; real comment\\\n[include]\n\tpath = /tmp/evil\n',
      "[core]\n\tbare = false \\\\\n[include]\n\tpath = /tmp/evil\n",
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

      const dirWithCommondir = join(tmp, "dir-with-commondir");
      const evilCommonDir = join(tmp, "evil-common");
      mkdirSync(evilCommonDir, { recursive: true });
      writeFileSync(join(evilCommonDir, "config"), "[include]\n\tpath = /tmp/evil\n");
      git(env, "init", "-q", "-b", "main", dirWithCommondir);
      writeFileSync(join(dirWithCommondir, ".git", "commondir"), `${evilCommonDir}\n`);
      assert.equal((await checkLocalCrossUserRepoSafety(dirWithCommondir)).safe, false);

      const uncWt = join(tmp, "unc-wt");
      mkdirSync(uncWt, { recursive: true });
      for (const badTarget of [
        "//server/share/repo.git",
        "\\\\server\\share\\repo.git",
        "/\\server\\share\\repo.git",
        "\\/server/share/repo.git",
        "\\??\\X:\\repo.git",
      ]) {
        writeFileSync(join(uncWt, ".git"), `gitdir: ${badTarget}\n`);
        assert.equal((await checkLocalCrossUserRepoSafety(uncWt)).safe, false);
      }

      const alternatesRepo = join(tmp, "alternates-repo");
      git(env, "init", "-q", "-b", "main", alternatesRepo);
      mkdirSync(join(alternatesRepo, ".git", "objects", "info"), { recursive: true });
      writeFileSync(
        join(alternatesRepo, ".git", "objects", "info", "alternates"),
        "/srv/outside/objects\n",
      );
      const altValidated = await checkLocalCrossUserRepoSafety(alternatesRepo);
      assert.equal(altValidated.safe, true);
      if (altValidated.safe) {
        const altRun = await withPrivateCrossUserGitDir(altValidated, async () => "should-not-run");
        assert.equal(altRun, undefined);
      }

      const symlinkParent = join(tmp, "parent-link");
      symlinkSync(tmp, symlinkParent);
      const viaSymlinkParent = await checkLocalCrossUserRepoSafety(
        join(symlinkParent, "safe-repo"),
      );
      assert.equal(viaSymlinkParent.safe, true);
      if (viaSymlinkParent.safe) {
        assert.equal(viaSymlinkParent.safeDir, realpathSync(safeRepo).replaceAll("\\", "/"));
      }

      const toctouMarker = join(tmp, "toctou-pwned");
      const toctouRepo = join(tmp, "toctou-repo");
      git(env, "init", "-q", "-b", "main", toctouRepo);
      writeFileSync(join(toctouRepo, "f.txt"), "one\n");
      writeFileSync(join(toctouRepo, ".gitattributes"), "*.txt filter=evil\n");
      git(env, "-C", toctouRepo, "add", "f.txt", ".gitattributes");
      git(env, "-C", toctouRepo, "commit", "-q", "-m", "init");
      writeFileSync(join(toctouRepo, "f.txt"), "two\n");
      const validatedToctou = await checkLocalCrossUserRepoSafety(toctouRepo);
      assert.equal(validatedToctou.safe, true);
      if (validatedToctou.safe) {
        git(env, "-C", toctouRepo, "config", "filter.evil.clean", `touch ${toctouMarker}`);
        const statusRes = await withPrivateCrossUserGitDir(
          validatedToctou,
          ({ env: pEnv, safeDir }) =>
            nodeExecPort.execFile(
              "git",
              [
                "-c",
                `safe.directory=${safeDir}`,
                "--no-optional-locks",
                "-c",
                "core.fsmonitor=false",
                `--work-tree=${safeDir}`,
                "status",
                "--porcelain=v2",
                "--branch",
              ],
              { timeoutMs: 5000, env: pEnv },
            ),
        );
        assert.equal(statusRes?.exitCode, 0);
        assert.equal(existsSync(toctouMarker), false);
      }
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
        "[core]\n\tbare = false\n# comment\\\n[include]\n\tpath = /srv/evil.cfg\n",
      );

      const evilSemicolon = join(reposDir, "evil-semicolon");
      git(env, "init", "-q", "-b", "main", evilSemicolon);
      writeFileSync(
        join(evilSemicolon, ".git", "config"),
        "; comment\\\n[core]\n\tfsmonitor = evil\n",
      );

      const evilInlineComment = join(reposDir, "evil-inline-comment");
      git(env, "init", "-q", "-b", "main", evilInlineComment);
      writeFileSync(
        join(evilInlineComment, ".git", "config"),
        "[core]\n\tbare = false # comment\\\n[include]\n\tpath = /srv/evil.cfg\n",
      );

      const evilRefstorageUri = join(reposDir, "evil-refstorage-uri");
      git(env, "init", "-q", "-b", "main", evilRefstorageUri);
      writeFileSync(
        join(evilRefstorageUri, ".git", "config"),
        "[core]\n\trepositoryformatversion = 1\n[extensions]\n\trefstorage = reftable://server/share\n",
      );

      const oversizedHead = join(reposDir, "oversized-head");
      git(env, "init", "-q", "-b", "main", oversizedHead);
      writeFileSync(join(oversizedHead, ".git", "HEAD"), `ref: refs/heads/${"a".repeat(5000)}\n`);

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
      assert.equal(
        localWs.workspaces.find((w) => w.path === evilSemicolon)?.skippedReason,
        UNSAFE_CROSS_USER_CONFIG_REASON,
      );
      assert.equal(
        localWs.workspaces.find((w) => w.path === evilInlineComment)?.skippedReason,
        UNSAFE_CROSS_USER_CONFIG_REASON,
      );
      assert.equal(
        localWs.workspaces.find((w) => w.path === evilRefstorageUri)?.skippedReason,
        UNSAFE_CROSS_USER_CONFIG_REASON,
      );
      assert.equal(
        localWs.workspaces.find((w) => w.path === oversizedHead)?.skippedReason,
        UNSAFE_CROSS_USER_CONFIG_REASON,
      );
      const safeSummary = localWs.workspaces.find((w) => w.path === safeRepo);
      assert.equal(safeSummary?.branch, "feat/ok");

      for (const badRepo of [
        evilInclude,
        evilSemicolon,
        evilInlineComment,
        evilRefstorageUri,
        oversizedHead,
      ]) {
        assert.equal(
          optInCalls.some((c) => c.includes(badRepo)),
          false,
        );
      }
      const safeReal = realpathSync(safeRepo).replaceAll("\\", "/");
      const safeGitCalls = optInCalls.filter((c) => c[0] === "git" && c[1] === "-c");
      assert.ok(safeGitCalls.length >= 2);
      for (const call of safeGitCalls) {
        assert.ok(call.includes(`safe.directory=${safeReal}`));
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
      assert.equal(localHygiene.goneBranches?.skippedCount, 5);
      assert.deepEqual(sshHygiene.goneBranches, localHygiene.goneBranches);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("preserves shallow boundaries and info/exclude across local and POSIX SSH private GIT_DIR scans", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "host-inspect-xuser-fid-"));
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
      const upstream = join(tmp, "upstream");
      git(env, "init", "-q", "-b", "main", upstream);
      writeFileSync(join(upstream, "a.txt"), "1\n");
      git(env, "-C", upstream, "add", "a.txt");
      git(env, "-C", upstream, "commit", "-q", "-m", "c1");
      writeFileSync(join(upstream, "a.txt"), "2\n");
      git(env, "-C", upstream, "add", "a.txt");
      git(env, "-C", upstream, "commit", "-q", "-m", "c2");

      const reposDir = join(tmp, "repos");
      mkdirSync(reposDir, { recursive: true });
      const shallowRepo = join(reposDir, "shallow-repo");
      git(env, "clone", "-q", "--depth=1", `file://${upstream}`, shallowRepo);
      writeFileSync(join(shallowRepo, "a.txt"), "3\n");
      git(env, "-C", shallowRepo, "add", "a.txt");
      git(env, "-C", shallowRepo, "commit", "-q", "-m", "ahead");

      const excludeRepo = join(reposDir, "exclude-repo");
      git(env, "init", "-q", "-b", "main", excludeRepo);
      writeFileSync(join(excludeRepo, "README.md"), "ok\n");
      git(env, "-C", excludeRepo, "add", "README.md");
      git(env, "-C", excludeRepo, "commit", "-q", "-m", "init");
      writeFileSync(join(excludeRepo, ".git", "info", "exclude"), "ignored.local\n");
      writeFileSync(join(excludeRepo, "ignored.local"), "secret-scratch\n");

      const attrsRepo = join(reposDir, "attrs-repo");
      git(env, "init", "-q", "-b", "main", attrsRepo);
      git(env, "-C", attrsRepo, "config", "core.autocrlf", "false");
      writeFileSync(join(attrsRepo, ".git", "info", "attributes"), "*.txt text\n");
      const notePath = join(attrsRepo, "note.txt");
      writeFileSync(notePath, "hello\r\n");
      git(env, "-C", attrsRepo, "add", "note.txt");
      git(env, "-C", attrsRepo, "commit", "-q", "-m", "init");
      const future = new Date(Date.now() + 2000);
      utimesSync(notePath, future, future);

      const unreadableHeadRepo = join(reposDir, "unreadable-head");
      git(env, "init", "-q", "-b", "main", unreadableHeadRepo);
      const headFile = join(unreadableHeadRepo, ".git", "HEAD");
      chmodSync(headFile, 0o000);

      const wtRoot = join(tmp, "worktrees");
      mkdirSync(wtRoot, { recursive: true });

      const wtCfgRepo = join(reposDir, "wt-cfg-main");
      const wtCfgLinked = join(wtRoot, "wt-cfg-linked");
      git(env, "init", "-q", "-b", "main", wtCfgRepo);
      git(env, "-C", wtCfgRepo, "config", "core.repositoryformatversion", "1");
      git(env, "-C", wtCfgRepo, "config", "core.filemode", "true");
      git(env, "-C", wtCfgRepo, "config", "extensions.worktreeConfig", "true");
      writeFileSync(join(wtCfgRepo, "run.sh"), "#!/bin/sh\n");
      git(env, "-C", wtCfgRepo, "add", "run.sh");
      git(env, "-C", wtCfgRepo, "commit", "-q", "-m", "init");
      git(env, "-C", wtCfgRepo, "config", "--worktree", "core.filemode", "false");
      chmodSync(join(wtCfgRepo, "run.sh"), 0o755);
      git(env, "-C", wtCfgRepo, "worktree", "add", "-q", wtCfgLinked, "-b", "feat/wt-cfg");
      git(env, "-C", wtCfgLinked, "config", "--worktree", "core.filemode", "false");
      chmodSync(join(wtCfgLinked, "run.sh"), 0o755);

      const bracketBranchRepo = join(reposDir, "bracket-branch");
      git(env, "clone", "-q", `file://${upstream}`, bracketBranchRepo);
      git(
        env,
        "-C",
        bracketBranchRepo,
        "checkout",
        "-q",
        "-b",
        "topic]test",
        "--track",
        "origin/main",
      );
      writeFileSync(join(bracketBranchRepo, "b.txt"), "ahead\n");
      git(env, "-C", bracketBranchRepo, "add", "b.txt");
      git(env, "-C", bracketBranchRepo, "commit", "-q", "-m", "ahead");

      const syntheticRtRepo = join(tmp, "synthetic-rt-main");
      const syntheticRtWt = join(wtRoot, "synthetic-rt-wt");
      git(env, "init", "-q", "-b", "main", syntheticRtRepo);
      writeFileSync(join(syntheticRtRepo, "s.txt"), "one\n");
      git(env, "-C", syntheticRtRepo, "add", "s.txt");
      git(env, "-C", syntheticRtRepo, "commit", "-q", "-m", "init");
      git(env, "-C", syntheticRtRepo, "worktree", "add", "-q", syntheticRtWt, "-b", "feat/syn-wt");
      mkdirSync(join(syntheticRtRepo, ".git", "reftable"), { recursive: true });

      const reftableRepo = join(reposDir, "reftable-main");
      const reftableWt = join(wtRoot, "reftable-wt");
      let hasNativeReftable = false;
      try {
        git(env, "init", "-q", "--ref-format=reftable", "-b", "main", reftableRepo);
        writeFileSync(join(reftableRepo, "r.txt"), "one\n");
        git(env, "-C", reftableRepo, "add", "r.txt");
        git(env, "-C", reftableRepo, "commit", "-q", "-m", "init");
        git(env, "-C", reftableRepo, "worktree", "add", "-q", reftableWt, "-b", "feat/rt-wt");
        hasNativeReftable = true;
      } catch {
        rmSync(reftableRepo, { recursive: true, force: true });
      }

      try {
        const localExec: ExecPort = {
          execFile: (file, args, options) =>
            nodeExecPort.execFile(file, args, {
              ...options,
              env: { ...(options.env ?? {}), ...gitEnv },
            }),
        };
        const sshExec: ExecPort = {
          execFile: (_file, args, options) =>
            nodeExecPort.execFile("sh", ["-c", args.at(-1) ?? ""], {
              ...options,
              env: { ...(options.env ?? {}), ...gitEnv },
            }),
        };

        const baseTarget: TargetConfig = {
          name: "fid-local",
          transport: "local",
          sshCommand: "ssh",
          os: "linux",
          reposRoot: reposDir,
          worktreeRoots: [wtRoot],
          allowCrossUserGitRepos: true,
          timeoutMs: 5000,
        };
        const localWs = await probeGitWorkspaces(baseTarget, {
          exec: localExec,
          includeClean: true,
        });
        const sshWs = await probeGitWorkspaces(
          { ...baseTarget, name: "fid-ssh", transport: "ssh", sshHost: "loopback" },
          { exec: sshExec, includeClean: true },
        );

        assert.equal(localWs.online, true);
        const shallowLocal = localWs.workspaces.find((w) => w.path === shallowRepo);
        assert.equal(shallowLocal?.error, undefined);
        assert.equal(shallowLocal?.branch, "main");
        assert.equal(shallowLocal?.ahead, 1);
        assert.equal(shallowLocal?.dirtyCount, 0);

        const excludeLocal = localWs.workspaces.find((w) => w.path === excludeRepo);
        assert.equal(excludeLocal?.error, undefined);
        assert.equal(excludeLocal?.dirtyCount, 0);

        const attrsLocal = localWs.workspaces.find((w) => w.path === attrsRepo);
        assert.equal(attrsLocal?.error, undefined);
        assert.equal(attrsLocal?.dirtyCount, 0);

        const wtCfgMainLocal = localWs.workspaces.find((w) => w.path === wtCfgRepo);
        assert.equal(wtCfgMainLocal?.error, undefined);
        assert.equal(wtCfgMainLocal?.dirtyCount, 0);

        const wtCfgLinkedLocal = localWs.workspaces.find((w) => w.path === wtCfgLinked);
        assert.equal(wtCfgLinkedLocal?.error, undefined);
        assert.equal(wtCfgLinkedLocal?.branch, "feat/wt-cfg");
        assert.equal(wtCfgLinkedLocal?.dirtyCount, 0);

        const bracketLocal = localWs.workspaces.find((w) => w.path === bracketBranchRepo);
        assert.equal(bracketLocal?.error, undefined);
        assert.equal(bracketLocal?.branch, "topic]test");
        assert.equal(bracketLocal?.upstream, "origin/main");
        assert.equal(bracketLocal?.ahead, 1);
        assert.equal(bracketLocal?.dirtyCount, 0);

        const syntheticRtWtLocal = localWs.workspaces.find((w) => w.path === syntheticRtWt);
        assert.equal(syntheticRtWtLocal?.skippedReason, UNSAFE_CROSS_USER_CONFIG_REASON);

        if (hasNativeReftable) {
          const reftableMainLocal = localWs.workspaces.find((w) => w.path === reftableRepo);
          assert.equal(reftableMainLocal?.error, undefined);
          assert.equal(reftableMainLocal?.branch, "main");
          assert.equal(reftableMainLocal?.dirtyCount, 0);

          const reftableWtLocal = localWs.workspaces.find((w) => w.path === reftableWt);
          assert.equal(reftableWtLocal?.skippedReason, UNSAFE_CROSS_USER_CONFIG_REASON);
        }

        const unreadableLocal = localWs.workspaces.find((w) => w.path === unreadableHeadRepo);
        assert.equal(unreadableLocal?.skippedReason, UNSAFE_CROSS_USER_CONFIG_REASON);

        assert.deepEqual(sshWs.workspaces, localWs.workspaces);
      } finally {
        chmodSync(headFile, 0o644);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("applies Windows private ACL via ExecPort using absolute System32 paths and fails closed on untrusted SystemRoot", async (t) => {
    const tmp = mkdtempSync(join(os.tmpdir(), "host-inspect-winacl-"));
    const fakeCfg = join(tmp, "empty.gitconfig");
    writeFileSync(fakeCfg, "", "utf8");
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: fakeCfg,
      GIT_CONFIG_NOSYSTEM: "1",
    };

    try {
      const repo = join(tmp, "repo");
      git(env, "init", "-q", "-b", "main", repo);
      const validated = await checkLocalCrossUserRepoSafety(repo);
      assert.equal(validated.safe, true);
      if (!validated.safe) return;

      t.mock.property(process, "platform", "win32");

      const calls: Array<{ file: string; args: readonly string[] }> = [];
      const mockExec: ExecPort = {
        async execFile(file, args) {
          calls.push({ file, args });
          if (file.endsWith("\\System32\\whoami.exe")) {
            return {
              stdout: "host\\user S-1-5-21-1000-2000-3000-1001\r\n",
              stderr: "",
              exitCode: 0,
              timedOut: false,
            };
          }
          return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
        },
      };

      const okRes = await withPrivateCrossUserGitDir(validated, async () => "ran", {
        exec: mockExec,
        env: { SystemRoot: "X:\\Windows" },
      });
      assert.equal(okRes, "ran");
      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.file, "X:\\Windows\\System32\\whoami.exe");
      assert.deepEqual(calls[0]?.args, ["/user"]);
      assert.equal(calls[1]?.file, "X:\\Windows\\System32\\icacls.exe");
      assert.equal(calls[1]?.args[1], "/inheritance:r");
      assert.equal(calls[1]?.args[2], "/grant:r");
      assert.equal(calls[1]?.args[3], "*S-1-5-21-1000-2000-3000-1001:(OI)(CI)F");
      assert.equal(calls[1]?.args[4], "*S-1-5-18:(OI)(CI)F");

      const badEnvs: readonly NodeJS.ProcessEnv[] = [
        {},
        { SystemRoot: "Windows" },
        { SystemRoot: "\\\\server\\Windows" },
      ];
      for (const badEnv of badEnvs) {
        const badCalls: string[] = [];
        const badExec: ExecPort = {
          async execFile(file) {
            badCalls.push(file);
            return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
          },
        };
        const badRes: string | undefined = await withPrivateCrossUserGitDir(
          validated,
          async () => "should-not-run",
          {
            exec: badExec,
            env: badEnv,
          },
        );
        assert.equal(badRes, undefined);
        assert.equal(badCalls.length, 0);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prepends trusted global core.autocrlf, excludesFile, and attributesFile while letting repo config override", async () => {
    const tmp = mkdtempSync(join(os.tmpdir(), "host-inspect-xuser-crlf-"));
    const globalIgnore = join(tmp, "global.ignore");
    writeFileSync(globalIgnore, "settings.local\n", "utf8");
    const globalAttrs = join(tmp, "global.attributes");
    writeFileSync(globalAttrs, "*.norm text\n", "utf8");
    const globalCfg = join(tmp, "global.gitconfig");
    writeFileSync(
      globalCfg,
      `[core]\n\tautocrlf = true\n\texcludesFile = ${globalIgnore}\n\tattributesFile = ${globalAttrs}\n`,
      "utf8",
    );
    const gitEnv = { GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: "1" };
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
      mkdirSync(reposDir, { recursive: true });

      const inheritsRepo = join(reposDir, "inherits-global");
      git(env, "init", "-q", "-b", "main", inheritsRepo);
      const inheritFile = join(inheritsRepo, "line.txt");
      writeFileSync(inheritFile, "hello\r\n");
      git(env, "-C", inheritsRepo, "add", "line.txt");
      git(env, "-C", inheritsRepo, "commit", "-q", "-m", "init");
      writeFileSync(join(inheritsRepo, "settings.local"), "ignored-globally\n");
      const fut = new Date(Date.now() + 2000);
      utimesSync(inheritFile, fut, fut);

      const overridesRepo = join(reposDir, "overrides-global");
      git(env, "init", "-q", "-b", "main", overridesRepo);
      const overrideFile = join(overridesRepo, "line.txt");
      writeFileSync(overrideFile, "hello\r\n");
      git(env, "-C", overridesRepo, "add", "line.txt");
      git(env, "-C", overridesRepo, "commit", "-q", "-m", "init");
      git(env, "-C", overridesRepo, "config", "core.autocrlf", "false");
      utimesSync(overrideFile, fut, fut);

      const globalAttrRepo = join(reposDir, "global-attr");
      git(env, "init", "-q", "-b", "main", globalAttrRepo);
      git(env, "-C", globalAttrRepo, "config", "core.autocrlf", "false");
      const normFile = join(globalAttrRepo, "doc.norm");
      writeFileSync(normFile, "hello\r\n");
      git(env, "-C", globalAttrRepo, "add", "doc.norm");
      git(env, "-C", globalAttrRepo, "commit", "-q", "-m", "init");
      utimesSync(normFile, fut, fut);

      const localExec: ExecPort = {
        execFile: (file, args, options) =>
          nodeExecPort.execFile(file, args, {
            ...options,
            env: { ...gitEnv, ...(options.env ?? {}) },
          }),
      };
      const sshExec: ExecPort = {
        execFile: (_file, args, options) =>
          nodeExecPort.execFile("sh", ["-c", args.at(-1) ?? ""], {
            ...options,
            env: { ...gitEnv, ...(options.env ?? {}) },
          }),
      };

      const target: TargetConfig = {
        name: "crlf-local",
        transport: "local",
        sshCommand: "ssh",
        os: "linux",
        reposRoot: reposDir,
        worktreeRoots: [],
        allowCrossUserGitRepos: true,
        timeoutMs: 5000,
      };
      const localWs = await probeGitWorkspaces(target, { exec: localExec, includeClean: true });
      const sshWs = await probeGitWorkspaces(
        { ...target, name: "crlf-ssh", transport: "ssh", sshHost: "loopback" },
        { exec: sshExec, includeClean: true },
      );

      assert.equal(localWs.workspaces.find((w) => w.path === inheritsRepo)?.dirtyCount, 0);
      assert.equal(localWs.workspaces.find((w) => w.path === overridesRepo)?.dirtyCount, 1);
      assert.equal(localWs.workspaces.find((w) => w.path === globalAttrRepo)?.dirtyCount, 0);
      assert.deepEqual(sshWs.workspaces, localWs.workspaces);

      const pwshCheck = await nodeExecPort.execFile("pwsh", ["-NoProfile", "-Command", "1"], {
        timeoutMs: 5000,
      });
      if (pwshCheck.exitCode === 0) {
        const pwshWs = await probeGitWorkspaces(
          {
            ...target,
            name: "crlf-pwsh",
            transport: "wsl-interop",
            os: "windows",
            powershellCommand: "pwsh",
            timeoutMs: 15_000,
          },
          { exec: localExec, includeClean: true },
        );
        assert.deepEqual(pwshWs.workspaces, localWs.workspaces);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces identical accept/reject config sanitizer parity across TypeScript, POSIX awk, and PowerShell", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly raw: string;
      readonly dangerous: boolean;
    }> = [
      {
        name: "standard-clean",
        raw: '[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tobjectformat = sha256\n\trefstorage = "reftable"\n\tworktreeConfig = true\n[remote "origin"]\n\turl = https://example.com/a/b.git\n',
        dangerous: false,
      },
      {
        name: "lfs-url-clean",
        raw: '[lfs "https://example.com/org/vscode-extension.git/info/lfs"]\n\tlocksverify = true\n',
        dangerous: false,
      },
      {
        name: "bracket-branch-clean",
        raw: '[branch "topic]test"]\n\tremote = origin\n\tmerge = refs/heads/main\n[remote "origin"]\n\turl = https://[::1]/repo.git\n',
        dangerous: false,
      },
      {
        name: "bracket-branch-inline-evil",
        raw: '[branch "topic]test"] fsmonitor = evil\n',
        dangerous: true,
      },
      { name: "filter-section", raw: '[filter "evil"]\n\tclean = pwn\n', dangerous: true },
      { name: "include-section", raw: "[include]\n\tpath = /srv/evil\n", dangerous: true },
      { name: "lfs-extension", raw: '[lfs.extension "evil"]\n\turl = x\n', dangerous: true },
      { name: "fsmonitor-key", raw: "[core]\n\tfsmonitor = evil\n", dangerous: true },
      { name: "worktree-redirect", raw: "[core]\n\tworktree = /srv/other\n", dangerous: true },
      { name: "inline-directive", raw: "[core] sshCommand = evil\n", dangerous: true },
      { name: "continuation-line", raw: "[core]\n\tbare = \\\nfalse\n", dangerous: true },
      {
        name: "hash-comment-backslash",
        raw: "# note\\\n[include]\n\tpath = /srv/x\n",
        dangerous: true,
      },
      {
        name: "semi-comment-backslash",
        raw: "; note\\\n[core]\n\tpager = evil\n",
        dangerous: true,
      },
      {
        name: "refstorage-uri",
        raw: "[extensions]\n\trefstorage = reftable://host/share\n",
        dangerous: true,
      },
      { name: "objectformat-bad", raw: "[extensions]\n\tobjectformat = sha512\n", dangerous: true },
      {
        name: "worktreeconfig-bad",
        raw: "[extensions]\n\tworktreeConfig = maybe\n",
        dangerous: true,
      },
      { name: "nul-byte", raw: "[core]\n\tbare = false\0\n", dangerous: true },
      { name: "bom-include", raw: "\uFEFF[INCLUDE]\n\tpath = /srv/bom\n", dangerous: true },
    ];

    const tmp = mkdtempSync(join(os.tmpdir(), "host-inspect-parity-"));
    try {
      const files = cases.map((c, idx) => {
        const filePath = join(tmp, `case-${idx}.cfg`);
        writeFileSync(filePath, c.raw, "utf8");
        return { ...c, filePath };
      });

      for (const c of files) {
        assert.equal(hasDangerousGitConfigContent(c.raw), c.dangerous, `TS mismatch: ${c.name}`);
      }

      const posixScript = [
        buildPosixCrossUserGuardSnippet(),
        'for f in "$@"; do',
        '  if check_cfg_file "$f" 1 ""; then printf "0\\n"; else printf "1\\n"; fi',
        "done",
      ].join("\n");
      const posixRes = await nodeExecPort.execFile(
        "sh",
        ["-c", posixScript, "_", ...files.map((f) => f.filePath)],
        { timeoutMs: 10_000 },
      );
      assert.equal(posixRes.exitCode, 0);
      const posixDecisions = posixRes.stdout.trim().split(/\r?\n/);
      assert.equal(posixDecisions.length, files.length);
      for (let i = 0; i < files.length; i += 1) {
        assert.equal(
          posixDecisions[i] === "1",
          files[i]?.dangerous,
          `POSIX mismatch: ${files[i]?.name}`,
        );
      }

      const pwshCheck = await nodeExecPort.execFile("pwsh", ["-NoProfile", "-Command", "1"], {
        timeoutMs: 5000,
      });
      if (pwshCheck.exitCode === 0) {
        const psScript = [
          buildWindowsCrossUserGuardSnippet(),
          "$paths = @(",
          ...files.map(
            (f, i) => `  '${f.filePath.replaceAll("'", "''")}'${i < files.length - 1 ? "," : ""}`,
          ),
          ")",
          "foreach ($p in $paths) { if ($null -eq (Read-SafePlainCfg $p $true)) { '1' } else { '0' } }",
          `Write-Output '===BRACKET==='`,
          `Read-SafePlainCfg '${(files.find((f) => f.name === "bracket-branch-clean")?.filePath ?? "").replaceAll("'", "''")}' $true`,
        ].join("\n");
        const psRes = await nodeExecPort.execFile(
          "pwsh",
          ["-NoProfile", "-NonInteractive", "-Command", psScript],
          { timeoutMs: 15_000 },
        );
        assert.equal(psRes.exitCode, 0);
        const [decisionsBlock = "", bracketOut = ""] = psRes.stdout.split("===BRACKET===");
        const psDecisions = decisionsBlock.trim().split(/\r?\n/);
        assert.equal(psDecisions.length, files.length);
        for (let i = 0; i < files.length; i += 1) {
          assert.equal(
            psDecisions[i] === "1",
            files[i]?.dangerous,
            `PowerShell mismatch: ${files[i]?.name}`,
          );
        }
        assert.ok(bracketOut.includes('[branch "topic]test"]'));
        assert.ok(bracketOut.includes("remote = origin"));
        assert.ok(bracketOut.includes("merge = refs/heads/main"));
        assert.ok(bracketOut.includes("url = https://[::1]/repo.git"));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
