import assert from "node:assert/strict";
import { it } from "node:test";

import { testServedSkill } from "../../test-support/skill-hygiene.mjs";
import { createMiroServer } from "../src/server.ts";

const text = await testServedSkill({
  name: "miro-boards",
  server: createMiroServer({ token: "" }),
});

it("protects credentials and requires explicit consent for board deletion", () => {
  assert.match(text, /never echo, log, or persist `MIRO_API_TOKEN`/i);
  assert.match(text, /before `miro_delete_board`[^.]+explicit user confirmation/i);
});
