import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cleanChildText, digest, nonEmptyLines, objectiveLine, summarizeAnswer } from "../src/summary.ts";

const call = (name: string, argsPreview?: string) => ({ name, argsPreview });
const assistant = (toolCalls: unknown[], text = "") => ({ role: "assistant", text, truncatedChars: 0, thinkingChars: 0, toolCalls });
const toolResult = (isError = false) => ({ role: "toolResult", text: "out", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "x", isError, size: 3 });
const transcript = (events: unknown[], extra: { droppedEvents?: number; droppedBytes?: number } = {}) => ({
  v: 1,
  events,
  droppedEvents: extra.droppedEvents ?? 0,
  droppedBytes: extra.droppedBytes ?? 0,
});

describe("cleanChildText", () => {
  it("strips escape sequences, CR and control characters; keeps newlines; tabs become spaces", () => {
    assert.equal(cleanChildText("\x1b[31mred\x1b[0m\r\nnext\x07\x1b]0;title\x07\tend\x1b"), "red\nnext  end");
    assert.equal(cleanChildText("a\rb\x00c\x9bd"), "a\nbcd");
  });

  it("never throws on non-strings", () => {
    assert.equal(cleanChildText(undefined), "");
    assert.equal(cleanChildText(42), "");
    assert.equal(cleanChildText(null), "");
  });
});

describe("summarizeAnswer: card mode", () => {
  it("**STATUS:** card: status keyword, headline = status value, Changed/Risk/Next lines, more = other entries", () => {
    const text = [
      "**STATUS:** DONE \u2014 Rewrote the parser; all tests pass",
      "",
      "**Found:** trailing commas were dropped in parseList",
      "**Changed:** src/parser.ts (+40 \u221212)",
      "**Verified:** npm test 42/42",
      "**Risk:** none known",
      "**Next:** wire it into the CLI",
    ].join("\n");
    assert.deepEqual(summarizeAnswer(text), {
      status: "DONE",
      headline: "DONE \u2014 Rewrote the parser; all tests pass",
      lines: [
        { label: "Changed", text: "src/parser.ts (+40 \u221212)" },
        { label: "Risk", text: "none known" },
        { label: "Next", text: "wire it into the CLI" },
      ],
      more: 2,
    });
  });

  it("older card without bold labels (Done:/Decision:): headline = Done, no status", () => {
    const text = ["Done: Migrated the parser to the new API.", "Decision: Kept the legacy fallback for v1 files.", "Verified: 42 tests pass.", "Next: Remove the fallback in v2."].join("\n");
    assert.deepEqual(summarizeAnswer(text), {
      headline: "Migrated the parser to the new API.",
      lines: [{ label: "Next", text: "Remove the fallback in v2." }],
      more: 2,
    });
  });

  it("STATUS with the colon outside the bold, and a Not done entry", () => {
    const text = "**STATUS**: PARTIAL (2 of 3 files)\n**Not done:** the CLI wiring";
    const s = summarizeAnswer(text);
    assert.equal(s.status, "PARTIAL");
    assert.equal(s.headline, "PARTIAL (2 of 3 files)");
    assert.deepEqual(s.lines, []);
    assert.equal(s.more, 1);
  });

  it("headline fallback: Partially done beats Found when there is no STATUS/Result/Verdict/Done/Summary", () => {
    const s = summarizeAnswer("Found: the bug is in parseList\nPartially done: the fix covers arrays only");
    assert.equal(s.headline, "the fix covers arrays only");
    assert.equal(s.status, undefined);
    assert.equal(s.more, 1);
  });

  it("an empty Changed label continues over following bullet lines", () => {
    const s = summarizeAnswer("**Changed:**\n- src/a.ts\n- src/b.ts\n**Next:** ship it");
    // No STATUS/Result/Verdict/Done/Summary: Changed is the first valued entry, so it becomes the headline.
    assert.equal(s.headline, "src/a.ts; src/b.ts");
    assert.deepEqual(s.lines, [{ label: "Next", text: "ship it" }]);
  });

  it("a single label is prose, not a card", () => {
    const s = summarizeAnswer("Done: one thing\nJust prose after it.");
    assert.equal(s.headline, "Done: one thing");
    assert.deepEqual(s.lines, [{ text: "Just prose after it." }]);
  });

  it("status word is the leading keyword only (separator, parenthesis, colon)", () => {
    assert.equal(summarizeAnswer("**STATUS:** BLOCKED: waiting on creds\n**Next:** ask").status, "BLOCKED");
    assert.equal(summarizeAnswer("**STATUS:** Partially done (2 of 3)\n**Next:** ask").status, "Partially done");
  });
});

