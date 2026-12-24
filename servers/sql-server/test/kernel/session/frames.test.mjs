import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isServerFrame } from "#src/kernel/session/session.mjs";

const WINDOWS_ROOT = "C:\\Work\\EXAMPL~1\\my servers\\sql-server\\src\\";

describe("which stack frames are server source", () => {
  const cases = [
    [
      "S86 a Windows file URL frame under a root holding a short name and a space",
      "at run (file:///C:/Work/EXAMPL~1/my%20servers/sql-server/src/main.mjs:10:5)",
      WINDOWS_ROOT,
      true,
    ],
    [
      "S86 a Windows path frame under the same root",
      "at C:\\Work\\EXAMPL~1\\my servers\\sql-server\\src\\main.mjs:10:5",
      WINDOWS_ROOT,
      true,
    ],
    [
      "S86 a dependency beside the source is not server source",
      "at x (file:///C:/Work/EXAMPL~1/my%20servers/sql-server/node_modules/pkg/index.js:1:1)",
      WINDOWS_ROOT,
      false,
    ],
    [
      "S86 a root holding a non-ASCII name",
      "at run (file:///C:/Work/J%C3%BCrgen/p/src/main.mjs:1:1)",
      "C:\\Work\\Jürgen\\p\\src\\",
      true,
    ],
    [
      "S86 a POSIX file URL frame under a root holding a space",
      "at run (file:///var/work/a%20b/p/src/main.mjs:1:1)",
      "/var/work/a b/p/src/",
      true,
    ],
    [
      "S86 a POSIX frame outside the root",
      "at run (file:///var/work/a%20b/other/main.mjs:1:1)",
      "/var/work/a b/p/src/",
      false,
    ],
    [
      "S86 a node internal frame",
      "at process.processTicksAndRejections (node:internal/process/task_queues:105:5)",
      WINDOWS_ROOT,
      false,
    ],
  ];
  for (const [name, frame, root, expected] of cases) {
    it(name, () => assert.equal(isServerFrame(frame, root), expected));
  }

  it("reads a very long frame in linear time", () => {
    const frame = `at ${" (a".repeat(30_000)}`;
    const started = performance.now();
    assert.equal(isServerFrame(frame, WINDOWS_ROOT), false);
    assert.ok(performance.now() - started < 1000);
  });
});
