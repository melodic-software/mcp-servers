import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { strokeColorSchema } from "./connectors.ts";

describe("strokeColorSchema", () => {
  it("should default to #000000 when omitted", () => {
    assert.equal(strokeColorSchema.parse(undefined), "#000000");
  });

  it("should accept a 6-digit hex color", () => {
    assert.equal(strokeColorSchema.parse("#1a2B3c"), "#1a2B3c");
  });

  it("should reject a 3-digit hex color", () => {
    assert.throws(() => strokeColorSchema.parse("#abc"));
  });

  it("should reject a hex color without the leading hash", () => {
    assert.throws(() => strokeColorSchema.parse("000000"));
  });

  it("should reject a named color", () => {
    assert.throws(() => strokeColorSchema.parse("black"));
  });

  it("should reject an 8-digit hex color", () => {
    assert.throws(() => strokeColorSchema.parse("#000000ff"));
  });
});
