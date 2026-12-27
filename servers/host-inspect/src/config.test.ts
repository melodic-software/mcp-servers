import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  type ConfigEnvPort,
  type ConfigFsPort,
  DEFAULT_TIMEOUT_MS,
  loadHostInspectConfig,
  parseHostInspectConfig,
} from "./config.ts";

function fakeFs(files: Record<string, string>): ConfigFsPort {
  return {
    async readFile(path: string): Promise<string | undefined> {
      return Object.hasOwn(files, path) ? files[path] : undefined;
    },
  };
}

function fakeEnv(configPath?: string): ConfigEnvPort {
  return {
    get: (key) => (key === "HOST_INSPECT_CONFIG" ? configPath : undefined),
    homedir: () => "/srv/profile",
    platform: () => "linux",
  };
}

const parseTargets = (...targets: readonly object[]) =>
  parseHostInspectConfig(JSON.stringify({ targets }), "linux");

describe("parseHostInspectConfig", () => {
  it("parses valid local and ssh targets with defaults", () => {
    const parsed = parseTargets(
      {
        name: "workstation",
        transport: "local",
        os: "linux",
        reposRoot: "/srv/repos",
        worktreeRoots: ["/srv/worktrees"],
      },
      {
        name: "dev-laptop",
        label: "Dev Laptop",
        transport: "ssh",
        sshHost: "dev-laptop.local",
        os: "linux",
      },
    );

    assert.equal(parsed.sshCommand, "ssh");
    assert.equal(parsed.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    assert.equal(parsed.targets.length, 2);
    assert.equal(parsed.targets[0]?.name, "workstation");
    assert.equal(parsed.targets[1]?.sshHost, "dev-laptop.local");
    assert.equal(parsed.targets[1]?.sshCommand, "ssh");
    assert.equal(parsed.targets[1]?.timeoutMs, DEFAULT_TIMEOUT_MS);
  });

  it("rejects sshHost starting with a hyphen to prevent ssh option injection", () => {
    assert.throws(
      () =>
        parseTargets({
          name: "bad-target",
          transport: "ssh",
          sshHost: "-oProxyCommand=id",
          os: "linux",
        }),
      /sshHost/i,
    );
  });

  it("rejects sshHost with shell metacharacters or whitespace", () => {
    for (const badHost of ["host;id", "host$(whoami)", "host name", "host\nid"]) {
      assert.throws(
        () =>
          parseTargets({
            name: "bad-target",
            transport: "ssh",
            sshHost: badHost,
            os: "linux",
          }),
        /sshHost/i,
      );
    }
  });

  it("rejects duplicate target names and unsafe reposRoot characters", () => {
    assert.throws(
      () =>
        parseTargets(
          { name: "dup", transport: "local", os: "linux" },
          { name: "dup", transport: "ssh", sshHost: "box-1", os: "linux" },
        ),
      /duplicate/i,
    );

    assert.throws(
      () =>
        parseTargets({
          name: "unsafe-path",
          transport: "ssh",
          sshHost: "box-1",
          os: "linux",
          reposRoot: "/srv/repos;rm -rf /",
        }),
      /reposRoot/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "tilde-path",
          transport: "local",
          os: "linux",
          reposRoot: "~/workspace",
        }),
      /tilde/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "relative-path",
          transport: "local",
          os: "linux",
          reposRoot: "relative/workspace",
        }),
      /absolute path/i,
    );
  });

  it("requires sshHost for ssh targets", () => {
    assert.throws(
      () => parseTargets({ name: "missing-host", transport: "ssh", os: "linux" }),
      /sshHost/i,
    );
  });

  it("parses wsl-interop targets with windows defaults and optional powershellCommand", () => {
    const parsed = parseHostInspectConfig(
      JSON.stringify({
        powershellCommand: "pwsh.exe",
        targets: [
          {
            name: "win-host",
            label: "Windows Host",
            transport: "wsl-interop",
            reposRoot: "X:\\workspace",
            worktreeRoots: ["X:\\worktrees"],
          },
          {
            name: "win-ssh",
            transport: "ssh",
            sshHost: "win-box",
            os: "windows",
            powershellCommand: "pwsh",
          },
        ],
      }),
      "linux",
    );

    assert.equal(parsed.powershellCommand, "pwsh.exe");
    assert.equal(parsed.targets[0]?.transport, "wsl-interop");
    assert.equal(parsed.targets[0]?.os, "windows");
    assert.equal(parsed.targets[0]?.powershellCommand, "pwsh.exe");
    assert.equal(parsed.targets[0]?.reposRoot, "X:\\workspace");
    assert.equal(parsed.targets[1]?.powershellCommand, "pwsh");
  });

  it("rejects non-windows os on wsl-interop and unsafe powershellCommand values", () => {
    assert.throws(
      () => parseTargets({ name: "bad-wsl", transport: "wsl-interop", os: "linux" }),
      /wsl-interop/i,
    );

    for (const badCmd of ["pwsh;whoami", "pwsh -NoExit", "pwsh$(id)"]) {
      assert.throws(
        () =>
          parseTargets({
            name: "bad-ps",
            transport: "wsl-interop",
            powershellCommand: badCmd,
          }),
        /powershellCommand/i,
      );
    }
  });

  it("parses vhdxSearchRoots and allowCrossUserGitRepos with strict validation", () => {
    const parsed = parseTargets(
      {
        name: "win-admin",
        transport: "ssh",
        sshHost: "win-admin",
        os: "windows",
        reposRoot: "X:\\workspace",
        vhdxSearchRoots: ["X:\\profile\\wsl", "X:\\profile\\Docker\\wsl"],
        allowCrossUserGitRepos: true,
      },
      {
        name: "linux-default",
        transport: "local",
        os: "linux",
      },
    );

    assert.deepEqual(parsed.targets[0]?.vhdxSearchRoots, [
      "X:\\profile\\wsl",
      "X:\\profile\\Docker\\wsl",
    ]);
    assert.equal(parsed.targets[0]?.allowCrossUserGitRepos, true);
    assert.equal(parsed.targets[1]?.allowCrossUserGitRepos, undefined);
    assert.equal(parsed.targets[1]?.vhdxSearchRoots, undefined);

    assert.throws(
      () =>
        parseTargets({
          name: "linux-vhdx",
          transport: "local",
          os: "linux",
          vhdxSearchRoots: ["/srv/wsl"],
        }),
      /vhdxSearchRoots.*Windows/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "rel-vhdx",
          transport: "wsl-interop",
          vhdxSearchRoots: ["relative\\wsl"],
        }),
      /absolute path/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "bad-char-vhdx",
          transport: "wsl-interop",
          vhdxSearchRoots: ["X:\\wsl\nwhoami"],
        }),
      /vhdxSearchRoots/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "too-many-vhdx",
          transport: "wsl-interop",
          vhdxSearchRoots: Array.from({ length: 17 }, (_, i) => `X:\\wsl${i}`),
        }),
      /16|too_big|maximum/i,
    );
  });
});

