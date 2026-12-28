import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertRepositoryAllowed,
  assertWorkflowAllowed,
  CONFIG_ENV_VAR,
  DEFAULT_ALLOWED_WORKFLOWS,
  loadCloudDelegateConfig,
  parseCloudDelegateConfig,
} from "./config.ts";
import { CloudDelegateError } from "./errors.ts";

describe("parseCloudDelegateConfig", () => {
  it("parses allowlisted repositories, fail-closed empty default workflows, and loopback consoleUrl", () => {
    const parsed = parseCloudDelegateConfig(
      JSON.stringify({
        repositories: ["acme/demo-app", "acme/platform-infra"],
        consoleUrl: "http://127.0.0.1:43110/ignored-path",
      }),
    );
    assert.deepEqual(parsed.repositories, ["acme/demo-app", "acme/platform-infra"]);
    assert.deepEqual(DEFAULT_ALLOWED_WORKFLOWS, []);
    assert.deepEqual(parsed.allowedWorkflows, []);
    assert.equal(parsed.consoleUrl, "http://127.0.0.1:43110");
    assert.equal(parsed.ghCommand, "gh");

    const resolved = { ...parsed, source: "file" as const };
    assert.throws(
      () => assertWorkflowAllowed(resolved, "deploy.yml"),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "ALLOWLIST_DENIED" &&
        /No allowedWorkflows configured/i.test(err.hint ?? ""),
    );
  });

  it("accepts explicit empty allowedWorkflows array identically to omitting it", () => {
    const parsed = parseCloudDelegateConfig(
      JSON.stringify({
        repositories: ["acme/demo-app"],
        allowedWorkflows: [],
      }),
    );
    assert.deepEqual(parsed.allowedWorkflows, []);
    const resolved = { ...parsed, source: "file" as const };
    assert.throws(
      () => assertWorkflowAllowed(resolved, "deploy.yml"),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "ALLOWLIST_DENIED",
    );
  });

  it("uses a generic loopback placeholder without org-specific ports on invalid consoleUrl", () => {
    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({
            repositories: ["acme/demo-app"],
            consoleUrl: "not-a-url",
          }),
        ),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "CONFIG_INVALID" &&
        !(err.hint ?? "").includes("8775") &&
        (err.hint ?? "").includes("http://127.0.0.1:<port>"),
    );
  });

  it("aggregates all Zod validation issues with field paths", () => {
    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({
            repositories: ["bad-repo"],
            allowedWorkflows: ["../evil.sh"],
            defaultTimeoutMs: 5,
          }),
        ),
      (err: unknown) => {
        assert.ok(err instanceof CloudDelegateError);
        assert.equal(err.code, "CONFIG_INVALID");
        assert.match(err.message, /3 issue\(s\)/);
        assert.match(err.message, /repositories\.0/);
        assert.match(err.message, /allowedWorkflows\.0/);
        assert.match(err.message, /defaultTimeoutMs/);
        return true;
      },
    );
  });

  it("rejects non-loopback consoleUrl and embedded credentials", () => {
    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({
            repositories: ["acme/demo-app"],
            consoleUrl: "https://example.com:8443",
          }),
        ),
      /loopback/i,
    );
    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({
            repositories: ["acme/demo-app"],
            consoleUrl: "http://user:pass@127.0.0.1:43110",
          }),
        ),
      /credentials/i,
    );
  });

  it("rejects duplicate repositories and invalid workflow filenames", () => {
    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({ repositories: ["acme/demo-app", "ACME/DEMO-APP"] }),
        ),
      /duplicate repository/i,
    );
  });

  it("allows leading-dot repository names like acme/.github while rejecting . and .. segments", () => {
    const parsed = parseCloudDelegateConfig(
      JSON.stringify({ repositories: ["acme/.github", "acme/.github-private"] }),
    );
    assert.deepEqual(parsed.repositories, ["acme/.github", "acme/.github-private"]);
    const resolved = { ...parsed, source: "file" as const };
    assert.equal(assertRepositoryAllowed(resolved, "ACME/.GITHUB"), "acme/.github");

    for (const invalid of ["acme/.", "acme/..", "acme/..hidden", "acme/foo..bar", ".acme/demo"]) {
      assert.throws(
        () => parseCloudDelegateConfig(JSON.stringify({ repositories: [invalid] })),
        (err: unknown) => err instanceof CloudDelegateError && err.code === "CONFIG_INVALID",
        `Expected parseCloudDelegateConfig to reject ${invalid}`,
      );
      assert.throws(
        () => assertRepositoryAllowed(resolved, invalid),
        (err: unknown) => err instanceof CloudDelegateError && err.code === "USAGE",
        `Expected assertRepositoryAllowed to reject ${invalid}`,
      );
    }
  });
});