describe("summarizeAnswer: prose mode", () => {
  it("skips a ## Verdict heading; headline is the first substantive line after it", () => {
    const text = ["## Verdict", "", "The parser change is safe to merge.", "", "- Ran the suite: 42 pass", "- No API changes"].join("\n");
    assert.deepEqual(summarizeAnswer(text), {
      headline: "The parser change is safe to merge.",
      lines: [{ text: "Ran the suite: 42 pass" }, { text: "No API changes" }],
      more: 0,
    });
  });

  it("table-first answer: header and separator rows skipped, data rows read as cells", () => {
    const text = ["| File | Change |", "|------|--------|", "| src/a.ts | added parser |", "| src/b.ts | fixed bug |", "", "All tests pass."].join("\n");
    assert.deepEqual(summarizeAnswer(text), {
      headline: "src/a.ts \u00b7 added parser",
      lines: [{ text: "src/b.ts \u00b7 fixed bug" }, { text: "All tests pass." }],
      more: 0,
    });
  });

  it("fence-first answer: fenced code is skipped, prose after it is the headline", () => {
    const text = ["```diff", "- old line", "+ new line", "```", "", "Changed the parser to use the new API.", "Second sentence."].join("\n");
    const s = summarizeAnswer(text);
    assert.equal(s.headline, "Changed the parser to use the new API.");
    assert.deepEqual(s.lines, [{ text: "Second sentence." }]);
    assert.equal(JSON.stringify(s).includes("old line"), false);
  });

  it("card-like labels inside a code fence are code, not card entries", () => {
    const text = ["```", "Done: not a label", "Next: not a label either", "```", "", "Real prose line."].join("\n");
    assert.deepEqual(summarizeAnswer(text), { headline: "Real prose line.", lines: [], more: 0 });
  });

  it("code-only answer shows its first code line instead of claiming there is no output", () => {
    assert.equal(summarizeAnswer("```\nnpm test\n```").headline, "npm test");
  });

  it("markdown rules, emphasis, backticks, bullets and quotes are stripped; rules skipped", () => {
    const s = summarizeAnswer("---\n***\n> **Result** of `npm test`\n1. first __item__");
    assert.equal(s.headline, "Result of npm test");
    assert.deepEqual(s.lines, [{ text: "first item" }]);
  });

  it("headline is the first substantive line; up to 2 more shown; more counts the rest", () => {
    const s = summarizeAnswer(["one", "two", "three", "four", "five"].join("\n\n"));
    assert.equal(s.headline, "one");
    assert.deepEqual(s.lines, [{ text: "two" }, { text: "three" }]);
    assert.equal(s.more, 2);
  });

  it("failure text: first paragraph is the evidence header; remaining lines are prose", () => {
    const s = summarizeAnswer("child error (exit 1)\n\nmodel refused\n\nError: boom");
    assert.equal(s.headline, "child error (exit 1)");
    assert.deepEqual(s.lines, [{ text: "model refused" }, { text: "Error: boom" }]);
    assert.equal(s.more, 0);
  });
});

describe("summarizeAnswer: empty, notices and untrusted text", () => {
  it("empty, whitespace-only, notice-only and non-string input give (no output)", () => {
    for (const text of ["", "   \n\n\t", "[Output truncated: 10 bytes omitted.]", undefined, 7]) {
      assert.deepEqual(summarizeAnswer(text), { headline: "(no output)", lines: [], more: 0 }, String(text));
    }
  });

  it("ignores trailing [Output truncated] and [smart_dispatch warning] lines", () => {
    const text = [
      "Did the thing.",
      "",
      "Second point.",
      "",
      "[Output truncated: 1200 bytes omitted.]",
      "",
      "[smart_dispatch warning: worker's last turn ended with stopReason \"toolUse\", so the text above may be an intermediate message]",
    ].join("\n");
    assert.deepEqual(summarizeAnswer(text), { headline: "Did the thing.", lines: [{ text: "Second point." }], more: 0 });
  });

  it("control characters and escape sequences in child text never reach the summary", () => {
    const s = summarizeAnswer("\x1b[1m**STATUS:**\x1b[0m DONE\r\n\x1b]8;;http://x\x07**Next:** ship\x1b[2J");
    assert.equal(s.status, "DONE");
    assert.equal(s.headline, "DONE");
    assert.deepEqual(s.lines, [{ label: "Next", text: "ship" }]);
    assert.ok(!JSON.stringify(s).includes("\\u001b"), JSON.stringify(s));
  });
});

