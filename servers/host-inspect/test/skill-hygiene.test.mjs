import assert from "node:assert/strict";
import { it } from "node:test";

import { testServedSkill } from "../../test-support/skill-hygiene.mjs";
import {
  CONFIG_ENV_VAR,
  createHostInspectServer,
  DEFAULT_TIMEOUT_MS,
  loadHostInspectConfig,
} from "../src/server.ts";

const text = await testServedSkill({
  name: "host-inspect",
  server: createHostInspectServer(),
  timeoutDefaults: [DEFAULT_TIMEOUT_MS],
});

it("identifies the target allowlist override and the default file", async () => {
  const { configPath } = await loadHostInspectConfig({
    env: { get: () => undefined, homedir: () => "~", platform: () => "linux" },
    fs: {
      readFile: async () => JSON.stringify({ targets: [{ name: "local", transport: "local" }] }),
    },
  });
  const defaultPath = configPath.replaceAll("\\", "/");
  assert.ok(text.includes(`\`${CONFIG_ENV_VAR}\``), CONFIG_ENV_VAR);
  assert.ok(text.includes(`\`${defaultPath}\``), defaultPath);
});
