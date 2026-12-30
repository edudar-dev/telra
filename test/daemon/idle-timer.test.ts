import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  IdleTimer,
  MAX_TIMER_DELAY_MS,
  resolveIdleTimeoutMs,
} from "../../src/daemon/idle-timer.ts";

const PERIOD_MS = 1_000;

describe("idle timer", () => {
  let held = false;
  const onIdle = mock.fn();
  let timer: IdleTimer;

  beforeEach(() => {
    mock.timers.enable({ apis: ["setTimeout"] });
    held = false;
    onIdle.mock.resetCalls();
    timer = new IdleTimer({ timeoutMs: PERIOD_MS, isHeld: () => held, onIdle });
    timer.start();
  });

  afterEach(() => {
    timer.stop();
    mock.timers.reset();
  });

  it("fires once after a whole idle period", () => {
    mock.timers.tick(PERIOD_MS - 1);
    assert.equal(onIdle.mock.callCount(), 0);
    mock.timers.tick(1);
    mock.timers.tick(PERIOD_MS * 3);
    assert.equal(onIdle.mock.callCount(), 1);
  });

  it("waits for every request to finish and restarts the period there", () => {
    const first = timer.beginRequest();
    const second = timer.beginRequest();
    mock.timers.tick(PERIOD_MS * 3);
    first();
    first();
    mock.timers.tick(PERIOD_MS * 3);
    assert.equal(onIdle.mock.callCount(), 0);
    second();
    mock.timers.tick(PERIOD_MS - 1);
    assert.equal(onIdle.mock.callCount(), 0);
    mock.timers.tick(1);
    assert.equal(onIdle.mock.callCount(), 1);
  });

  it("checks again a period later while something is held", () => {
    held = true;
    mock.timers.tick(PERIOD_MS * 3);
    assert.equal(onIdle.mock.callCount(), 0);
    held = false;
    mock.timers.tick(PERIOD_MS);
    assert.equal(onIdle.mock.callCount(), 1);
  });

  it("does not fire once stopped, even as a late request finishes", () => {
    const done = timer.beginRequest();
    timer.stop();
    done();
    mock.timers.tick(PERIOD_MS * 3);
    assert.equal(onIdle.mock.callCount(), 0);
  });

  it("never fires with a period of 0", () => {
    const disabled = new IdleTimer({ timeoutMs: 0, isHeld: () => false, onIdle });
    timer.stop();
    disabled.start();
    disabled.beginRequest()();
    mock.timers.tick(MAX_TIMER_DELAY_MS);
    assert.equal(onIdle.mock.callCount(), 0);
  });
});

describe("idle period setting", () => {
  it("prefers an explicit value, then the environment, then the default", () => {
    assert.equal(resolveIdleTimeoutMs(5, "7"), 5);
    assert.equal(resolveIdleTimeoutMs(undefined, "7"), 7);
    assert.equal(resolveIdleTimeoutMs(undefined, "0"), 0);
    for (const unusable of [undefined, "", "  ", "-1", "soon"]) {
      assert.equal(resolveIdleTimeoutMs(undefined, unusable), DEFAULT_IDLE_TIMEOUT_MS);
    }
  });

  it("caps a period too long for a timer instead of firing at once", () => {
    assert.equal(resolveIdleTimeoutMs(undefined, "1e12"), MAX_TIMER_DELAY_MS);
  });
});