describe("digest", () => {
  it("counts tool calls by name, failed results, and touched edit/write paths (deduplicated, in order)", () => {
    const d = digest({
      toolCallCount: 4,
      transcript: transcript([
        assistant([call("read", '{"path":"a.ts"}'), call("bash", '{"command":"npm test"}')]),
        toolResult(),
        toolResult(true),
        assistant([call("edit", '{"path":"src/parser.ts","edits":[]}'), call("write", '{"file_path":"src/new.ts","content":"x"}'), call("edit", '{"path":"src/parser.ts"}')]),
        toolResult(),
      ]),
    });
    assert.deepEqual(d.counts, { read: 1, bash: 1, edit: 2, write: 1 });
    assert.equal(d.failed, 1);
    assert.deepEqual(d.touched, ["src/parser.ts", "src/new.ts"]);
    assert.equal(d.notRetained, 0);
    assert.equal(d.partial, false);
  });

  it("tolerates a cut JSON argsPreview: complete paths are read, a cut value is not", () => {
    const d = digest({
      transcript: transcript([
        assistant([call("edit", '{"path":"src/ok.ts","edits":[{"oldText":"aaaaaa'), call("edit", '{"path":"src/cut'), call("write", '{"content":"no path yet'), call("write", '{"file_path":"src/b.ts"')]),
      ]),
    });
    assert.deepEqual(d.touched, ["src/ok.ts", "src/b.ts"]);
    assert.deepEqual(d.counts, { edit: 2, write: 2 });
  });

  it("decodes JSON escapes in a path and strips control characters from names", () => {
    const d = digest({ transcript: transcript([assistant([call("ed\x1bit", '{"path":"with\\u0020space.ts"}'), call("bash", '{"path":"x\\\\y.ts"}')])]) });
    assert.deepEqual(d.counts, { edit: 1, bash: 1 });
    assert.deepEqual(d.touched, ["with space.ts"]);
  });

  it("partial when the transcript dropped events or lacks calls; counts stay exact for the retained part", () => {
    const events = [assistant([call("bash")])];
    assert.equal(digest({ transcript: transcript(events, { droppedEvents: 2 }) }).partial, true);
    assert.equal(digest({ transcript: transcript(events, { droppedBytes: 5 }) }).partial, false, "cut bytes alone keep every call");
    assert.equal(digest({ transcript: transcript(events), toolCallCount: events.length + 3 }).partial, true, "unretained calls");
    const clean = digest({ transcript: transcript(events) });
    assert.equal(clean.partial, false);
    assert.deepEqual(clean.counts, { bash: 1 });
  });

  it("missing or malformed transcript: partial, no counts or touched files", () => {
    for (const details of [{}, { transcript: undefined }, { transcript: { v: 1, events: "bad", droppedEvents: 0, droppedBytes: 0 } }, { transcript: { events: [], droppedEvents: -1, droppedBytes: 0 } }]) {
      const d = digest(details);
      assert.equal(d.partial, true, JSON.stringify(details));
      assert.deepEqual(d.counts, {});
      assert.deepEqual(d.touched, []);
    }
  });

  it("notRetained = issued calls (toolCallCount) minus retained calls, floored at 0; 0 without toolCallCount", () => {
    const events = [assistant([call("bash"), call("bash")])];
    assert.equal(digest({ toolCallCount: 10, transcript: transcript(events, { droppedEvents: 3 }) }).notRetained, 8);
    assert.equal(digest({ toolCallCount: 1, transcript: transcript(events, { droppedEvents: 1 }) }).notRetained, 0);
    assert.equal(digest({ transcript: transcript(events) }).notRetained, 0);
    assert.equal(digest({ toolCallCount: "many", transcript: transcript(events) }).notRetained, 0);
    assert.equal(digest({ toolCallCount: 3 }).notRetained, 3);
  });

  it("never throws on malformed events and keeps tool names as own properties", () => {
    const d = digest({ transcript: { events: [null, 1, { role: "assistant", toolCalls: [null, { name: 5 }, { name: "__proto__" }] }], droppedEvents: 0, droppedBytes: 0 } });
    assert.equal(d.counts.unknown, 1);
    assert.equal(Object.getPrototypeOf(d.counts), Object.prototype);
    assert.ok(Object.keys(d.counts).includes("__proto__"));
    for (const bad of [undefined, null, "x", 3, []]) assert.doesNotThrow(() => digest(bad));
  });
});

describe("objectiveLine and nonEmptyLines", () => {
  it("strips a leading OBJECTIVE: (plain or bold) and returns the first non-empty line", () => {
    assert.equal(objectiveLine("OBJECTIVE: Find the trailing comma bug\nmore context"), "Find the trailing comma bug");
    assert.equal(objectiveLine("**OBJECTIVE:**\n\nFix the parser"), "Fix the parser");
    assert.equal(objectiveLine("  Just a task\nsecond"), "Just a task");
    assert.equal(objectiveLine("OBJECTIVE:"), "");
    assert.equal(objectiveLine(undefined), "");
  });

  it("nonEmptyLines cleans and drops blank lines", () => {
    assert.deepEqual(nonEmptyLines("\x1b[31ma\x1b[0m\n\n  b  \r\n"), ["a", "b"]);
    assert.deepEqual(nonEmptyLines(null), []);
  });
});
