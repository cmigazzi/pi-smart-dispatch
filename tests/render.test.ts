import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// The extension intentionally does not register when SMART_DISPATCH_CHILD=1;
// a host shell may export it (e.g. when this test run is itself a dispatch child),
// so clear it before importing/registering the tool under test.
delete process.env.SMART_DISPATCH_CHILD;
register(new URL("./stubs-loader.mjs", import.meta.url));
const { default: registerExtension } = await import("../src/index.ts");

function captureTool() {
  let tool: any;
  const pi: any = {
    registerFlag: () => {},
    on: () => {},
    registerCommand: () => {},
    registerTool: (def: any) => {
      tool = def;
    },
    getFlag: () => undefined,
    getSettings: () => ({}),
  };
  registerExtension(pi, { agentDir: "/tmp" });
  assert.ok(tool);
  return tool;
}

function freshTheme() {
  const tokens: string[] = [];
  const theme: any = {
    fg: (style: string, text: string) => {
      tokens.push(style);
      return text;
    },
    bold: (text: string) => text,
    italic: (text: string) => text,
  };
  return { theme, tokens };
}
const theme: any = freshTheme().theme;

function keyHintContext(): any {
  return {
    keyHint: (keybinding: string, description: string) => `[${keybinding} ${description}]`,
  };
}

function baseDetails(transcript: unknown) {
  return {
    model: "p/m",
    thinkingLevel: "high",
    usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: 10 },
    exitCode: 0,
    stopReason: "stop",
    isError: false,
    source: "classifier",
    notes: [] as string[],
    truncatedBytes: 0,
    transcript,
  };
}

function sampleTranscript() {
  return {
    v: 1,
    droppedEvents: 0,
    droppedBytes: 0,
    events: [
      { role: "user", text: "do the thing", truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 11, toolCalls: [{ name: "read", argsPreview: '{"path":"a.txt"}' }], usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.001 } },
      { role: "toolResult", text: "file contents\nline2", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 18 },
      { role: "assistant", text: "final answer", truncatedChars: 0, thinkingChars: 0, toolCalls: [], usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0.002 } },
    ],
  };
}

function resultFor(details: unknown, text = "final answer") {
  return { content: [{ type: "text", text }], details };
}

describe("renderResult transcript view", () => {
  it("collapsed contains expand hint and preview", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, theme, keyHintContext());
    assert.ok(out.text.includes("to expand"), out.text);
    assert.ok(out.text.includes("app.tools.expand"), out.text);
    assert.ok(out.text.includes("final answer"), out.text);
  });

  it("collapsed degrades gracefully without keyHint", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, theme, {});
    assert.ok(out.text.includes("final answer"), out.text);
    const out2 = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, theme, undefined);
    assert.ok(out2.text.includes("final answer"), out2.text);
  });

  it("expanded contains each event text, tool name and thinking marker without thinking text", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, theme, keyHintContext());
    assert.ok(out.text.includes("USER"), out.text);
    assert.ok(out.text.includes("do the thing"), out.text);
    assert.ok(out.text.includes("ASSISTANT"), out.text);
    assert.ok(out.text.includes("working"), out.text);
    assert.ok(out.text.includes("THINKING"), out.text);
    assert.ok(out.text.includes("11"), out.text);
    assert.ok(out.text.includes("TOOL read"), out.text);
    assert.ok(out.text.includes("file contents"), out.text);
    assert.ok(out.text.includes("final answer"), out.text);
    assert.ok(out.text.includes("events 4"), out.text);
    assert.ok(out.text.includes("exit 0"), out.text);
    assert.ok(out.text.includes("full retained transcript"), out.text);
  });

  it("expanded shows per-event truncation marker", () => {
    const tool = captureTool();
    const transcript = sampleTranscript();
    transcript.events[3] = { ...transcript.events[3], text: "x".repeat(500), truncatedChars: 42 };
    const out = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, theme, keyHintContext());
    assert.ok(out.text.includes("[truncated 42 chars]"), out.text);
  });

  it("fallback (missing or malformed transcript) renders without throwing", () => {
    const tool = captureTool();
    for (const transcript of [undefined, { v: 2, events: [], droppedEvents: 0, droppedBytes: 0 }, { v: 1, events: [{ role: "nope", text: 1 }], droppedEvents: 0, droppedBytes: 0 }, { v: 1, events: "bad", droppedEvents: 0, droppedBytes: 0 }]) {
      const out = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, theme, keyHintContext());
      assert.ok(out.text.includes("transcript unavailable (recorded before transcript retention)"), out.text);
      assert.ok(out.text.includes("final answer"), out.text);
    }
  });

  it("partial renders running text without transcript fallback", () => {
    const tool = captureTool();
    const details = { model: "p/m", thinkingLevel: "high", isError: false };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: true, isPartial: true }, theme, keyHintContext());
    assert.ok(out.text.includes("running text"), out.text);
    assert.ok(!out.text.includes("transcript unavailable"), out.text);
  });
});

