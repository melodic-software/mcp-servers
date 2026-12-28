import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CLI_VERSION, runCli } from "./cli.ts";
import type { GitHubPort } from "./port-types.ts";
import {
  campaignIssue,
  campaignSnapshot,
  linkedIssue,
  TEST_PARENT_NUMBER,
} from "./test-support/campaign.ts";
import { TEST_CONFIG, TEST_REPOSITORY, TEST_WORKFLOW } from "./test-support/config.ts";
import { createFakeGitHub } from "./test-support/github-port.ts";

const OPT_INS = { allowDispatch: true, allowDelete: true };

function createFakeGitHubPort(
  options: {
    readonly timedOut?: boolean;
    readonly capturedBodies?: string[];
    readonly capturedInputs?: Record<string, string>[];
  } = {},
): GitHubPort {
  const { port } = createFakeGitHub({ workflowRunId: 1234 });
  return {
    ...port,
    async getRepositoryMetadata(req) {
      return {
        id: req.repository === "acme/lib-a" ? 501 : 500,
        visibility: "private",
        isPrivate: true,
      };
    },
    async dispatchWorkflow(req) {
      options.capturedInputs?.push({ ...req.inputs });
      return port.dispatchWorkflow(req);
    },
    async createIssue(req) {
      options.capturedBodies?.push(req.body);
      return { number: 88, url: "https://github.com/acme/demo-app/issues/88" };
    },
    async watchRun(req) {
      return {
        timedOut: Boolean(options.timedOut),
        event: options.timedOut ? null : { source: "run-status-check", runId: req.runId },
      };
    },
  };
}

