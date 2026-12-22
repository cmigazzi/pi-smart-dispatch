import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTiming, formatDuration, timingEnabled, type TimingPhase } from "../src/timing.ts";

const PHASES: TimingPhase[] = [
  { label: "prep", from: "a", to: "b", note: "(cached)" },
  { label: "boot", from: "b", to: "c" },
  { label: "never", from: "c", to: "missing" },
  { label: "total", from: "a", to: "c" },
];

describe("timingEnabled", () => {
  it("is on only for SMART_DISPATCH_TIMING=1", () => {
    assert.equal(timingEnabled({}), false);
    assert.equal(timingEnabled({ SMART_DISPATCH_TIMING: "0" }), false);
    assert.equal(timingEnabled({ SMART_DISPATCH_TIMING: "true" }), false);
    assert.equal(timingEnabled({ SMART_DISPATCH_TIMING: "1" }), true);
  });
});

describe("formatDuration", () => {
  it("renders ms, one-decimal seconds, then whole seconds", () => {
    assert.equal(formatDuration(3.2), "3ms");
    assert.equal(formatDuration(999), "999ms");
    assert.equal(formatDuration(1200), "1.2s");
    assert.equal(formatDuration(18400), "18s");
  });
});

describe("createTiming", () => {
  it("disabled is a no-op: no marks, no summary, never reads the clock", () => {
    let reads = 0;
    const t = createTiming({ enabled: false, now: () => ++reads });
    t.mark("a");
    t.mark("b");
    assert.equal(t.enabled, false);
    assert.equal(t.has("a"), false);
    assert.equal(t.between("a", "b"), undefined);
    assert.equal(t.summary(PHASES), "");
    assert.equal(reads, 0);
  });

  it("defaults to the SMART_DISPATCH_TIMING env", () => {
    const prev = process.env.SMART_DISPATCH_TIMING;
    try {
      delete process.env.SMART_DISPATCH_TIMING;
      assert.equal(createTiming().enabled, false);
      process.env.SMART_DISPATCH_TIMING = "1";
      assert.equal(createTiming().enabled, true);
    } finally {
      if (prev === undefined) delete process.env.SMART_DISPATCH_TIMING;
      else process.env.SMART_DISPATCH_TIMING = prev;
    }
  });

  it("enabled records ordered marks and renders a compact summary, skipping unmeasured phases", () => {
    const clock = [100, 1300, 2200];
    const t = createTiming({ enabled: true, now: () => clock.shift()! });
    t.mark("a");
    t.mark("b");
    t.mark("c");
    assert.equal(t.has("b"), true);
    assert.equal(t.between("a", "b"), 1200);
    assert.equal(t.between("a", "missing"), undefined);
    assert.equal(t.summary(PHASES), "Timing: prep=1.2s (cached) boot=900ms total=2.1s");
  });

  it("keeps the first timestamp when a mark repeats", () => {
    const clock = [10, 20, 30];
    const t = createTiming({ enabled: true, now: () => clock.shift()! });
    t.mark("a");
    t.mark("a");
    t.mark("b");
    assert.equal(t.between("a", "b"), 10);
  });

  it("returns an empty summary when nothing was measured", () => {
    const t = createTiming({ enabled: true, now: () => 0 });
    assert.equal(t.summary(PHASES), "");
  });

  it("uses a monotonic clock by default", () => {
    const t = createTiming({ enabled: true });
    t.mark("a");
    t.mark("b");
    assert.ok((t.between("a", "b") ?? -1) >= 0);
  });
});