describe("settings for starting runs", () => {
  const REPOSITORIES = ["acme/demo-app"];
  const parse = (settings: object, warnings: string[] = []) =>
    parseCloudDelegateConfig(JSON.stringify({ repositories: REPOSITORIES, ...settings }), (line) =>
      warnings.push(line),
    );
  const isInvalid = (path: RegExp) => (err: unknown) =>
    err instanceof CloudDelegateError && err.code === "CONFIG_INVALID" && path.test(err.message);

  it("leaves both start tools off and keeps 500 API calls by default", () => {
    const parsed = parse({});
    assert.equal(parsed.readonlyRun, undefined);
    assert.equal(parsed.draftPrRun, undefined);
    assert.equal(parsed.factsCommand, undefined);
    assert.equal(parsed.apiReserve, 500);
    assert.equal(parse({ apiReserve: 0 }).apiReserve, 0);
    assert.throws(() => parse({ apiReserve: -1 }), isInvalid(/apiReserve/));
    assert.deepEqual(parse({}).campaignExclusionLabels, ["session-owned"]);
    assert.deepEqual(parse({ campaignExclusionLabels: [] }).campaignExclusionLabels, []);
    assert.throws(
      () => parse({ campaignExclusionLabels: [" "] }),
      isInvalid(/campaignExclusionLabels/),
    );
  });

  it("keeps starts on public repositories off unless the setting is true", () => {
    assert.equal(parse({}).publicStartsEnabled, false);
    assert.equal(parse({ publicStartsEnabled: true }).publicStartsEnabled, true);
    assert.throws(() => parse({ publicStartsEnabled: "true" }), isInvalid(/publicStartsEnabled/));
  });

  for (const key of ["readonlyRun", "draftPrRun"] as const) {
    it(`reads ${key} with one active run by default, and refuses unknown or unsafe values`, () => {
      assert.deepEqual(parse({ [key]: { workflow: "agent.yml" } })[key], {
        workflow: "agent.yml",
        maxActivePerRepository: 1,
      });
      const full = { workflow: "agent.yml", capability: "custom", maxActivePerRepository: 30 };
      assert.deepEqual(parse({ [key]: full })[key], full);
      for (const invalid of [
        { workflow: undefined },
        { workflow: "../agent.yml" },
        { mode: "pr" },
        { inputs: { mode: "pr" } },
        { capability: "custom\nmode=pr" },
        { maxActivePerRepository: 0 },
        { maxActivePerRepository: 31 },
      ]) {
        assert.throws(() => parse({ [key]: { ...full, ...invalid } }), isInvalid(new RegExp(key)));
      }
    });
  }

  it("takes the facts command as separate one-line arguments", () => {
    assert.deepEqual(parse({ factsCommand: ["facts", "--repo"] }).factsCommand, [
      "facts",
      "--repo",
    ]);
    for (const factsCommand of [[], [""], ["facts\n"], "facts --repo"]) {
      assert.throws(() => parse({ factsCommand }), isInvalid(/factsCommand/));
    }
  });

  it("warns about unknown top-level keys without failing", () => {
    const warnings: string[] = [];
    parse({ factCommand: ["facts"], other: 1 }, warnings);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /factCommand, other/);
    parse({}, warnings);
    assert.equal(warnings.length, 1);
  });
});

describe("loadCloudDelegateConfig and allowlists", () => {
  // The file system is injected, so these tests never read a real user config.
  it("honors XDG_CONFIG_HOME before ~/.config", async () => {
    let seenPath = "";
    const config = await loadCloudDelegateConfig({
      fs: {
        async readFile(path) {
          seenPath = path;
          return JSON.stringify({ repositories: ["acme/xdg-repo"] });
        },
      },
      env: {
        get: (name) => (name === "XDG_CONFIG_HOME" ? "/srv/xdg-config" : undefined),
        homedir: () => "/srv/home",
      },
    });
    assert.equal(seenPath, "/srv/xdg-config/cloud-delegate/config.json");
    assert.deepEqual(config.repositories, ["acme/xdg-repo"]);
  });

  it("returns empty fail-closed config with actionable 4-part allowlist diagnostics", async () => {
    const config = await loadCloudDelegateConfig({
      fs: {
        async readFile() {
          return undefined;
        },
      },
      env: { get: () => undefined, homedir: () => "/srv/empty-home" },
    });
    assert.equal(config.source, "empty");
    assert.equal(config.publicStartsEnabled, false);
    assert.deepEqual(config.repositories, []);
    assert.throws(
      () => assertRepositoryAllowed(config, "acme/demo-app"),
      (err: unknown) => {
        assert.ok(err instanceof CloudDelegateError);
        assert.equal(err.code, "ALLOWLIST_DENIED");
        assert.match(err.hint ?? "", /cloud-delegate targets/i);
        assert.match(err.hint ?? "", /CLOUD_DELEGATE_CONFIG/);
        return true;
      },
    );
  });

  it("fails loudly when explicit config path is missing", async () => {
    await assert.rejects(
      () =>
        loadCloudDelegateConfig({
          fs: {
            async readFile() {
              return undefined;
            },
          },
          env: {
            get: (name) => (name === CONFIG_ENV_VAR ? "/var/configs/missing.json" : undefined),
            homedir: () => "/srv/home",
          },
        }),
      (err: unknown) => err instanceof CloudDelegateError && err.code === "CONFIG_NOT_FOUND",
    );
  });

  it("matches repositories and workflows case-insensitively and lists allowed workflows on denial", async () => {
    const config = await loadCloudDelegateConfig({
      configPath: "/var/configs/cloud-delegate.json",
      fs: {
        async readFile() {
          return JSON.stringify({
            repositories: ["Acme/Demo-App"],
            allowedWorkflows: ["on-ad-hoc-agent.yml"],
          });
        },
      },
    });
    assert.equal(assertRepositoryAllowed(config, "acme/demo-app"), "Acme/Demo-App");
    assert.equal(assertWorkflowAllowed(config, "ON-AD-HOC-AGENT.YML"), "on-ad-hoc-agent.yml");
    assert.throws(
      () => assertWorkflowAllowed(config, "deploy-prod.yml"),
      (err: unknown) =>
        err instanceof CloudDelegateError &&
        err.code === "ALLOWLIST_DENIED" &&
        (err.hint ?? "").includes("on-ad-hoc-agent.yml"),
    );
  });
});
