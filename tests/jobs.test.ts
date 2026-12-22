import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JobRegistry, type JobStartInfo } from "../src/jobs.ts";

const info = (task = "t"): JobStartInfo => ({ action: "find", difficulty: "easy", task, cwd: "/tmp" });
const clock = () => {
  let t = 1000;
  return () => (t += 10);
};

describe("JobRegistry", () => {
  it("assigns incrementing ids and starts running", () => {
    const r = new JobRegistry({ now: clock() });
    const a = r.start({ ...info("a"), toolCallId: "c1" });
    const b = r.start(info("b"));
    assert.equal(a.id, "sd-1");
    assert.equal(b.id, "sd-2");
    assert.equal(a.state, "running");
    assert.equal(a.toolCallId, "c1");
    assert.ok(a.startedAt < b.startedAt);
    assert.equal(r.get("sd-1"), a);
    assert.equal(r.get("nope"), undefined);
  });

  it("update patches and finish records result", () => {
    const r = new JobRegistry({ now: clock() });
    const j = r.start(info());
    r.update(j.id, { activity: { lastText: "x" } as never });
    assert.equal(j.activity?.lastText, "x");
    r.finish(j.id, { state: "done", finalText: "full", isError: false });
    assert.equal(j.state, "done");
    assert.equal(j.finalText, "full");
    assert.equal(j.isError, false);
    assert.ok(j.endedAt !== undefined && j.endedAt > j.startedAt);
    r.update("missing", {});
    r.finish("missing", { state: "failed" });
  });

  it("getByToolCall(): the job started by that tool call, the most recent one if several, undefined otherwise", () => {
    const r = new JobRegistry({ now: clock() });
    const untagged = r.start(info("no tool call"));
    const first = r.start({ ...info("first"), toolCallId: "tc-1" });
    const second = r.start({ ...info("second"), toolCallId: "tc-1" });
    assert.equal(r.getByToolCall("tc-1"), second);
    assert.equal(r.getByToolCall("tc-2"), undefined);
    assert.equal(r.getByToolCall(""), undefined);
    assert.equal(r.getByToolCall(untagged.id), undefined);
    assert.notEqual(r.getByToolCall("tc-1"), first);
  });

  it("list(): running first, then finished newest first", () => {
    const r = new JobRegistry({ now: clock() });
    const a = r.start(info("a"));
    const b = r.start(info("b"));
    const c = r.start(info("c"));
    r.finish(a.id, { state: "done" });
    r.finish(b.id, { state: "failed" });
    assert.deepEqual(r.list().map((j) => j.id), [c.id, b.id, a.id]);
  });

  it("evicts the oldest finished jobs beyond maxJobs, never running ones", () => {
    const r = new JobRegistry({ maxJobs: 2, now: clock() });
    const a = r.start(info("a"));
    const b = r.start(info("b"));
    r.finish(a.id, { state: "done" });
    const c = r.start(info("c"));
    assert.deepEqual(r.list().map((j) => j.id), [b.id, c.id]);
    assert.equal(r.get(a.id), undefined);
    r.finish(b.id, { state: "done" });
    r.start(info("d"));
    assert.equal(r.get(b.id), undefined);
    assert.equal(r.list().length, 2);
    assert.ok(r.get(c.id));
  });

  it("evicts oldest finished jobs over the finished log byte budget", () => {
    const r = new JobRegistry({ maxFinishedLogBytes: 100, now: clock() });
    const big = (j: ReturnType<JobRegistry["start"]>) => j.log.addStderr("x".repeat(80));
    const a = r.start(info("a"));
    const b = r.start(info("b"));
    big(a);
    big(b);
    r.finish(a.id, { state: "done" });
    assert.ok(r.get(a.id));
    r.finish(b.id, { state: "done" });
    assert.equal(r.get(a.id), undefined);
    assert.ok(r.get(b.id));
  });

  it("subscribe fires on changes and log changes; unsubscribe stops it", () => {
    const r = new JobRegistry({ now: clock() });
    let n = 0;
    const off = r.subscribe(() => n++);
    const j = r.start(info());
    assert.equal(n, 1);
    r.update(j.id, {});
    assert.equal(n, 2);
    j.log.addStderr("oops");
    assert.ok(n >= 3);
    r.finish(j.id, { state: "done" });
    const before = n;
    off();
    r.clear();
    j.log.addStderr("more");
    assert.equal(n, before);
    assert.equal(r.list().length, 0);
  });

  it("a throwing listener does not break others or the registry", () => {
    const r = new JobRegistry({ now: clock() });
    let n = 0;
    r.subscribe(() => {
      throw new Error("boom");
    });
    r.subscribe(() => n++);
    const j = r.start(info());
    r.finish(j.id, { state: "done" });
    assert.equal(n, 2);
    assert.equal(j.state, "done");
  });

  it("cancel runs the hook for running jobs only and swallows hook errors", () => {
    const r = new JobRegistry({ now: clock() });
    const j = r.start(info());
    assert.equal(r.cancel(j.id), false);
    let n = 0;
    r.update(j.id, { cancel: () => n++ });
    assert.equal(r.cancel(j.id), true);
    assert.equal(n, 1);
    r.update(j.id, { cancel: () => { throw new Error("x"); } });
    assert.equal(r.cancel(j.id), true);
    r.finish(j.id, { state: "aborted" });
    assert.equal(r.cancel(j.id), false);
    assert.equal(r.cancel("nope"), false);
  });
});
