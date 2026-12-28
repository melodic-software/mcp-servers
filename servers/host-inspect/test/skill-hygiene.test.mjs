import assert from "node:assert/strict";
import { it } from "node:test";

import { testServedSkill } from "../../test-support/skill-hygiene.mjs";
import { createHostInspectServer, DEFAULT_TIMEOUT_MS } from "../src/server.ts";

const text = await testServedSkill({
  name: "host-inspect",
  server: createHostInspectServer(),
  timeoutDefaults: [DEFAULT_TIMEOUT_MS],
});

it("keeps inspection on demand and read-only", () => {
  assert.match(text, /zero background polling/i);
  assert.match(text, /no resident\s+daemons/i);
  assert.match(text, /only fixed, read-only host and Git probes/i);
});