describe("cloud-delegate CLI", () => {
  it("prints help and --version and exits 0", async () => {
    let stdout = "";
    assert.equal(
      await runCli(["--help"], {
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
        },
      }),
      0,
    );
    assert.match(stdout, /Usage:/);

    let verOut = "";
    assert.equal(
      await runCli(["--version"], {
        io: {
          stdout: (t) => {
            verOut += t;
          },
          stderr: () => {},
        },
      }),
      0,
    );
    assert.equal(verOut.trim(), `cloud-delegate ${CLI_VERSION}`);
  });

  it("supports --body-file -, markdown --body values, and --fail-on-timeout exit code 124", async () => {
    const bodies: string[] = [];
    const github = createFakeGitHubPort({ timedOut: true, capturedBodies: bodies });

    let stdout = "";
    const code1 = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "Brief", "--body-file", "-"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github,
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
          readStdin: async () => "-- heading from stdin",
        },
      },
    );
    assert.equal(code1, 0);
    assert.equal(bodies[0], "-- heading from stdin");
    assert.equal(JSON.parse(stdout).issue.number, 88);

    const code2 = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "DashBody", "--body", "---\nfrontmatter"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github,
        io: { stdout: () => {}, stderr: () => {} },
      },
    );
    assert.equal(code2, 0);
    assert.equal(bodies[1], "---\nfrontmatter");

    let timeoutOut = "";
    const timeoutCode = await runCli(
      ["await", "--repo", "acme/demo-app", "--kind", "run", "--id", "1234", "--fail-on-timeout"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github,
        io: {
          stdout: (t) => {
            timeoutOut += t;
          },
          stderr: () => {},
        },
      },
    );
    assert.equal(timeoutCode, 124);
    assert.equal(JSON.parse(timeoutOut).timedOut, true);
  });

  it("returns exit code 2 for unknown flags/commands and requires --confirm for delete", async () => {
    let errFlag = "";
    assert.equal(
      await runCli(["targets", "--bogus-flag"], {
        config: TEST_CONFIG,
        ...OPT_INS,
        github: createFakeGitHubPort(),
        io: {
          stdout: () => {},
          stderr: (t) => {
            errFlag += t;
          },
        },
      }),
      2,
    );
    assert.equal(JSON.parse(errFlag).code, "USAGE");

    let errConfirm = "";
    assert.equal(
      await runCli(["delete", "--repo", "acme/demo-app", "--run", "1234"], {
        config: TEST_CONFIG,
        ...OPT_INS,
        github: createFakeGitHubPort(),
        io: {
          stdout: () => {},
          stderr: (t) => {
            errConfirm += t;
          },
        },
      }),
      1,
    );
    assert.equal(JSON.parse(errConfirm).code, "CONFIRMATION_REQUIRED");
    assert.match(JSON.parse(errConfirm).hint, /--confirm/);

    let okDelete = "";
    assert.equal(
      await runCli(["delete", "--repo", "acme/demo-app", "--run", "1234", "--confirm"], {
        config: TEST_CONFIG,
        ...OPT_INS,
        github: createFakeGitHubPort(),
        io: {
          stdout: (t) => {
            okDelete += t;
          },
          stderr: () => {},
        },
      }),
      0,
    );
    assert.equal(JSON.parse(okDelete).deleted, true);
  });

  it("refuses dispatch, delegate, cancel and delete without their own opt-in", async () => {
    const target = ["--repo", TEST_REPOSITORY];
    const commands = [
      ["dispatch", ...target, "--workflow", TEST_WORKFLOW],
      ["delegate", ...target, "--title", "Task"],
      ["cancel", ...target, "--run", "7"],
      ["delete", ...target, "--run", "7", "--confirm"],
    ];
    const { port, calls } = createFakeGitHub();
    for (const argv of commands) {
      const written: string[] = [];
      const io = { stdout: () => {}, stderr: (text: string) => void written.push(text) };
      assert.equal(await runCli(argv, { config: TEST_CONFIG, github: port, io }), 1);
      const { code, reasons } = JSON.parse(written.join(""));
      assert.deepEqual([code, reasons[0].code], ["POLICY_DENIED", "NOT_ENABLED"]);
    }
    assert.deepEqual(calls, []);
  });

  it("does not read a false value as an opt-in, or accept one command's opt-in on another", async () => {
    const { port, calls } = createFakeGitHub();
    const cancel = ["cancel", "--repo", TEST_REPOSITORY, "--run", "7"];
    const io = { stdout: () => {}, stderr: () => {} };
    for (const flag of ["--allow-dispatch=false", "--allow-delete"]) {
      const code = await runCli([...cancel, flag], { config: TEST_CONFIG, github: port, io });
      assert.equal(code, 2);
    }
    assert.deepEqual(calls, []);
    assert.equal(
      await runCli([...cancel, "--allow-dispatch"], { config: TEST_CONFIG, github: port, io }),
      0,
    );
    assert.deepEqual(calls, ["gh.cancel:7"]);
  });

  it("warns about an unknown config key on stderr and still runs", async () => {
    const written: string[] = [];
    const code = await runCli(["targets"], {
      fs: {
        readFile: async () =>
          JSON.stringify({ repositories: [TEST_REPOSITORY], factCommand: ["facts"] }),
      },
      env: { get: () => undefined, homedir: () => "/srv/home" },
      io: { stdout: () => {}, stderr: (text) => void written.push(text) },
    });
    assert.equal(code, 0);
    assert.match(written.join(""), /unknown keys.*factCommand/);
  });

  it("rejects awaiting an issue as a usage error", async () => {
    let stderr = "";
    const code = await runCli(
      ["await", "--repo", "acme/demo-app", "--kind", "issue", "--id", "9"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github: createFakeGitHubPort(),
        io: {
          stdout: () => {},
          stderr: (t) => {
            stderr += t;
          },
        },
      },
    );
    assert.equal(code, 2);
    assert.match(stderr, /Issues cannot be awaited/);
  });

  it("reads --body-file through injected fs/io ports without touching the real filesystem", async () => {
    const bodies: string[] = [];
    const github = createFakeGitHubPort({ capturedBodies: bodies });

    const codeViaIo = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "IoBody", "--body-file", "brief.md"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github,
        io: {
          stdout: () => {},
          stderr: () => {},
          readFile: async (filePath) => `loaded:${filePath}`,
        },
      },
    );
    assert.equal(codeViaIo, 0);
    assert.equal(bodies[0], "loaded:brief.md");

    const codeViaFs = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "FsBody", "--body-file", "spec.md"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github,
        fs: { readFile: async (filePath) => (filePath === "spec.md" ? "from-fs-port" : undefined) },
        io: { stdout: () => {}, stderr: () => {} },
      },
    );
    assert.equal(codeViaFs, 0);
    assert.equal(bodies[1], "from-fs-port");

    let missingErr = "";
    const codeMissing = await runCli(
      ["delegate", "--repo", "acme/demo-app", "--title", "Missing", "--body-file", "absent.md"],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github,
        fs: { readFile: async () => undefined },
        io: {
          stdout: () => {},
          stderr: (t) => {
            missingErr += t;
          },
        },
      },
    );
    assert.equal(codeMissing, 2);
    assert.equal(JSON.parse(missingErr).code, "USAGE");
  });

  it("forwards repeatable --context-repo and --prefetch-url flags on dispatch", async () => {
    const capturedInputs: Record<string, string>[] = [];
    let stdout = "";
    const code = await runCli(
      [
        "dispatch",
        "--repo",
        "acme/demo-app",
        "--workflow",
        "on-ad-hoc-agent.yml",
        "--context-repo",
        "acme/lib-a",
        "--prefetch-url",
        "https://docs.github.com/en/actions",
      ],
      {
        config: TEST_CONFIG,
        ...OPT_INS,
        github: createFakeGitHubPort({ capturedInputs }),
        io: {
          stdout: (t) => {
            stdout += t;
          },
          stderr: () => {},
        },
      },
    );
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).workflowRunId, 1234);
    assert.equal(capturedInputs[0]?.context_repos, "acme/lib-a");
    assert.equal(capturedInputs[0]?.context_repo_ids, "501");
    assert.equal(capturedInputs[0]?.prefetch_urls, "https://docs.github.com/en/actions");
  });
});

