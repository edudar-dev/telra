import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { pickPermissionOption } from "../../src/acp/permission-options.ts";

describe("pickPermissionOption", () => {
  it("never selects allow_always for an allow decision when no allow_once option is offered", () => {
    const options = [
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "no", kind: "reject_once", name: "Deny" },
    ];
    assert.deepEqual(pickPermissionOption(options, "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "approve"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "yes"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "allow_always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "deny"), {
      outcome: { outcome: "selected", optionId: "no" },
    });
  });

  it("handles requests offering only allow_always", () => {
    const options = [{ optionId: "perm_forever", kind: "allow_always", name: "Always allow" }];
    assert.deepEqual(pickPermissionOption(options, "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(options, "allow_always"), {
      outcome: { outcome: "selected", optionId: "perm_forever" },
    });
    assert.deepEqual(pickPermissionOption(options, "perm_forever"), {
      outcome: { outcome: "selected", optionId: "perm_forever" },
    });
    assert.deepEqual(pickPermissionOption(options, "deny"), {
      outcome: { outcome: "cancelled" },
    });
  });

  it("selects the matching option when both allow_once and allow_always are offered", () => {
    const options = [
      { optionId: "once", kind: "allow_once", name: "Allow once" },
      { optionId: "always", kind: "allow_always", name: "Always allow" },
      { optionId: "no", kind: "reject_once", name: "Deny" },
    ];
    assert.deepEqual(pickPermissionOption(options, "allow"), {
      outcome: { outcome: "selected", optionId: "once" },
    });
    assert.deepEqual(pickPermissionOption(options, "allow_always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "once"), {
      outcome: { outcome: "selected", optionId: "once" },
    });
    assert.deepEqual(pickPermissionOption(options, "always"), {
      outcome: { outcome: "selected", optionId: "always" },
    });
    assert.deepEqual(pickPermissionOption(options, "cancel"), {
      outcome: { outcome: "cancelled" },
    });
  });

  it("never fabricates an optionId when no options are offered or decision is unoffered", () => {
    assert.deepEqual(pickPermissionOption([], "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption([], "allow_always"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption([], "deny"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption([], "allow_once"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(
      pickPermissionOption([{ optionId: "once", kind: "allow_once" }], "unoffered"),
      { outcome: { outcome: "cancelled" } },
    );
    assert.deepEqual(
      pickPermissionOption([{ optionId: "once", kind: "allow_once" }], "allow_always"),
      { outcome: { outcome: "cancelled" } },
    );
    assert.deepEqual(pickPermissionOption([{ optionId: "", kind: "allow_once" }], "allow"), {
      outcome: { outcome: "cancelled" },
    });
  });

  it("respects kindless always/never naming and rejects permanent fallback on deny", () => {
    const kindlessAlways = [{ optionId: "perm_allow_all", name: "Always allow" }];
    assert.deepEqual(pickPermissionOption(kindlessAlways, "allow"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(kindlessAlways, "allow_always"), {
      outcome: { outcome: "selected", optionId: "perm_allow_all" },
    });

    const neverAllow = [{ optionId: "never", kind: "reject_always", name: "Never allow" }];
    assert.deepEqual(pickPermissionOption(neverAllow, "allow_always"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(neverAllow, "deny"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(neverAllow, "never"), {
      outcome: { outcome: "selected", optionId: "never" },
    });

    const kindlessNever = [{ optionId: "never_allow_custom", name: "Never allow" }];
    assert.deepEqual(pickPermissionOption(kindlessNever, "deny"), {
      outcome: { outcome: "cancelled" },
    });
    assert.deepEqual(pickPermissionOption(kindlessNever, "never_allow_custom"), {
      outcome: { outcome: "selected", optionId: "never_allow_custom" },
    });
  });
});
