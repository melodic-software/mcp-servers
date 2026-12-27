import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { HELP_TEXT } from "./cli.ts";

const README_PATH = fileURLToPath(new URL("../README.md", import.meta.url));
const SERVER_PATH = fileURLToPath(new URL("./server.ts", import.meta.url));

describe("cloud-delegate CLI, MCP schema, and README parity", () => {
  it("keeps HELP_TEXT, README.md, and server.ts schemas aligned with zero issue_number drift", async () => {
    const [readme, serverSource] = await Promise.all([
      readFile(README_PATH, "utf8"),
      readFile(SERVER_PATH, "utf8"),
    ]);

    assert.equal(
      serverSource.includes("issue_number"),
      false,
      "server.ts must document kebab-case issue-number, never snake_case issue_number",
    );
    assert.ok(serverSource.includes("issueNumberInputKey"));

    for (const flag of [
      "--version",
      "--body-file",
      "--trigger-label",
      "--no-issue-number-input",
      "--issue-number-key",
      "--no-status",
      "--fail-on-timeout",
      "--max-chars",
      "--confirm",
    ]) {
      assert.ok(HELP_TEXT.includes(flag), `HELP_TEXT missing ${flag}`);
      assert.ok(readme.includes(flag), `README.md missing ${flag}`);
    }
  });
});