describe("renderResult live activity", () => {
  function activityFor(events: any[], opts: any = {}) {
    return {
      events,
      totalEvents: opts.totalEvents ?? events.length,
      droppedEvents: opts.droppedEvents ?? 0,
      droppedBytes: opts.droppedBytes ?? 0,
      usage: opts.usage ?? { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: 10 },
      elapsedMs: opts.elapsedMs ?? 42000,
      lastText: opts.lastText ?? "running text",
    };
  }
  function partialDetails(activity: any, progress: any) {
    return { model: "p/m", thinkingLevel: "high", isError: false, activity, progress };
  }
  const many = Array.from({ length: 30 }, (_, i) => ({ role: "assistant", text: `step-${i}`, truncatedChars: 0, thinkingChars: 0, toolCalls: [] }));

  it("tail collapsed is capped at progress.lines and shows newest rows + earlier marker", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    const lineCount = out.text.split("\n").length;
    assert.ok(lineCount <= 15, `lines ${lineCount}:\n${out.text}`);
    assert.ok(out.text.includes("step-29"), out.text);
    assert.ok(!out.text.includes("\u25b6"), out.text);
    assert.ok(out.text.includes("\u2191"), out.text);
    assert.ok(out.text.includes("earlier events"), out.text);
    assert.ok(!out.text.includes("step-0\n") && !out.text.includes("step-0 "), "oldest rows trimmed");
    assert.ok(out.text.includes("\u2026 running"), out.text);
    assert.ok(out.text.includes("42s"), out.text);
  });

  it("tail default (no progress in details) caps at 15 lines", () => {
    const tool = captureTool();
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity: activityFor(many) };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.split("\n").length <= 15, out.text);
  });

  it("elapsed formatting: 1m05s and footer stats + expand hint", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many.slice(0, 2), { elapsedMs: 65000 }), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("1m05s"), out.text);
    assert.ok(out.text.includes("turn 2"), out.text);
    assert.ok(out.text.includes("in 10 out 20"), out.text);
    assert.ok(out.text.includes("$0.0100"), out.text);
    assert.ok(out.text.includes("to expand"), out.text);
  });

  it("expanded running shows all snapshot rows uncapped plus snapshot-bounded marker", () => {
    const tool = captureTool();
    const act = activityFor(many, { totalEvents: 80 });
    const out = tool.renderResult(resultFor(partialDetails(act, { mode: "tail", lines: 5 }), "running text"), { expanded: true, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("step-0"), out.text);
    assert.ok(out.text.includes("step-29"), out.text);
    assert.ok(out.text.includes("\u2191 50 earlier events"), out.text);
    assert.ok(out.text.includes("to collapse"), out.text);
    assert.ok(out.text.split("\n").length > 15, out.text);
  });

  it("current step: unmatched toolCall gets \u25b6, completed get \u2713, error toolResult gets \u2717", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }] },
      { role: "toolResult", text: "ok output", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 9 },
      { role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bash", argsPreview: "ls" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("\u25b6"), out.text);
    assert.ok(out.text.includes("bash"), out.text);
    assert.ok(out.text.includes("\u2713"), out.text);
  });

  it("FIFO: two calls in one message with zero results are both pending", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }, { name: "bash", argsPreview: "ls" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.equal(out.text.split("\u25b6").length - 1, 2, out.text);
    assert.ok(out.text.includes("read"), out.text);
    assert.ok(out.text.includes("bash"), out.text);
  });

  it("FIFO: an orphan toolResult is ignored and does not cancel a pending call", () => {
    const tool = captureTool();
    const events = [
      { role: "toolResult", text: "orphan", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "gone", isError: false, size: 6 },
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }, { name: "bash", argsPreview: "ls" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.equal(out.text.split("\u25b6").length - 1, 2, out.text);
  });

  it("FIFO: one result completes the oldest pending call, the newer stays pending", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }, { name: "bash", argsPreview: "ls" }] },
      { role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 2 },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    const lines = out.text.split("\n");
    const readLine = lines.find((l) => l.includes("read")) ?? "";
    const bashLine = lines.find((l) => l.includes("bash")) ?? "";
    assert.ok(readLine.includes("\u2713") && !readLine.includes("\u25b6"), readLine);
    assert.ok(bashLine.includes("\u25b6"), bashLine);
  });

  it("tail trimming counts omitted events, not rows, for a multi-line event (lines:5)", () => {
    const tool = captureTool();
    const multi = Array.from({ length: 10 }, (_, i) => `multi-${i}`).join("\n");
    const events = [
      { role: "assistant", text: multi, truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
      { role: "assistant", text: "newest", truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 5 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    const lineCount = out.text.split("\n").length;
    assert.ok(lineCount <= 5, `lines ${lineCount}:\n${out.text}`);
    assert.ok(out.text.includes("\u2191 1 earlier events"), out.text);
    assert.ok(!out.text.includes("\u2191 10 earlier events"), out.text);
    assert.ok(out.text.includes("newest"), out.text);
    const last = out.text.split("\n").pop() ?? "";
    assert.ok(last.includes("turn 2"), last);
    assert.ok(last.includes("to expand"), last);
  });

  it("tail trimming guarantees footer and <= lines even when only one multi-line event exists", () => {
    const tool = captureTool();
    const multi = Array.from({ length: 10 }, (_, i) => `only-${i}`).join("\n");
    const events = [{ role: "assistant", text: multi, truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 5 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.split("\n").length <= 5, out.text);
    const last = out.text.split("\n").pop() ?? "";
    assert.ok(last.includes("turn 2"), last);
    assert.ok(out.text.includes("only-9"), out.text);
  });

  it("newline in tool names is sanitized and does not break the line cap", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bad\nname", argsPreview: "a" }] },
      { role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "evil\nname", isError: false, size: 2 },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.split("\n").length <= 15, out.text);
    assert.ok(!out.text.includes("bad\nname"), out.text);
    assert.ok(!out.text.includes("evil\nname"), out.text);
    assert.ok(out.text.includes("bad name"), out.text);
    assert.ok(out.text.includes("evil name"), out.text);
  });

  it("fractional/negative counters make activity malformed and fall back to legacy", () => {
    const tool = captureTool();
    const goodEvents = [{ role: "assistant", text: "step-x", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const variants: any[] = [
      activityFor(goodEvents, { totalEvents: 1.5 }),
      activityFor(goodEvents, { droppedEvents: -1 }),
      activityFor(goodEvents, { droppedBytes: 0.5 }),
      activityFor(goodEvents, { elapsedMs: 1.5 }),
      activityFor([{ role: "assistant", text: "step-x", truncatedChars: 1.5, thinkingChars: 0, toolCalls: [] }]),
      activityFor([{ role: "assistant", text: "step-x", truncatedChars: 0, thinkingChars: -2, toolCalls: [] }]),
      activityFor([{ role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: -3 }]),
      activityFor([{ role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 2.5 }]),
    ];
    for (const activity of variants) {
      const out = tool.renderResult(resultFor(partialDetails(activity, { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
      assert.ok(out.text.includes("running text"), out.text);
      assert.ok(!out.text.includes("step-x"), out.text);
      assert.ok(out.text.split("\n").length <= 3, out.text);
    }
  });

  it("done collapsed uses issued toolCallCount when valid, falling back to transcript count", () => {
    const tool = captureTool();
    const transcript = sampleTranscript();
    const withCount: any = { ...baseDetails(transcript), toolCallCount: 7 };
    const out = tool.renderResult(resultFor(withCount), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("7 tool calls"), out.text);
    assert.ok(!out.text.includes("1 tool calls"), out.text);
    const invalid: any = { ...baseDetails(transcript), toolCallCount: 2.5 };
    const out2 = tool.renderResult(resultFor(invalid), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(out2.text.includes("1 tool calls"), out2.text);
    const negative: any = { ...baseDetails(transcript), toolCallCount: -4 };
    const out3 = tool.renderResult(resultFor(negative), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(out3.text.includes("1 tool calls"), out3.text);
  });

  it("thinking text never appears (only chars marker)", () => {
    const tool = captureTool();
    const events = [{ role: "assistant", text: "visible", truncatedChars: 0, thinkingChars: 11, toolCalls: [] }];
    // even if a stray event tried to smuggle thinking text elsewhere, activity render only uses thinkingChars
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "visible"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("THINKING"), out.text);
    assert.ok(out.text.includes("11"), out.text);
    assert.ok(!out.text.includes("SECRET_THINKING"), out.text);
  });

  it("compact mode: <=5 lines, current-step line + footer", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "compact", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.split("\n").length <= 5, out.text);
    assert.ok(out.text.includes("\u25b6"), out.text);
    assert.ok(out.text.includes("read"), out.text);
    assert.ok(out.text.includes("turn 2"), out.text);
  });

  it("off mode: exactly legacy partial behaviour (header + preview, no activity)", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many), { mode: "off", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.equal(out.text.split("\n").length, 2, out.text);
    assert.ok(out.text.includes("running text"), out.text);
    assert.ok(!out.text.includes("step-29"), out.text);
    const outExp = tool.renderResult(resultFor(partialDetails(activityFor(many), { mode: "off", lines: 15 }), "running text"), { expanded: true, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(outExp.text.includes("running text"), outExp.text);
    assert.ok(!outExp.text.includes("step-29"), outExp.text);
  });

  it("activity uses existing tokens and no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many.slice(0, 3)), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, t, keyHintContext());
    assert.ok(out.text.includes("step-2"), out.text);
    assert.ok(!tokens.includes("dim"), tokens.join(","));
    assert.ok(tokens.includes("borderMuted"), tokens.join(","));
    assert.ok(tokens.includes("muted"), tokens.join(","));
  });

  it("done collapsed appends tool-call step count derived from toolResult events", () => {
    const tool = captureTool();
    const transcript = sampleTranscript();
    transcript.events.push({ role: "toolResult", text: "second", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "bash", isError: false, size: 6 });
    transcript.events.push({ role: "toolResult", text: "third", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "bash", isError: true, size: 5 });
    const out = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("3 tool calls"), out.text);
    assert.equal(out.text.split("\n").length, 3, out.text);
  });

  it("malformed activity falls back to legacy partial without throwing", () => {
    const tool = captureTool();
    const malformed: any[] = [
      { activity: "bad", progress: { mode: "tail", lines: 15 } },
      { activity: { events: "bad", totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, elapsedMs: 1, lastText: "x" }, progress: { mode: "tail", lines: 15 } },
      { activity: { events: [{ role: "nope", text: 1 }], totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, elapsedMs: 1, lastText: "x" }, progress: { mode: "tail", lines: 15 } },
      { activity: { events: [], totalEvents: "x", droppedEvents: 0, droppedBytes: 0, usage: {}, elapsedMs: 1, lastText: "x" }, progress: { mode: "tail", lines: 15 } },
    ];
    for (const extra of malformed) {
      const details = { model: "p/m", thinkingLevel: "high", isError: false, ...extra };
      const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
      assert.ok(out.text.includes("running text"), out.text);
      assert.ok(out.text.includes("\u2026 running"), out.text);
      assert.ok(out.text.split("\n").length <= 3, out.text);
    }
  });
});

describe("renderResult token scheme", () => {
  it("collapsed preview uses toolOutput token and no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, t, keyHintContext());
    assert.ok(out.text.includes("final answer"), out.text);
    assert.ok(tokens.includes("toolOutput"), tokens.join(","));
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("expanded role tags use distinct tokens and no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, t, keyHintContext());
    assert.ok(out.text.includes("USER"), out.text);
    assert.ok(out.text.includes("TOOL-CALL"), out.text);
    assert.ok(out.text.includes("TOOL read"), out.text);
    for (const tok of ["accent", "toolTitle", "warning", "thinkingText", "toolOutput", "muted", "borderMuted"]) assert.ok(tokens.includes(tok), `${tok} in ${tokens.join(",")}`);
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("divider present in expanded view", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, t, keyHintContext());
    assert.ok(out.text.includes("\u2500"), out.text);
    assert.ok(tokens.includes("borderMuted"), tokens.join(","));
  });

  it("keyHint is wrapped in muted (no dim token from this extension)", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, t, keyHintContext());
    assert.ok(out.text.includes("[app.tools.expand to expand]"), out.text);
    assert.ok(tokens.includes("muted"), tokens.join(","));
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("running renders \u2026 not \u2713 in collapsed and expanded partial paths", () => {
    const tool = captureTool();
    for (const expanded of [false, true]) {
      const { theme: t, tokens } = freshTheme();
      const out = tool.renderResult(resultFor({ model: "p/m", thinkingLevel: "high", isError: false }, "running text"), { expanded, isPartial: true }, t, keyHintContext());
      assert.ok(out.text.includes("\u2026"), out.text);
      assert.ok(!out.text.includes("\u2713"), out.text);
      assert.ok(tokens.includes("muted"), tokens.join(","));
      assert.ok(!tokens.includes("dim"), tokens.join(","));
    }
  });

  it("success shows \u2713 ok and failure shows \u2717 failed", () => {
    const tool = captureTool();
    const ok = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(ok.text.includes("\u2713") && ok.text.includes("ok"), ok.text);
    const failDetails = { ...baseDetails(sampleTranscript()), isError: true, source: "classifier", notes: [] as string[], truncatedBytes: 0 };
    const fail = tool.renderResult(resultFor(failDetails, "boom\nmore detail"), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(fail.text.includes("\u2717") && fail.text.includes("failed"), fail.text);
    assert.ok(!fail.text.includes("\u2713"), fail.text);
  });

  it("truncated / fallback / noted results render \u2713 ok, never degraded", () => {
    const tool = captureTool();
    const variants: any[] = [
      { ...baseDetails(sampleTranscript()), source: "default" },
      { ...baseDetails(sampleTranscript()), notes: ["classifier failed: x"] },
      { ...baseDetails(sampleTranscript()), truncatedBytes: 42 },
      baseDetails({ ...sampleTranscript(), droppedEvents: 2, droppedBytes: 10 }),
      // All degraded conditions combined still render ok (truncation is the norm).
      { ...baseDetails({ ...sampleTranscript(), droppedEvents: 2, droppedBytes: 10 }), source: "default", notes: ["classifier failed: x"], truncatedBytes: 42 },
    ];
    for (const details of variants) {
      const { theme: t, tokens } = freshTheme();
      const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, t, keyHintContext());
      assert.ok(out.text.includes("\u2713") && out.text.includes("ok"), out.text);
      assert.ok(!out.text.includes("degraded"), out.text);
      assert.ok(tokens.includes("success"), tokens.join(","));
      assert.ok(!tokens.includes("warning"), tokens.join(","));
    }
  });

  it("renderCall uses toolTitle, accent and muted with no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderCall({ task: "do something" }, t, {});
    assert.ok(out.text.includes("smart_dispatch"), out.text);
    assert.ok(out.text.includes("do something"), out.text);
    for (const tok of ["toolTitle", "accent", "muted"]) assert.ok(tokens.includes(tok), `${tok} in ${tokens.join(",")}`);
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("expanded USER/ASSISTANT payloads are wrapped in the text token (fails on unstyled code)", () => {
    const tool = captureTool();
    const markerTheme: any = {
      fg: (style: string, text: string) => `<${style}>${text}</${style}>`,
      bold: (text: string) => text,
      italic: (text: string) => text,
    };
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, markerTheme, keyHintContext());
    assert.ok(out.text.includes("<text>do the thing</text>"), out.text);
    assert.ok(out.text.includes("<text>working</text>"), out.text);
    assert.ok(out.text.includes("<text>final answer</text>"), out.text);
    assert.ok(out.text.includes("<toolOutput>file contents (18 bytes)</toolOutput>"), out.text);
    assert.ok(out.text.includes("<toolOutput>read {\"path\":\"a.txt\"}</toolOutput>"), out.text);
    assert.ok(out.text.includes("<muted> \u2192 </muted>"), out.text);
    assert.ok(!out.text.includes("USER </accent>do the thing"), out.text);
  });

  it("non-error evidence in partial-expanded and fallback paths uses the text token", () => {
    const tool = captureTool();
    const markerTheme: any = {
      fg: (style: string, text: string) => `<${style}>${text}</${style}>`,
      bold: (text: string) => text,
      italic: (text: string) => text,
    };
    const partial = tool.renderResult(resultFor({ model: "p/m", thinkingLevel: "high", isError: false }, "running text"), { expanded: true, isPartial: true }, markerTheme, keyHintContext());
    assert.ok(partial.text.includes("<text>running text</text>"), partial.text);
    const fallback = tool.renderResult(resultFor(baseDetails(undefined), "final answer"), { expanded: true, isPartial: false }, markerTheme, keyHintContext());
    assert.ok(fallback.text.includes("<text>final answer</text>"), fallback.text);
  });

  it("error evidence first line uses error token, rest muted, in expanded fallback", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const details = { ...baseDetails(undefined), isError: true };
    const out = tool.renderResult(resultFor(details, "first boom\nsecond line"), { expanded: true, isPartial: false }, t, keyHintContext());
    assert.ok(out.text.includes("first boom"), out.text);
    assert.ok(out.text.includes("second line"), out.text);
    assert.ok(tokens.includes("error"), tokens.join(","));
    assert.ok(tokens.includes("muted"), tokens.join(","));
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });
});

describe("truncation limits and unified \u2026 ellipsis", () => {
  const markerTheme: any = {
    fg: (style: string, text: string) => `<${style}>${text}</${style}>`,
    bold: (text: string) => text,
    italic: (text: string) => text,
  };

  it("renderCall shows an 80-char task in full (above the old 60-char limit)", () => {
    const tool = captureTool();
    const task = "t".repeat(80);
    const out = tool.renderCall({ task }, markerTheme, {});
    assert.ok(out.text.includes(`<muted> \u2014 ${task}</muted>`), out.text);
    assert.ok(!out.text.includes("..."), out.text);
  });

  it("renderCall does not truncate a task of exactly 100 chars", () => {
    const tool = captureTool();
    const task = "t".repeat(100);
    const out = tool.renderCall({ task }, markerTheme, {});
    assert.ok(out.text.includes(`<muted> \u2014 ${task}</muted>`), out.text);
    assert.ok(!out.text.includes(`${task}\u2026`), out.text);
    assert.ok(!out.text.includes("..."), out.text);
  });

  it("renderCall truncates a >100-char task at 100 chars with \u2026 inside the muted token", () => {
    const tool = captureTool();
    const task = "t".repeat(150);
    const out = tool.renderCall({ task }, markerTheme, {});
    assert.ok(out.text.includes(`<muted> \u2014 ${"t".repeat(100)}\u2026</muted>`), out.text);
    assert.ok(!out.text.includes("t".repeat(101)), out.text);
    assert.ok(!out.text.includes("..."), out.text);
  });

  it("collapsed preview truncates at 100 chars with \u2026 inside the toolOutput token", () => {
    const tool = captureTool();
    const text = "b".repeat(150);
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript()), text), { expanded: false, isPartial: false }, markerTheme, keyHintContext());
    assert.ok(out.text.includes(`<toolOutput>${"b".repeat(100)}\u2026</toolOutput>`), out.text);
    assert.ok(!out.text.includes("b".repeat(101)), out.text);
    assert.ok(!out.text.includes("..."), out.text);
  });

  it("expanded event rows truncate at RENDER_WIDTH (160) with \u2026 styled as the row body", () => {
    const tool = captureTool();
    const transcript = {
      v: 1,
      droppedEvents: 0,
      droppedBytes: 0,
      events: [
        { role: "user", text: "x".repeat(500), truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
        { role: "toolResult", text: "y".repeat(500), truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 500 },
      ],
    };
    const out = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, markerTheme, keyHintContext());
    // truncateToWidth keeps RENDER_WIDTH - 1 chars plus the 1-char ellipsis.
    assert.ok(out.text.includes(`<text>${"x".repeat(159)}\u2026</text>`), out.text);
    assert.ok(out.text.includes(`<toolOutput>${"y".repeat(159)}\u2026</toolOutput>`), out.text);
    assert.ok(!out.text.includes("x".repeat(160)), out.text);
    assert.ok(!out.text.includes("..."), out.text);
  });

  it("compact current-step line truncates with \u2026 inside the toolOutput token", () => {
    const tool = captureTool();
    const label = `read ${"a".repeat(500)}`;
    const activity: any = {
      events: [{ role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a".repeat(500) }] }],
      totalEvents: 1,
      droppedEvents: 0,
      droppedBytes: 0,
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: 10 },
      elapsedMs: 42000,
      lastText: "running text",
    };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "compact", lines: 15 } };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, markerTheme, keyHintContext());
    assert.ok(out.text.includes(`<toolOutput>${label.slice(0, 159)}\u2026</toolOutput>`), out.text);
    assert.ok(!out.text.includes("..."), out.text);
  });
});

