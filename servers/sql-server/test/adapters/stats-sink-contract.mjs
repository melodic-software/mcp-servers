import assert from "node:assert/strict";
import { it } from "node:test";

const INPUTS = [
  [
    "a call record",
    {
      client: "claude-code",
      tool: "query",
      environment: "alpha",
      outcome: "committed",
      durationMs: 4,
      rows: 1,
    },
  ],
  ["SQL text under unknown keys", { tool: "query", sql: "SELECT 1", statement: "SELECT 1" }],
  ["undefined", undefined],
  ["null", null],
  ["a string", "query"],
  ["an array", [1, 2]],
];

export function statsSinkContract(name, makeSink) {
  for (const [label, input] of INPUTS) {
    it(`STATS-SINK contract (${name}): record never throws and returns no thenable for ${label}`, () => {
      const sink = makeSink();
      let result;
      assert.doesNotThrow(() => {
        result = sink.record(input);
      });
      assert.notEqual(typeof result?.then, "function", "record returns no thenable");
    });
  }
}
