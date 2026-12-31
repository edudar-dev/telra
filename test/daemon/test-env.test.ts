import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isolatedMcpEnv } from "../helpers/worker-test-utils.ts";

const EXPORTED = "/exported-by-the-developer";

describe("the environment of processes spawned by tests", () => {
  it("drops an exported TELRA_STATE_DIR but keeps one a test chooses", () => {
    const previous = process.env.TELRA_STATE_DIR;
    process.env.TELRA_STATE_DIR = EXPORTED;
    const inherited = isolatedMcpEnv();
    const chosen = isolatedMcpEnv({ TELRA_STATE_DIR: "/chosen" });
    try {
      assert.equal(inherited.env.TELRA_STATE_DIR, undefined);
      assert.equal(chosen.env.TELRA_STATE_DIR, "/chosen");
    } finally {
      inherited.removeRuntimeDir();
      chosen.removeRuntimeDir();
      if (previous === undefined) delete process.env.TELRA_STATE_DIR;
      else process.env.TELRA_STATE_DIR = previous;
    }
  });
});