describe("campaign-status", () => {
  async function runCampaign(
    argv: readonly string[],
    state: Parameters<typeof createFakeGitHub>[0] = {},
  ) {
    const written = { stdout: "", stderr: "" };
    const exitCode = await runCli(["campaign-status", ...argv], {
      config: TEST_CONFIG,
      github: createFakeGitHub(state).port,
      io: {
        stdout: (text) => {
          written.stdout += text;
        },
        stderr: (text) => {
          written.stderr += text;
        },
      },
    });
    return { exitCode, ...written };
  }
  const TARGET = ["--repo", TEST_REPOSITORY, "--issue", String(TEST_PARENT_NUMBER)];

  it("prints a readable summary with every reason by default", async () => {
    const { exitCode, stdout } = await runCampaign(TARGET, {
      issuesWithRun: [13],
      campaign: campaignSnapshot(
        [
          campaignIssue(11),
          campaignIssue(12, { blockedBy: [linkedIssue(11), linkedIssue(12)] }),
          campaignIssue(13, { labels: ["session-owned"], unreadableBlockerCount: 1 }),
          campaignIssue(14, { state: "CLOSED" }),
        ],
        { unreadableSubIssueCount: 2 },
      ),
    });
    assert.equal(exitCode, 0);
    assert.equal(
      stdout,
      `acme/demo-app#10 Campaign (OPEN)

Ready to start (1)
  acme/demo-app#11 Task 11

Blocked (1)
  acme/demo-app#12 Task 12
    waits for acme/demo-app#11, acme/demo-app#12
    dependency cycle: acme/demo-app#12

In flight (1)
  acme/demo-app#13 Task 13
    active run https://github.com/acme/demo-app/actions/runs/4001
    label session-owned
    waits for 1 issue that cannot be read

Done (1)
  acme/demo-app#14 Task 14

Warnings
  2 sub-issues cannot be read
`,
    );
  });

  it("keeps terminal control characters in a title out of the summary", async () => {
    const { stdout } = await runCampaign(TARGET, {
      campaign: campaignSnapshot([
        campaignIssue(11, { title: "Fix\u001b[2J\nBlocked \u202e(9)\u2028end" }),
      ]),
    });
    assert.ok(stdout.includes("acme/demo-app#11 Fix [2J Blocked  (9) end\n"));
  });

  it("prints JSON with --json", async () => {
    const { stdout } = await runCampaign([...TARGET, "--json"]);
    assert.deepEqual(JSON.parse(stdout).readyToStart, []);
  });

  for (const [name, argv, message] of [
    ["a missing issue", ["--repo", TEST_REPOSITORY], /required option --issue/],
    ["a non-numeric issue", ["--repo", TEST_REPOSITORY, "--issue", "ten"], /positive integer/],
    ["an issue beyond GraphQL Int", ["--repo", TEST_REPOSITORY, "--issue", "2147483648"], /issue/i],
    ["a malformed issue", ["--repo", TEST_REPOSITORY, "--issue", "1.5"], /positive integer/],
    ["an invalid repository", ["--repo", "acme/../demo-app", "--issue", "1"], /owner\/name/],
    ["an opt-in flag it does not need", [...TARGET, "--allow-dispatch"], /Unknown flag/],
  ] as const) {
    it(`refuses ${name} as a usage error`, async () => {
      const { exitCode, stderr } = await runCampaign(argv);
      assert.equal(exitCode, 2);
      assert.equal(JSON.parse(stderr).code, "USAGE");
      assert.match(JSON.parse(stderr).error, message);
    });
  }
});
