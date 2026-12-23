import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { elementAt } from "../test-support/assertions.ts";
import { stickyNoteSchema } from "./bulk.ts";

describe("stickyNoteSchema", () => {
  it("should accept square shape explicitly", () => {
    const result = stickyNoteSchema.parse({
      content: "Test",
      x: 0,
      y: 0,
      shape: "square",
    });
    assert.equal(result.shape, "square");
  });

  it("should accept rectangle shape", () => {
    const result = stickyNoteSchema.parse({
      content: "External System",
      x: 100,
      y: -600,
      shape: "rectangle",
    });
    assert.equal(result.shape, "rectangle");
  });

  it("should default to square when shape omitted", () => {
    const result = stickyNoteSchema.parse({
      content: "Domain Event",
      x: 0,
      y: 0,
    });
    assert.equal(result.shape, "square");
  });

  it("should reject invalid shape values", () => {
    assert.throws(() =>
      stickyNoteSchema.parse({
        content: "Test",
        x: 0,
        y: 0,
        shape: "circle",
      }),
    );
  });

  it("should default color to light_yellow", () => {
    const result = stickyNoteSchema.parse({
      content: "Test",
      x: 0,
      y: 0,
    });
    assert.equal(result.color, "light_yellow");
  });

  it("should accept valid color names", () => {
    const result = stickyNoteSchema.parse({
      content: "Hot Spot",
      x: 0,
      y: 0,
      color: "red",
    });
    assert.equal(result.color, "red");
  });

  it("should reject invalid color names", () => {
    assert.throws(() =>
      stickyNoteSchema.parse({
        content: "Test",
        x: 0,
        y: 0,
        color: "neon_purple",
      }),
    );
  });

  it("should require content, x, and y", () => {
    assert.throws(() => stickyNoteSchema.parse({}));
    assert.throws(() => stickyNoteSchema.parse({ content: "Test" }));
    assert.throws(() => stickyNoteSchema.parse({ content: "Test", x: 0 }));
  });

  it("should handle EventStorming external system pattern", () => {
    const externalSystem = stickyNoteSchema.parse({
      content: "Payment Gateway (External System)",
      color: "light_pink",
      shape: "rectangle",
      x: -200,
      y: -800,
    });
    assert.equal(externalSystem.shape, "rectangle");
    assert.equal(externalSystem.color, "light_pink");
  });

  it("should handle batch of mixed shapes", () => {
    const notes = [
      { color: "orange", content: "Domain Event", shape: "square", x: 0, y: 0 },
      { color: "light_green", content: "Read Model", shape: "rectangle", x: 0, y: -400 },
      { color: "blue", content: "Command", x: 400, y: 0 },
    ];

    const parsed = notes.map((n) => stickyNoteSchema.parse(n));
    assert.equal(elementAt(parsed, 0).shape, "square");
    assert.equal(elementAt(parsed, 1).shape, "rectangle");
    assert.equal(elementAt(parsed, 2).shape, "square");
  });
});
