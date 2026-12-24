import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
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

describe("parseHostInspectConfig", () => {
  it("parses valid local and ssh targets with defaults", () => {
    const parsed = parseHostInspectConfig(
      JSON.stringify({
        targets: [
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
        ],
      }),
      "linux",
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
        parseHostInspectConfig(
          JSON.stringify({
            targets: [
              {
                name: "bad-target",
                transport: "ssh",
                sshHost: "-oProxyCommand=id",
                os: "linux",
              },
            ],
          }),
          "linux",
        ),
      /sshHost/i,
    );
  });

  it("rejects sshHost with shell metacharacters or whitespace", () => {
    for (const badHost of ["host;id", "host$(whoami)", "host name", "host\nid"]) {
      assert.throws(
        () =>
          parseHostInspectConfig(
            JSON.stringify({
              targets: [
                {
                  name: "bad-target",
                  transport: "ssh",
                  sshHost: badHost,
                  os: "linux",
                },
              ],
            }),
            "linux",
          ),
        /sshHost/i,
      );
    }
  });

  it("rejects duplicate target names and unsafe reposRoot characters", () => {
    assert.throws(
      () =>
        parseHostInspectConfig(
          JSON.stringify({
            targets: [
              { name: "dup", transport: "local", os: "linux" },
              { name: "dup", transport: "ssh", sshHost: "box-1", os: "linux" },
            ],
          }),
          "linux",
        ),
      /duplicate/i,
    );

    assert.throws(
      () =>
        parseHostInspectConfig(
          JSON.stringify({
            targets: [
              {
                name: "unsafe-path",
                transport: "ssh",
                sshHost: "box-1",
                os: "linux",
                reposRoot: "/srv/repos;rm -rf /",
              },
            ],
          }),
          "linux",
        ),
      /reposRoot/i,
    );
    assert.throws(
      () =>
        parseHostInspectConfig(
          JSON.stringify({
            targets: [
              {
                name: "tilde-path",
                transport: "local",
                os: "linux",
                reposRoot: "~/workspace",
              },
            ],
          }),
          "linux",
        ),
      /tilde/i,
    );
    assert.throws(
      () =>
        parseHostInspectConfig(
          JSON.stringify({
            targets: [
              {
                name: "relative-path",
                transport: "local",
                os: "linux",
                reposRoot: "relative/workspace",
              },
            ],
          }),
          "linux",
        ),
      /absolute path/i,
    );
  });

  it("requires sshHost for ssh targets", () => {
    assert.throws(
      () =>
        parseHostInspectConfig(
          JSON.stringify({
            targets: [{ name: "missing-host", transport: "ssh", os: "linux" }],
          }),
          "linux",
        ),
      /sshHost/i,
    );
  });
});

describe("loadHostInspectConfig", () => {
  it("falls back to an implicit local target when default config file is absent", async () => {
    const loaded = await loadHostInspectConfig({
      fs: fakeFs({}),
      env: { get: () => undefined, homedir: () => "/srv/profile", platform: () => "linux" },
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
          env: {
            get: (key) => (key === "HOST_INSPECT_CONFIG" ? "/srv/missing.json" : undefined),
            homedir: () => "/srv/profile",
            platform: () => "linux",
          },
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
      env: {
        get: (key) => (key === "HOST_INSPECT_CONFIG" ? "/srv/custom-targets.json" : undefined),
        homedir: () => "/srv/profile",
        platform: () => "linux",
      },
    });

    assert.equal(loaded.source, "file");
    assert.equal(loaded.configPath, "/srv/custom-targets.json");
    assert.equal(loaded.sshCommand, "/usr/bin/ssh");
    assert.equal(loaded.targets[0]?.name, "box-a");
  });
});
