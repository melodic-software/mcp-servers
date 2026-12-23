import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TAG_COLORS } from "./tags.ts";

// Authoritative set from the Miro create-tag API.
// Ref: https://developers.miro.com/reference/create-tag
const MIRO_VALID_TAG_COLORS = [
  "red",
  "light_green",
  "cyan",
  "yellow",
  "magenta",
  "green",
  "blue",
  "gray",
  "violet",
  "dark_green",
  "dark_blue",
  "black",
];

describe("TAG_COLORS", () => {
  it("should exactly match the Miro create-tag fillColor enum", () => {
    const sortedActual = [...TAG_COLORS].sort((a, b) => a.localeCompare(b));
    const sortedExpected = [...MIRO_VALID_TAG_COLORS].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(sortedActual, sortedExpected);
  });

  it("should not include orange (rejected by the Miro API)", () => {
    assert.equal((TAG_COLORS as readonly string[]).includes("orange"), false);
  });

  it("should include black", () => {
    assert.equal((TAG_COLORS as readonly string[]).includes("black"), true);
  });
});