describe("loadHostInspectConfig", () => {
  it("falls back to an implicit local target when default config file is absent", async () => {
    const loaded = await loadHostInspectConfig({
      fs: fakeFs({}),
      env: fakeEnv(),
    });

    assert.equal(loaded.source, "implicit-local");
    assert.equal(loaded.targets.length, 1);
    assert.equal(loaded.targets[0]?.name, "local");
    assert.equal(loaded.targets[0]?.transport, "local");
    assert.equal(loaded.targets[0]?.os, "linux");
  });

  it("throws when explicit HOST_INSPECT_CONFIG path does not exist", async () => {
    await assert.rejects(
      () =>
        loadHostInspectConfig({
          fs: fakeFs({}),
          env: fakeEnv("/srv/missing.json"),
        }),
      /not found/i,
    );
  });

  it("loads targets from explicit HOST_INSPECT_CONFIG path", async () => {
    const loaded = await loadHostInspectConfig({
      fs: fakeFs({
        "/srv/custom-targets.json": JSON.stringify({
          sshCommand: "/usr/bin/ssh",
          targets: [{ name: "box-a", transport: "ssh", sshHost: "box-a", os: "linux" }],
        }),
      }),
      env: fakeEnv("/srv/custom-targets.json"),
    });

    assert.equal(loaded.source, "file");
    assert.equal(loaded.configPath, "/srv/custom-targets.json");
    assert.equal(loaded.sshCommand, "/usr/bin/ssh");
    assert.equal(loaded.targets[0]?.name, "box-a");
  });

  it("validates wsl-exec transport, wslDistro, wslCommand, and linux-only os", () => {
    const parsed = parseHostInspectConfig(
      JSON.stringify({
        wslCommand: "C:\\Windows\\System32\\wsl.exe",
        targets: [
          {
            name: "own-wsl",
            transport: "wsl-exec",
            wslDistro: "Ubuntu-26.04",
            reposRoot: "/srv/repos",
            worktreeRoots: ["/srv/worktrees"],
          },
        ],
      }),
      "win32",
    );

    assert.equal(parsed.wslCommand, "C:\\Windows\\System32\\wsl.exe");
    assert.equal(parsed.targets[0]?.transport, "wsl-exec");
    assert.equal(parsed.targets[0]?.os, "linux");
    assert.equal(parsed.targets[0]?.wslDistro, "Ubuntu-26.04");
    assert.equal(parsed.targets[0]?.wslCommand, "C:\\Windows\\System32\\wsl.exe");

    assert.throws(() => parseTargets({ name: "no-distro", transport: "wsl-exec" }), /wslDistro/i);
    assert.throws(
      () =>
        parseTargets({
          name: "bad-distro",
          transport: "wsl-exec",
          wslDistro: "Ubuntu;id",
        }),
      /wslDistro/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "wrong-transport",
          transport: "ssh",
          sshHost: "box-1",
          wslDistro: "Ubuntu-26.04",
        }),
      /wslDistro/i,
    );
    assert.throws(
      () =>
        parseTargets({
          name: "wrong-os",
          transport: "wsl-exec",
          wslDistro: "Ubuntu-26.04",
          os: "windows",
        }),
      /wsl-exec transport only supports os "linux"/i,
    );
  });
});
