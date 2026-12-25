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

describe("parseCloudDelegateConfig", () => {
  it("parses allowlisted repositories, default workflows, and loopback consoleUrl", () => {
    const parsed = parseCloudDelegateConfig(
      JSON.stringify({
        repositories: ["acme/demo-app", "acme/platform-infra"],
        consoleUrl: "http://127.0.0.1:43110/ignored-path",
      }),
    );
    assert.deepEqual(parsed.repositories, ["acme/demo-app", "acme/platform-infra"]);
    assert.deepEqual(parsed.allowedWorkflows, [...DEFAULT_ALLOWED_WORKFLOWS]);
    assert.equal(parsed.consoleUrl, "http://127.0.0.1:43110");
    assert.equal(parsed.ghCommand, "gh");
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
    assert.throws(
      () =>
        parseCloudDelegateConfig(
          JSON.stringify({
            repositories: ["acme/demo-app"],
            allowedWorkflows: ["../evil.yml"],
          }),
        ),
      /workflow/i,
    );
  });
});

describe("loadCloudDelegateConfig and allowlists", () => {
  it("returns empty fail-closed config when default config path does not exist", async () => {
    const config = await loadCloudDelegateConfig({
      fs: {
        async readFile() {
          return undefined;
        },
      },
      env: { get: () => undefined, homedir: () => "/srv/empty-home" },
    });
    assert.equal(config.source, "empty");
    assert.deepEqual(config.repositories, []);
    assert.throws(() => assertRepositoryAllowed(config, "acme/demo-app"), /not in the configured/i);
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
      /not found/i,
    );
  });

  it("matches repositories and workflows case-insensitively and returns canonical values", async () => {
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
    assert.throws(() => assertWorkflowAllowed(config, "deploy-prod.yml"), /allowlist/i);
  });
});
