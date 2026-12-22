import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FullLog } from "../src/joblog.ts";

const delta = (type: string, d: string) => ({ type: "message_update", assistantMessageEvent: { type, delta: d } });
const assistantEnd = (content: unknown[], extra: object = {}) => ({ type: "message_end", message: { role: "assistant", content, ...extra } });

describe("FullLog", () => {
  it("accumulates streaming deltas then reconciles with message_end", () => {
    const log = new FullLog();
    log.ingest(delta("thinking_delta", "hmm"));
    log.ingest(delta("text_delta", "hel"));
    log.ingest(delta("text_delta", "lo"));
    assert.deepEqual(log.entries().map((e) => [e.kind, (e as { text: string }).text]), [["thinking", "hmm"], ["assistant", "hello"]]);
    assert.equal(log.entries()[1].kind === "assistant" && log.entries()[1].live, true);
    log.ingest(assistantEnd([{ type: "thinking", thinking: "hmm!" }, { type: "text", text: "hello world" }]));
    assert.deepEqual(log.entries().map((e) => [e.kind, (e as { text: string }).text]), [["thinking", "hmm!"], ["assistant", "hello world"]]);
    assert.ok(!("live" in log.entries()[1]));
    assert.equal(log.bytes, Buffer.byteLength("hmm!hello world"));
  });

  it("records user messages and assistant errors", () => {
    const log = new FullLog();
    log.ingest({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "task" }] } });
    log.ingest(assistantEnd([], { stopReason: "error", errorMessage: "bad" }));
    assert.deepEqual(log.entries().map((e) => e.kind), ["user", "error"]);
  });

  it("tracks a tool entry through start, update and end", () => {
    let t = 1000;
    const log = new FullLog({ now: () => t });
    log.ingest({ type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "ls" } });
    t = 1050;
    log.ingest({ type: "tool_execution_update", toolCallId: "c1", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "a" }] } });
    let e = log.entries()[0];
    assert.equal(e.kind, "tool-call");
    if (e.kind !== "tool-call") return;
    assert.equal(e.output, "a");
    assert.equal(e.done, false);
    assert.equal(e.args, JSON.stringify({ command: "ls" }, null, 2));
    t = 1250;
    log.ingest({ type: "tool_execution_end", toolCallId: "c1", toolName: "bash", result: { content: [{ type: "text", text: "a\nb" }] }, isError: true });
    assert.equal(log.entries().length, 1);
    e = log.entries()[0];
    if (e.kind !== "tool-call") return;
    assert.deepEqual([e.output, e.done, e.isError, e.durationMs], ["a\nb", true, true, 250]);
  });

  it("does not duplicate a tool entry from message_end toolCall / toolResult", () => {
    const log = new FullLog();
    log.ingest({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} });
    log.ingest(assistantEnd([{ type: "toolCall", id: "c1", name: "read", arguments: {} }]));
    log.ingest({ type: "message_end", message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "out" }] } });
    assert.equal(log.entries().length, 1);
    const e = log.entries()[0];
    assert.ok(e.kind === "tool-call" && e.done && e.output === "out");
  });

  it("creates tool-call and tool-result entries when no execution events arrive", () => {
    const log = new FullLog();
    log.ingest(assistantEnd([{ type: "toolCall", id: "x", name: "grep", arguments: { q: 1 } }]));
    log.ingest({ type: "message_end", message: { role: "toolResult", toolCallId: "y", toolName: "t", content: "plain", isError: true } });
    assert.deepEqual(log.entries().map((e) => e.kind), ["tool-call", "tool-result"]);
  });

  it("truncates oversized entries with a marker and flag", () => {
    const log = new FullLog({ maxEntryBytes: 10 });
    log.ingest(delta("text_delta", "x".repeat(8)));
    log.ingest(delta("text_delta", "y".repeat(8)));
    log.ingest(delta("text_delta", "z"));
    const e = log.entries()[0];
    assert.ok(e.kind === "assistant" && e.truncated === true && e.text.startsWith("xxxxxxxxyy") && e.text.includes("truncated"));
    assert.equal(log.bytes, Buffer.byteLength(e.text));
  });

  it("evicts oldest entries over the total cap and counts them", () => {
    const log = new FullLog({ maxTotalBytes: 25 });
    for (const n of ["a".repeat(10), "b".repeat(10), "c".repeat(10)]) log.addStderr(n);
    assert.equal(log.droppedEntries, 1);
    assert.deepEqual(log.entries().map((e) => (e as { text: string }).text[0]), ["b", "c"]);
    assert.equal(log.bytes, 20);
  });

  it("keeps the newest entry even if it alone exceeds the total cap", () => {
    const log = new FullLog({ maxTotalBytes: 5, maxEntryBytes: 100 });
    log.addStderr("0123456789");
    assert.equal(log.entries().length, 1);
  });

  it("bumps version on change and notifies subscribers until unsubscribed", () => {
    const log = new FullLog();
    let calls = 0;
    const off = log.subscribe(() => calls++);
    log.addStderr("e");
    log.ingest(delta("text_delta", "t"));
    assert.equal(calls, 2);
    assert.equal(log.version, 2);
    off();
    log.addStderr("f");
    assert.equal(calls, 2);
    assert.equal(log.version, 3);
  });

  it("ignores malformed or unknown input without changing version", () => {
    const log = new FullLog();
    for (const bad of [null, undefined, 42, "s", [], {}, { type: "message_end" }, { type: "message_end", message: 3 }, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: 5 } }, { type: "tool_execution_start" }, { type: "weird" }]) {
      log.ingest(bad);
    }
    log.addStderr("");
    assert.equal(log.version, 0);
    assert.equal(log.entries().length, 0);
  });

  it("isolates a throwing subscriber", () => {
    const log = new FullLog();
    let ok = 0;
    log.subscribe(() => {
      throw new Error("boom");
    });
    log.subscribe(() => ok++);
    log.addStderr("x");
    assert.equal(ok, 1);
    assert.equal(log.entries().length, 1);
  });
});
