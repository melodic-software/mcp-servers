import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CLI_VERSION,
  deriveRepoSlugFromPath,
  HELP_TEXT,
  type PreflightWorkspaceProbeResponse,
  runCli,
  toPreflightWorkspaceProbeV1,
  WORKSPACE_PROBE_SCHEMA_VERSION,
} from "./cli.ts";
import type { ResolvedHostInspectConfig } from "./config.ts";
import type { ExecPort } from "./exec.ts";
import type { GitWorkspacesResult } from "./probes/workspaces.ts";

function captureIo() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function sampleConfig(): ResolvedHostInspectConfig {
  return {
    source: "file",
    configPath: "/srv/config/targets.json",
    sshCommand: "ssh",
    defaultTimeoutMs: 8000,
    targets: [
      {
        name: "dev-wsl",
        label: "Dev (WSL)",
        transport: "wsl-exec",
        sshCommand: "ssh",
        wslDistro: "Ubuntu-26.04",
        wslCommand: "wsl.exe",
        os: "linux",
        reposRoot: "/srv/repos",
        worktreeRoots: ["/srv/worktrees"],
        timeoutMs: 8000,
      },
      {
        name: "peer-box",
        label: "Peer Box",
        transport: "ssh",
        sshHost: "peer-box",
        sshCommand: "ssh",
        os: "linux",
        reposRoot: "/srv/repos",
        worktreeRoots: [],
        timeoutMs: 8000,
      },
    ],
  };
}

describe("deriveRepoSlugFromPath", () => {
  it("extracts owner/repo from POSIX and Windows host-prefixed repo paths", () => {
    assert.equal(deriveRepoSlugFromPath("/srv/repos/github.com/acme/widget"), "acme/widget");
    assert.equal(deriveRepoSlugFromPath("X:\\ws\\github.com\\acme\\widget"), "acme/widget");
    assert.equal(deriveRepoSlugFromPath("/srv/worktrees/widget/feat-one"), undefined);
  });
});

describe("toPreflightWorkspaceProbeV1", () => {
  it("maps healthy workspaces, partial failures, and offline targets into preflight.workspace-probe.v1", () => {
    const results: GitWorkspacesResult[] = [
      {
        target: "dev-wsl",
        online: true,
        durationMs: 42,
        truncated: false,
        scannedCount: 3,
        failedCount: 0,
        unavailableRoots: ["/srv/missing"],
        workspaces: [
          {
            path: "/srv/repos/github.com/acme/widget",
            branch: "feat/demo",
            upstream: "origin/feat/demo",
            ahead: 1,
            behind: 0,
            dirtyCount: 2,
            isDetached: false,
            isWorktree: false,
          },
          {
            path: "/srv/worktrees/widget/feat-two",
            branch: "feat/two",
            ahead: 0,
            behind: 1,
            dirtyCount: 0,
            isDetached: true,
            isWorktree: true,
          },
          {
            path: "/srv/repos/github.com/acme/other",
            branch: "feat/other",
            ahead: 0,
            behind: 0,
            dirtyCount: 1,
            isDetached: false,
            isWorktree: false,
          },
        ],
      },
      {
        target: "peer-box",
        online: false,
        durationMs: 100,
        error: "Probe timed out before target responded.",
        truncated: false,
        scannedCount: 0,
        failedCount: 0,
        workspaces: [],
      },
    ];

    const mapped = toPreflightWorkspaceProbeV1(results, "acme/widget");
    assert.equal(mapped.schemaVersion, WORKSPACE_PROBE_SCHEMA_VERSION);
    assert.equal(mapped.workspaces.length, 2);
    assert.equal(mapped.workspaces[0]?.host, "dev-wsl");
    assert.equal(mapped.workspaces[0]?.repoSlug, "acme/widget");
    assert.equal(mapped.workspaces[0]?.dirtyCount, 2);
    assert.equal(mapped.workspaces[1]?.isWorktree, true);
    assert.equal(mapped.workspaces[1]?.isDetached, true);
    assert.equal(mapped.failures.length, 2);
    assert.deepEqual(mapped.failures[0], {
      source: "dev-wsl",
      reason: "unavailable roots: /srv/missing",
    });
    assert.deepEqual(mapped.failures[1], {
      source: "peer-box",
      reason: "Probe timed out before target responded.",
    });
  });
});