describe("ctx footer and formatTokens", () => {
  it("completed head shows ctx last, with in/out/ctx formatted (12.3k/4.5k/8.1k example)", () => {
    const tool = captureTool();
    const details: any = { ...baseDetails(sampleTranscript()), usage: { input: 12300, output: 4500, cacheRead: 0, cacheWrite: 0, cost: 0.1234, turns: 9, lastInput: 8100 } };
    const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("in 12.3k out 4.5k turns 9 $0.1234 ctx 8.1k"), out.text);
  });

  it("formatTokens thresholds via rendered footers: 999/1000/12345/1500000", () => {
    const tool = captureTool();
    const cases: [number, string][] = [[999, "999"], [1000, "1k"], [1200, "1.2k"], [10000, "10k"], [12345, "12.3k"], [999999, "1M"], [1500000, "1.5M"]];
    for (const [n, expected] of cases) {
      const details: any = { ...baseDetails(sampleTranscript()), usage: { input: n, output: n, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: n } };
      const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
      assert.ok(out.text.includes(`in ${expected} out ${expected}`), `${n}: ${out.text}`);
      assert.ok(out.text.includes(`ctx ${expected}`), `${n}: ${out.text}`);
    }
  });

  it("partial footer shows formatted in/out and ctx before the expand hint", () => {
    const tool = captureTool();
    const events = manySafe();
    function manySafe() { return [{ role: "assistant", text: "step", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }]; }
    const activity: any = { events, totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 12300, output: 4500, cacheRead: 0, cacheWrite: 0, cost: 0.1234, turns: 9, lastInput: 8100 }, elapsedMs: 42000, lastText: "running text" };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "tail", lines: 15 } };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("turn 9"), out.text);
    assert.ok(out.text.includes("in 12.3k out 4.5k"), out.text);
    assert.ok(out.text.includes("42s"), out.text);
    const last = out.text.split("\n").pop() ?? "";
    assert.ok(last.includes("ctx 8.1k"), last);
    assert.ok(last.indexOf("ctx 8.1k") < last.indexOf("to expand"), last);
  });

  it("missing or NaN lastInput renders ctx ? without throwing (completed and partial)", () => {
    const tool = captureTool();
    for (const usage of [
      { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2 },
      { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: Number.NaN },
    ]) {
      const details: any = { ...baseDetails(sampleTranscript()), usage };
      const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
      assert.ok(out.text.includes("ctx ?"), out.text);
      assert.ok(!out.text.includes("NaN") && !out.text.includes("undefined"), out.text);
    }
    const events = [{ role: "assistant", text: "step", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const activity: any = { events, totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2 }, elapsedMs: 42000, lastText: "running text" };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "tail", lines: 15 } };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(out.text.includes("ctx ?"), out.text);
    assert.ok(out.text.includes("step"), out.text);
  });

  it("footer stays <=160 cols with a long hint and ctx survives truncation", () => {
    const tool = captureTool();
    const events = [{ role: "assistant", text: "step", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const activity: any = { events, totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 12300, output: 4500, cacheRead: 0, cacheWrite: 0, cost: 0.1234, turns: 9, lastInput: 8100 }, elapsedMs: 42000, lastText: "running text" };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "tail", lines: 15 } };
    const longHint: any = { keyHint: (_k: string, description: string) => `[${"h".repeat(300)} ${description}]` };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, longHint);
    const last = out.text.split("\n").pop() ?? "";
    assert.ok(last.length <= 160, `footer ${last.length} cols: ${last}`);
    assert.ok(last.includes("ctx 8.1k"), last);
  });
});

