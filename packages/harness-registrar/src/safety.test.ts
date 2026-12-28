import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { parseServerDescriptor, RegistrarError } from "./descriptor.ts";
import { assertInteractiveApprovalSafety, evaluateInteractiveApprovalSafety } from "./safety.ts";

const server = { name: "custom", transport: { kind: "stdio", command: "node" } };
const verified = { id: "verified", supportsInteractiveApproval: true };
const unverified = { id: "unverified", supportsInteractiveApproval: false };
const override = { unsafeAllowUnverifiedWrite: true };

describe("parseServerDescriptor approval metadata", () => {
  it("preserves explicit booleans and leaves undeclared capabilities absent", () => {
    for (const capabilities of [
      {},
      { emitsUserInteractionMeta: true },
      { emitsUserInteractionMeta: false },
    ]) {
      assert.deepEqual(
        parseServerDescriptor({ ...server, capabilities }).capabilities,
        capabilities,
      );
    }
  });

  it("rejects non-boolean declarations", () => {
    for (const emitsUserInteractionMeta of ["true", 1, null, {}, []]) {
      assert.throws(
        () => parseServerDescriptor({ ...server, capabilities: { emitsUserInteractionMeta } }),
        {
          name: "RegistrarError",
          code: "INVALID_DESCRIPTOR",
          message: /capabilities\.emitsUserInteractionMeta.*boolean/,
        },
      );
    }
  });
});

describe("interactive approval safety", () => {
  it("skips both checks only for explicitly exempt servers", () => {
    for (const descriptor of [
      parseServerDescriptor({ ...server, capabilities: { requiresInteractiveApproval: false } }),
      parseServerDescriptor({
        ...server,
        capabilities: { requiresInteractiveApproval: false, emitsUserInteractionMeta: false },
      }),
    ]) {
      for (const adapter of [verified, unverified]) {
        assert.deepEqual(evaluateInteractiveApprovalSafety(descriptor, adapter, override), {
          warnings: [],
        });
        assert.deepEqual(assertInteractiveApprovalSafety(descriptor, adapter), []);
      }
    }
  });

  it("requires a verified harness even when only metadata emission is declared", () => {
    const descriptor = parseServerDescriptor({
      ...server,
      capabilities: { emitsUserInteractionMeta: true },
    });
    assert.deepEqual(assertInteractiveApprovalSafety(descriptor, verified), []);
    assert.throws(() => assertInteractiveApprovalSafety(descriptor, unverified), {
      code: "UNVERIFIED_WRITE_HARNESS",
      message: /undeclared.*requiresInteractiveApproval: false/i,
    });
    assert.match(
      assertInteractiveApprovalSafety(descriptor, unverified, override).join(" "),
      /Unsafe override.*undeclared/i,
    );
  });

  for (const { emission, expectMetaWarning } of [
    { emission: {}, expectMetaWarning: true },
    { emission: { emitsUserInteractionMeta: false }, expectMetaWarning: true },
    { emission: { emitsUserInteractionMeta: true }, expectMetaWarning: false },
  ]) {
    const descriptor = parseServerDescriptor({
      ...server,
      capabilities: { requiresInteractiveApproval: true, ...emission },
    });
    const emits = emission.emitsUserInteractionMeta;

    it(`prioritizes the harness refusal and warns about every unmet requirement (emission ${emits})`, () => {
      const evaluation = evaluateInteractiveApprovalSafety(descriptor, unverified);
      assert.equal(evaluation.blockedCode, "UNVERIFIED_WRITE_HARNESS");
      assert.match(evaluation.blockedReason ?? "", /harness "unverified"/i);
      assert.match(evaluation.blockedReason ?? "", /requiresInteractiveApproval: true/);
      assert.doesNotMatch(evaluation.blockedReason ?? "", /requiresInteractiveApproval: false/);
      assert.deepEqual(evaluation.warnings, []);
      assert.throws(() => assertInteractiveApprovalSafety(descriptor, unverified), {
        code: "UNVERIFIED_WRITE_HARNESS",
        message: evaluation.blockedReason,
      });
      const warnings = assertInteractiveApprovalSafety(descriptor, unverified, override);
      assert.match(warnings.join(" "), /Unsafe override.*harness "unverified"/i);
      assert.equal(warnings.join(" ").includes("emitsUserInteractionMeta"), expectMetaWarning);
      assert.deepEqual(evaluateInteractiveApprovalSafety(descriptor, unverified, override), {
        warnings,
      });
    });

    it(`requires explicit server metadata on a verified harness (emission ${emits})`, () => {
      const evaluation = evaluateInteractiveApprovalSafety(descriptor, verified);
      if (emits) {
        assert.deepEqual(evaluation, { warnings: [] });
        assert.deepEqual(assertInteractiveApprovalSafety(descriptor, verified, override), []);
        return;
      }
      assert.equal(evaluation.blockedCode, "UNVERIFIED_WRITE_SERVER");
      assert.match(evaluation.blockedReason ?? "", /requiresInteractiveApproval: true/);
      assert.match(
        evaluation.blockedReason ?? "",
        /harness "verified" honors _meta\["anthropic\/requiresUserInteraction"\]/i,
      );
      assert.match(
        evaluation.blockedReason ?? "",
        /server "custom".*capabilities\.emitsUserInteractionMeta: true/,
      );
      assert.throws(
        () => assertInteractiveApprovalSafety(descriptor, verified),
        (error) =>
          error instanceof RegistrarError &&
          error.code === "UNVERIFIED_WRITE_SERVER" &&
          error.message === evaluation.blockedReason,
      );
      const warnings = assertInteractiveApprovalSafety(descriptor, verified, override);
      assert.match(
        warnings.join(" "),
        /Unsafe override.*server "custom".*emitsUserInteractionMeta/,
      );
    });
  }
});