describe("host-inspect-cli", () => {
  it("prints help and version cleanly", async () => {
    const helpCap = captureIo();
    assert.equal(await runCli(["--help"], { io: helpCap.io }), 0);
    assert.equal(helpCap.getStdout(), HELP_TEXT);

    const verCap = captureIo();
    assert.equal(await runCli(["--version"], { io: verCap.io }), 0);
    assert.equal(verCap.getStdout(), `${CLI_VERSION}\n`);
  });

  it("lists configured targets including wslDistro for wsl-exec targets", async () => {
    const cap = captureIo();
    const code = await runCli(["targets"], {
      config: sampleConfig(),
      io: cap.io,
    });
    assert.equal(code, 0);
    const decoded = JSON.parse(cap.getStdout()) as {
      targets: { name: string; transport: string; wslDistro?: string }[];
    };
    assert.equal(decoded.targets.length, 2);
    assert.equal(decoded.targets[0]?.transport, "wsl-exec");
    assert.equal(decoded.targets[0]?.wslDistro, "Ubuntu-26.04");
  });

  it("emits preflight.workspace-probe.v1 with exit 0 when one target fails and one succeeds", async () => {
    const calls: { file: string; args: readonly string[]; timeoutMs: number }[] = [];
    const exec: ExecPort = {
      async execFile(file, args, options) {
        calls.push({ file, args, timeoutMs: options.timeoutMs });
        if (file === "wsl.exe") {
          return {
            stdout:
              "===REPO===\t/srv/repos/github.com/acme/widget\t0\tok\tfeat/cli\torigin/feat/cli\t1\t0\t3\t0\n",
            stderr: "",
            exitCode: 0,
            timedOut: false,
          };
        }
        return {
          stdout: "",
          stderr: "ssh: connect to host peer-box: Connection refused",
          exitCode: 255,
          timedOut: false,
        };
      },
    };

    const cap = captureIo();
    const code = await runCli(
      [
        "workspaces",
        "--format",
        "preflight-v1",
        "--repo-slug",
        "acme/widget",
        "--timeout-ms",
        "4000",
      ],
      { config: sampleConfig(), exec, io: cap.io },
    );

    assert.equal(code, 0);
    assert.equal(cap.getStderr(), "");
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.timeoutMs, 4000);
    assert.equal(calls[0]?.file, "wsl.exe");
    assert.deepEqual(calls[0]?.args.slice(0, 5), ["-d", "Ubuntu-26.04", "--exec", "sh", "-lc"]);

    const decoded = JSON.parse(cap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.equal(decoded.schemaVersion, "preflight.workspace-probe.v1");
    assert.equal(decoded.workspaces.length, 1);
    assert.equal(decoded.workspaces[0]?.host, "dev-wsl");
    assert.equal(decoded.workspaces[0]?.repoSlug, "acme/widget");
    assert.equal(decoded.workspaces[0]?.branch, "feat/cli");
    assert.equal(decoded.workspaces[0]?.dirtyCount, 3);
    assert.equal(decoded.failures.length, 1);
    assert.equal(decoded.failures[0]?.source, "peer-box");
    assert.match(decoded.failures[0]?.reason ?? "", /Connection refused/);
  });

  it("returns exit 2 for unknown flags, invalid format, and out-of-range bounds", async () => {
    for (const argv of [
      ["unknown"],
      ["workspaces", "--bogus"],
      ["workspaces", "--format", "yaml"],
      ["workspaces", "--timeout-ms", "10"],
      ["workspaces", "--max-repos", "9999"],
    ]) {
      const cap = captureIo();
      const code = await runCli(argv, { config: sampleConfig(), io: cap.io });
      assert.equal(code, 2, `Expected exit 2 for ${argv.join(" ")}`);
      assert.ok(cap.getStderr().length > 0);
    }
  });

  it("applies --repo-slug filter to --format json output", async () => {
    const exec: ExecPort = {
      async execFile() {
        return {
          stdout: [
            "===REPO===\t/srv/repos/github.com/acme/widget\t0\tok\tfeat/cli\torigin/feat/cli\t1\t0\t2\t0",
            "===REPO===\t/srv/repos/github.com/acme/other\t0\tok\tfeat/other\torigin/feat/other\t0\t0\t1\t0",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const cap = captureIo();
    const code = await runCli(
      ["workspaces", "--format", "json", "--target", "dev-wsl", "--repo-slug", "acme/widget"],
      { config: sampleConfig(), exec, io: cap.io },
    );

    assert.equal(code, 0);
    assert.equal(cap.getStderr(), "");
    const decoded = JSON.parse(cap.getStdout()) as {
      results: { target: string; workspaces: { path: string; branch: string }[] }[];
    };
    assert.equal(decoded.results.length, 1);
    assert.deepEqual(
      decoded.results[0]?.workspaces.map((ws) => ws.path),
      ["/srv/repos/github.com/acme/widget"],
    );
  });

  it("isolates a rejected ExecPort per target so healthy targets still succeed with exit 0", async () => {
    const exec: ExecPort = {
      async execFile(file) {
        if (file === "wsl.exe") {
          throw new Error("spawn wsl.exe ENOENT");
        }
        return {
          stdout:
            "===REPO===\t/srv/repos/github.com/acme/widget\t0\tok\tfeat/ok\torigin/feat/ok\t0\t0\t1\t0\n",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const cap = captureIo();
    const code = await runCli(
      ["workspaces", "--format", "preflight-v1", "--repo-slug", "acme/widget"],
      { config: sampleConfig(), exec, io: cap.io },
    );

    assert.equal(code, 0);
    const decoded = JSON.parse(cap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.equal(decoded.workspaces.length, 1);
    assert.equal(decoded.workspaces[0]?.host, "peer-box");
    assert.equal(decoded.failures.length, 1);
    assert.deepEqual(decoded.failures[0], {
      source: "dev-wsl",
      reason: "spawn wsl.exe ENOENT",
    });
  });

  it("matches repo-name fallback strictly below configured roots and reports underivable worktrees in failures", async () => {
    const exec: ExecPort = {
      async execFile() {
        return {
          stdout: [
            "===REPO===\t/srv/worktrees/other-repo/feat-branch\t1\tok\tfeat/other\t\t0\t0\t1\t",
            "===REPO===\t/srv/worktrees/feat-one\t1\tok\tfeat/one\t\t0\t0\t1\t",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const cap = captureIo();
    const code = await runCli(
      [
        "workspaces",
        "--format",
        "preflight-v1",
        "--target",
        "dev-wsl",
        "--repo-slug",
        "acme/worktrees",
      ],
      { config: sampleConfig(), exec, io: cap.io },
    );

    assert.equal(code, 0);
    const decoded = JSON.parse(cap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.equal(decoded.workspaces.length, 0);
    assert.equal(decoded.failures.length, 1);
    assert.match(decoded.failures[0]?.reason ?? "", /1 workspace\(s\) omitted from --repo-slug/);
  });

  it("matches owner/repo pairs across direct roots, unlisted hosts, and owner/repo/branch worktrees while rejecting repos/<repo>/<other>", async () => {
    const exec: ExecPort = {
      async execFile() {
        return {
          stdout: [
            "===REPO===\t/srv/repos/acme/widget\t0\tok\tfeat/direct\t\t0\t0\t1\t0",
            "===REPO===\t/srv/repos/git.example.com/acme/widget\t0\tok\tfeat/host\t\t0\t0\t1\t0",
            "===REPO===\t/srv/worktrees/acme/widget/feat-wt\t1\tok\tfeat/wt\t\t0\t0\t1\t",
            "===REPO===\t/srv/repos/widget/other\t0\tok\tfeat/wrong\t\t0\t0\t1\t0",
            "===REPO===\t/srv/worktrees/feat-orphan\t1\tok\tfeat/orphan\t\t0\t0\t1\t",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const preflightCap = captureIo();
    assert.equal(
      await runCli(
        [
          "workspaces",
          "--format",
          "preflight-v1",
          "--target",
          "dev-wsl",
          "--repo-slug",
          "acme/widget",
        ],
        { config: sampleConfig(), exec, io: preflightCap.io },
      ),
      0,
    );
    const preflight = JSON.parse(preflightCap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.deepEqual(
      preflight.workspaces.map((ws) => ws.path),
      [
        "/srv/repos/acme/widget",
        "/srv/repos/git.example.com/acme/widget",
        "/srv/worktrees/acme/widget/feat-wt",
      ],
    );
    assert.equal(preflight.failures.length, 1);
    assert.match(preflight.failures[0]?.reason ?? "", /1 workspace\(s\) omitted from --repo-slug/);

    const jsonCap = captureIo();
    assert.equal(
      await runCli(
        ["workspaces", "--format", "json", "--target", "dev-wsl", "--repo-slug", "acme/widget"],
        { config: sampleConfig(), exec, io: jsonCap.io },
      ),
      0,
    );
    const jsonOut = JSON.parse(jsonCap.getStdout()) as {
      results: { workspaces: { path: string }[]; omittedUnderivableCount?: number }[];
    };
    assert.deepEqual(
      jsonOut.results[0]?.workspaces.map((ws) => ws.path),
      preflight.workspaces.map((ws) => ws.path),
    );
    assert.equal(jsonOut.results[0]?.omittedUnderivableCount, 1);
  });

  it("reports only confirmed truncation and missing roots in preflight-v1 failures", async () => {
    const exec: ExecPort = {
      async execFile(_file, args) {
        return {
          stdout: [
            "===REPO===\t/srv/repos/github.com/acme/one\t0\tok\tfeat/1\t\t0\t0\t1\t0",
            "===REPO===\t/srv/repos/github.com/acme/two\t0\tok\tfeat/2\t\t0\t0\t1\t0",
            args.includes("peer-box") ? "===TRUNCATED===" : "",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };
    const config = sampleConfig();
    const cfg: ResolvedHostInspectConfig = {
      ...config,
      targets: [
        ...config.targets,
        {
          name: "implicit-local",
          transport: "local",
          sshCommand: "ssh",
          os: "linux",
          worktreeRoots: [],
          timeoutMs: 5000,
        },
      ],
    };

    const cap = captureIo();
    assert.equal(
      await runCli(["workspaces", "--format", "preflight-v1", "--max-repos", "2"], {
        config: cfg,
        exec,
        io: cap.io,
      }),
      0,
    );
    const decoded = JSON.parse(cap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.deepEqual(decoded.failures, [
      { source: "peer-box", reason: "scan stopped at 2 repositories; raise --max-repos" },
      { source: "implicit-local", reason: "no repository roots configured" },
    ]);
  });

  it("keeps bare checkouts in --repo-slug results and suggests splitting at the maximum", async () => {
    const exec: ExecPort = {
      async execFile() {
        return {
          stdout:
            "===TRUNCATED===\n===REPO===\t/srv/repos/flat\t0\tbare-checkout\t\t\t0\t0\t0\t\tacme/widget\tlocal\n",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };
    const cap = captureIo();
    assert.equal(
      await runCli(
        [
          "workspaces",
          "--format",
          "preflight-v1",
          "--target",
          "peer-box",
          "--max-repos",
          "500",
          "--repo-slug",
          "acme/widget",
        ],
        { config: sampleConfig(), exec, io: cap.io },
      ),
      0,
    );
    const result = JSON.parse(cap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.match(result.failures[0]?.reason ?? "", /500.*narrow.*split the target/);
    assert.doesNotMatch(result.failures[0]?.reason ?? "", /raise --max-repos/);
    assert.equal(result.workspaces[0]?.repoSlug, "acme/widget");
    assert.match(result.workspaces[0]?.error ?? "", /core\.bare=true/);
  });

  it("resolves flat and chezmoi worktrees deterministically via origin repoSlug with zero omitted warnings", async () => {
    const flatExec: ExecPort = {
      async execFile() {
        return {
          stdout: [
            "===REPO===\t/srv/worktrees/control-hub-ci-win\t1\tok\tfeat/ci-win\t\t1\t0\t2\t\tacme/control-hub",
            "===REPO===\t/srv/worktrees/dotfiles-ci-win\t1\tok\tfeat/dots\t\t0\t0\t1\t\tacme/dotfiles",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const flatCap = captureIo();
    assert.equal(
      await runCli(
        [
          "workspaces",
          "--format",
          "preflight-v1",
          "--target",
          "dev-wsl",
          "--repo-slug",
          "acme/control-hub",
        ],
        { config: sampleConfig(), exec: flatExec, io: flatCap.io },
      ),
      0,
    );
    const flatOut = JSON.parse(flatCap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.equal(flatOut.failures.length, 0);
    assert.equal(flatOut.workspaces.length, 1);
    assert.equal(flatOut.workspaces[0]?.path, "/srv/worktrees/control-hub-ci-win");
    assert.equal(flatOut.workspaces[0]?.repoSlug, "acme/control-hub");

    const slashExec: ExecPort = {
      async execFile() {
        return {
          stdout: "===REPO===\t/srv/worktrees/widget/feat/demo\t1\tok\tfeat/demo\t\t0\t0\t1\t\t\n",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };
    const slashBranchCap = captureIo();
    assert.equal(
      await runCli(
        [
          "workspaces",
          "--format",
          "preflight-v1",
          "--target",
          "dev-wsl",
          "--repo-slug",
          "acme/widget",
        ],
        { config: sampleConfig(), exec: slashExec, io: slashBranchCap.io },
      ),
      0,
    );
    const slashOut = JSON.parse(slashBranchCap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.equal(slashOut.failures.length, 0);
    assert.equal(slashOut.workspaces.length, 1);
    assert.equal(slashOut.workspaces[0]?.path, "/srv/worktrees/widget/feat/demo");
  });

  it("classifies filter-skipped flat worktrees cleanly by origin repoSlug without omitted warnings", async () => {
    const exec: ExecPort = {
      async execFile() {
        return {
          stdout: [
            "===REPO===\t/srv/worktrees/control-hub-ci-win\t1\tok\tfeat/ci-win\t\t0\t0\t1\t\tacme/control-hub",
            "===REPO===\t/srv/worktrees/knowledge-corpus-ci-win\t1\tfilter\t\t\t0\t0\t0\t\tacme/knowledge-corpus",
            "",
          ].join("\n"),
          stderr: "",
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const otherRepoCap = captureIo();
    assert.equal(
      await runCli(
        [
          "workspaces",
          "--format",
          "preflight-v1",
          "--target",
          "dev-wsl",
          "--repo-slug",
          "acme/control-hub",
        ],
        { config: sampleConfig(), exec, io: otherRepoCap.io },
      ),
      0,
    );
    const otherRepoOut = JSON.parse(otherRepoCap.getStdout()) as PreflightWorkspaceProbeResponse;
    assert.deepEqual(otherRepoOut.failures, []);
    assert.equal(otherRepoOut.workspaces.length, 1);
    assert.equal(otherRepoOut.workspaces[0]?.path, "/srv/worktrees/control-hub-ci-win");

    const skippedRepoCap = captureIo();
    assert.equal(
      await runCli(
        [
          "workspaces",
          "--format",
          "preflight-v1",
          "--target",
          "dev-wsl",
          "--repo-slug",
          "acme/knowledge-corpus",
        ],
        { config: sampleConfig(), exec, io: skippedRepoCap.io },
      ),
      0,
    );
    const skippedRepoOut = JSON.parse(
      skippedRepoCap.getStdout(),
    ) as PreflightWorkspaceProbeResponse;
    assert.deepEqual(skippedRepoOut.failures, []);
    assert.equal(skippedRepoOut.workspaces.length, 1);
    assert.equal(skippedRepoOut.workspaces[0]?.path, "/srv/worktrees/knowledge-corpus-ci-win");
    assert.equal(skippedRepoOut.workspaces[0]?.repoSlug, "acme/knowledge-corpus");
    assert.equal(skippedRepoOut.workspaces[0]?.branch, "(skipped)");
    assert.match(skippedRepoOut.workspaces[0]?.error ?? "", /filter\.\*/);
  });

  it("rejects malformed --repo-slug values with exit code 2", async () => {
    for (const badSlug of [
      "widget",
      "github.com/acme/widget",
      "-acme/widget",
      "acme/-widget",
      "--include-clean",
      "acme/..",
      "acme/wid get",
    ]) {
      const cap = captureIo();
      const code = await runCli(["workspaces", "--repo-slug", badSlug], {
        config: sampleConfig(),
        io: cap.io,
      });
      assert.equal(code, 2, `Expected exit 2 for --repo-slug ${badSlug}`);
      assert.match(cap.getStderr(), /Invalid --repo-slug/);
    }
  });

  it("returns exit 1 when an unknown --target is requested", async () => {
    const cap = captureIo();
    const code = await runCli(["workspaces", "--target", "does-not-exist"], {
      config: sampleConfig(),
      io: cap.io,
    });
    assert.equal(code, 1);
    assert.match(cap.getStderr(), /Unknown target/);
  });
});
