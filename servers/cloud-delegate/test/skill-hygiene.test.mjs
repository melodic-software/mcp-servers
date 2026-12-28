import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it } from "node:test";

import { findCatalogCodes, findDefaultNumbers } from "@melodic-software/mcp-skills";

import { testServedSkill } from "../../test-support/skill-hygiene.mjs";
import { createCloudDelegateServer, DEFAULT_TIMEOUT_MS, MAX_PROMPT_CHARS } from "../src/server.ts";
import { TEST_CONFIG, TEST_WORKFLOW } from "../src/test-support/config.ts";

const run = { workflow: TEST_WORKFLOW, maxActivePerRepository: 1 };
const text = await testServedSkill({
  name: "cloud-delegation",
  server: createCloudDelegateServer({
    config: { ...TEST_CONFIG, readonlyRun: run, draftPrRun: run },
    allowDispatch: true,
    allowDelete: true,
  }),
  timeoutDefaults: [DEFAULT_TIMEOUT_MS],
});

const CODE_LITERAL = /["']([A-Z][A-Z0-9_]+)["']/g;
const CATALOGS = ["../src/errors.ts", "../src/placement-policy.ts"];

it("leaves diagnostic and refusal codes to the cloud catalogs", () => {
  for (const path of CATALOGS) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    const codes = Array.from(source.matchAll(CODE_LITERAL), ([, code]) => code);
    assert.ok(codes.length > 0, path);
    assert.deepEqual(findCatalogCodes(text, codes), []);
  }
});

it("leaves the task size limit to the start tools", () => {
  assert.deepEqual(findDefaultNumbers(text, [MAX_PROMPT_CHARS], { includeSeconds: false }), []);
});

it("requires target discovery before dispatch and surfaces console errors", () => {
  assert.match(text, /call `list_cloud_targets` first/i);
  assert.match(text, /never mask HTTP 4xx\/5xx/i);
});

it("preserves the campaign readiness checks before starting a sub-issue", () => {
  assert.match(text, /`get_campaign_status`/);
  assert.match(text, /check\s+`unattributedRuns`/i);
  assert.match(text, /start only\s+`readyToStart`/i);
  assert.match(text, /report\s+`dependencyCycles`/i);
});