describe("ANSI background survives truncation (no full SGR reset around ellipsis)", () => {
  it("expanded transcript with >160-char lines emits no \\x1b[0m and ellipsis is followed only by \\x1b[39m", () => {
    const tool = captureTool();
    // Realistic ANSI theme: fg emits only a colour-set + 39m reset (bg preserved), like pi theme.fg().
    const ansiTheme: any = {
      fg: (_style: string, text: string) => "\x1b[38;5;240m" + text + "\x1b[39m",
      bold: (text: string) => text,
      italic: (text: string) => text,
    };
    const transcript = {
      v: 1,
      droppedEvents: 0,
      droppedBytes: 0,
      events: [
        { role: "user", text: "x".repeat(500), truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
        { role: "toolResult", text: "y".repeat(500), truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 500 },
      ],
    };
    const out = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, ansiTheme, keyHintContext());
    // Host Box bg must survive: truncateToWidth's \x1b[0m around "…" would kill it from the ellipsis onward.
    assert.ok(!out.text.includes("\x1b[0m"), JSON.stringify(out.text));
    assert.ok(out.text.includes("\u2026\x1b[39m"), JSON.stringify(out.text));
    assert.ok(out.text.includes("x".repeat(159) + "\u2026\x1b[39m"), JSON.stringify(out.text));
    assert.ok(out.text.includes("y".repeat(159) + "\u2026\x1b[39m"), JSON.stringify(out.text));
    assert.ok(!out.text.includes("\u2026\x1b[0m"), JSON.stringify(out.text));
  });
});
