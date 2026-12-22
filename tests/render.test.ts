import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

// The extension intentionally does not register when SMART_DISPATCH_CHILD=1;
// a host shell may export it (e.g. when this test run is itself a dispatch child),
// so clear it before importing/registering the tool under test.
delete process.env.SMART_DISPATCH_CHILD;
register(new URL("./stubs-loader.mjs", import.meta.url));
const { rendered } = await import("./stubs/render-helpers.mjs");
const { default: registerExtension, getJobRegistry } = await import("../src/index.ts");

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

// Zero-width styling for width-sensitive assertions: each token is an SGR code, `decodeStyles` maps it back to `<token>`.
const SGR_CODES: Record<string, number> = { success: 32, error: 31, warning: 33, accent: 36, toolTitle: 35, toolOutput: 37, muted: 90, borderMuted: 94, text: 97 };
const sgrTheme: any = {
  fg: (style: string, text: string) => `\x1b[${SGR_CODES[style]}m${text}\x1b[39m`,
  bold: (text: string) => text,
  italic: (text: string) => `\x1b[3m${text}\x1b[23m`,
};
function decodeStyles(text: string): string {
  const names = Object.fromEntries(Object.entries(SGR_CODES).map(([k, v]) => [String(v), k]));
  return text.replace(/\x1b\[(\d+)m/g, (_m, code: string) => (code === "39" ? "</>" : code === "3" ? "<i>" : code === "23" ? "</i>" : `<${names[code]}>`));
}

function keyHintContext(): any {
  return {
    keyHint: (keybinding: string, description: string) => `[${keybinding} ${description}]`,
  };
}

function baseDetails(transcript: unknown) {
  return {
    action: "review",
    difficulty: "hard",
    model: "p/m",
    thinkingLevel: "high",
    usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: 10 },
    exitCode: 0,
    stopReason: "stop",
    isError: false,
    source: "config",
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
    assert.ok(rendered(out).includes("to expand"), rendered(out));
    assert.ok(rendered(out).includes("app.tools.expand"), rendered(out));
    assert.ok(rendered(out).includes("final answer"), rendered(out));
  });

  it("collapsed degrades gracefully without keyHint", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, theme, {});
    assert.ok(rendered(out).includes("final answer"), rendered(out));
    const out2 = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, theme, undefined);
    assert.ok(rendered(out2).includes("final answer"), rendered(out2));
  });

  it("expanded shows the brief row, narration, the paired call row and a thought marker without thinking text", () => {
    const tool = captureTool();
    const rows = rendered(tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, theme, keyHintContext()), 80).split("\n");
    assert.ok(rows[0].startsWith("\u2713 ok smart_dispatch review/hard p/m high"), rows[0]);
    assert.equal(rows[1], "exit 0 stop stop events 4");
    assert.equal(rows[2], "\u2500".repeat(80));
    assert.equal(rows[3], "  brief: do the thing (1 line)");
    assert.equal(rows[4], "  \u201cworking\u201d \u00b7 thought");
    assert.match(rows[5], /^\u2713 read   a\.txt +18 B$/);
    assert.equal(rows[5].length, 80, rows[5]);
    assert.equal(rows[6], "  \u201cfinal answer\u201d");
    assert.ok(rows.slice(7).join(" ").includes("Parent model received only the final-text prefix; this is the retained transcript (intermediate narration capped at 6 rows). Dropped 0 events, 0 bytes."), rows.join("\n"));
  });

  it("expanded wraps intermediate narration to at most 6 rows, then \u2026, and shows the final answer in full", () => {
    const tool = captureTool();
    const transcript = sampleTranscript();
    const paras = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}-${i}`).join("\n");
    transcript.events[1] = { ...transcript.events[1], text: paras("mid", 10) };
    transcript.events[3] = { ...transcript.events[3], text: paras("para", 60) };
    const out = rendered(tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, theme, keyHintContext()), 80);
    assert.ok(out.includes("  \u201cmid-0 \u00b7 thought\n   mid-1\n"), out);
    assert.ok(out.includes("   mid-5\n   \u2026\n"), out);
    assert.ok(!out.includes("mid-6"), out);
    assert.ok(out.includes("  \u201cpara-0\n   para-1\n"), out);
    assert.ok(out.includes("   para-59\u201d\n"), out);
    for (const line of out.split("\n")) assert.ok(line.length <= 80, line);
  });

  it("expanded: a narration cut by the transcript cap ends with … N chars not retained", () => {
    const tool = captureTool();
    const transcript = sampleTranscript();
    transcript.events[3] = { ...transcript.events[3], truncatedChars: 1234 };
    const { theme: t, tokens } = freshTheme();
    const rows = rendered(tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, t, keyHintContext()), 80).split("\n");
    assert.equal(rows[6], "  \u201cfinal answer\u201d");
    assert.equal(rows[7], "   \u2026 1234 chars not retained");
    assert.ok(!tokens.includes("dim"), tokens.join(","));
    const styled = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, sgrTheme, keyHintContext()).render(80);
    assert.ok(styled.includes("\x1b[90m   \u2026 1234 chars not retained\x1b[39m"), styled.join("\n"));
    assert.ok(!styled.join("\n").includes("\x1b[0m"));
  });

  it("expanded: a call that never got a result shows ? and no result retained; dropped events get a gap marker", () => {
    const tool = captureTool();
    const transcript = { v: 1, droppedEvents: 3, droppedBytes: 50, events: [{ role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bash", argsPreview: '{"command":"ls"}' }] }] };
    const rows = rendered(tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, theme, keyHintContext()), 60).split("\n");
    assert.equal(rows[3], "\u2026 3 events not retained (transcript cap)");
    assert.match(rows[4], /^\? bash   \$ ls +no result retained$/);
    assert.ok(rows[5].startsWith("\u26a0 Parent model received only the final-text prefix;"), rows.join("\n"));
  });

  it("fallback (missing or malformed transcript) renders without throwing", () => {
    const tool = captureTool();
    for (const transcript of [undefined, { v: 2, events: [], droppedEvents: 0, droppedBytes: 0 }, { v: 1, events: [{ role: "nope", text: 1 }], droppedEvents: 0, droppedBytes: 0 }, { v: 1, events: "bad", droppedEvents: 0, droppedBytes: 0 }]) {
      const out = tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, theme, keyHintContext());
      assert.ok(rendered(out).includes("transcript unavailable (recorded before transcript retention)"), rendered(out));
      assert.ok(rendered(out).includes("final answer"), rendered(out));
    }
  });

  it("partial renders running text without transcript fallback", () => {
    const tool = captureTool();
    const details = { model: "p/m", thinkingLevel: "high", isError: false };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: true, isPartial: true }, theme, keyHintContext());
    assert.ok(rendered(out).includes("running text"), rendered(out));
    assert.ok(!rendered(out).includes("transcript unavailable"), rendered(out));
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
    const lineCount = rendered(out).split("\n").length;
    assert.ok(lineCount <= 15, `lines ${lineCount}:\n${rendered(out)}`);
    assert.ok(rendered(out).includes("\u201cstep-29\u201d"), rendered(out));
    assert.ok(!rendered(out).includes("\u25b6"), rendered(out));
    assert.ok(rendered(out).includes("\u2191 19 earlier steps"), rendered(out));
    assert.ok(!rendered(out).includes("\u201cstep-18\u201d"), "oldest rows trimmed");
    assert.ok(rendered(out).includes("\u201cstep-19\u201d"), rendered(out));
    assert.ok(rendered(out).includes("\u2026 running"), rendered(out));
    assert.ok(rendered(out).includes("42s"), rendered(out));
  });

  it("tail default (no progress in details) caps at 15 lines", () => {
    const tool = captureTool();
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity: activityFor(many) };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).split("\n").length <= 15, rendered(out));
  });

  it("elapsed formatting: 1m05s and footer stats + expand hint", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many.slice(0, 2), { elapsedMs: 65000 }), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("1m05s"), rendered(out));
    assert.ok(rendered(out).includes("turn 2"), rendered(out));
    assert.ok(rendered(out).includes("in 10 cr 0 cw 0 out 20"), rendered(out));
    assert.ok(rendered(out).includes("$0.0100"), rendered(out));
    assert.ok(rendered(out).includes("to expand"), rendered(out));
  });

  it("expanded running shows all snapshot rows uncapped plus snapshot-bounded marker", () => {
    const tool = captureTool();
    const act = activityFor(many, { totalEvents: 80 });
    const out = tool.renderResult(resultFor(partialDetails(act, { mode: "tail", lines: 5 }), "running text"), { expanded: true, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("step-0"), rendered(out));
    assert.ok(rendered(out).includes("step-29"), rendered(out));
    assert.ok(rendered(out).includes("\u2026 50 earlier events not in the live window"), rendered(out));
    assert.ok(rendered(out).includes("to collapse"), rendered(out));
    assert.ok(rendered(out).split("\n").length > 15, rendered(out));
  });

  it("current step: unmatched toolCall gets \u25b6, completed get \u2713, error toolResult gets \u2717", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }] },
      { role: "toolResult", text: "ok output", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 9 },
      { role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bash", argsPreview: "ls" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("\u25b6"), rendered(out));
    assert.ok(rendered(out).includes("bash"), rendered(out));
    assert.ok(rendered(out).includes("\u2713"), rendered(out));
  });

  it("FIFO: two calls in one message with zero results are both pending", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }, { name: "bash", argsPreview: "ls" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.equal(rendered(out).split("\u25b6").length - 1, 2, rendered(out));
    assert.ok(rendered(out).includes("read"), rendered(out));
    assert.ok(rendered(out).includes("bash"), rendered(out));
  });

  it("FIFO: an orphan toolResult is ignored and does not cancel a pending call", () => {
    const tool = captureTool();
    const events = [
      { role: "toolResult", text: "orphan", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "gone", isError: false, size: 6 },
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }, { name: "bash", argsPreview: "ls" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.equal(rendered(out).split("\u25b6").length - 1, 2, rendered(out));
  });

  it("FIFO: one result completes the oldest pending call, the newer stays pending", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }, { name: "bash", argsPreview: "ls" }] },
      { role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "read", isError: false, size: 2 },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    const lines = rendered(out).split("\n");
    const readLine = lines.find((l) => l.includes("read")) ?? "";
    const bashLine = lines.find((l) => l.includes("bash")) ?? "";
    assert.ok(readLine.includes("\u2713") && !readLine.includes("\u25b6"), readLine);
    assert.ok(bashLine.includes("\u25b6"), bashLine);
  });

  it("tail shows one row per narration step and counts hidden steps, not lines (lines:5)", () => {
    const tool = captureTool();
    const multi = Array.from({ length: 10 }, (_, i) => `multi-${i}`).join("\n");
    const events = [
      { role: "assistant", text: multi, truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
      { role: "assistant", text: "middle", truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
      { role: "assistant", text: "newest", truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 5 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    const lineCount = rendered(out).split("\n").length;
    assert.ok(lineCount <= 5, `lines ${lineCount}:\n${rendered(out)}`);
    assert.ok(rendered(out).includes("\u2191 2 earlier steps"), rendered(out));
    assert.ok(rendered(out).includes("newest"), rendered(out));
    const last = rendered(out).split("\n").pop() ?? "";
    assert.ok(last.includes("turn 2"), last);
    assert.ok(last.includes("to expand"), last);
  });

  it("tail trimming guarantees footer and <= lines even when only one multi-line event exists", () => {
    const tool = captureTool();
    const multi = Array.from({ length: 10 }, (_, i) => `only-${i}`).join("\n");
    const events = [{ role: "assistant", text: multi, truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 5 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).split("\n").length <= 5, rendered(out));
    const last = rendered(out).split("\n").pop() ?? "";
    assert.ok(last.includes("turn 2"), last);
    assert.ok(rendered(out).includes("\u201conly-0\u201d"), rendered(out));
    assert.ok(!rendered(out).includes("only-1"), rendered(out));
  });

  it("newline in tool names is sanitized and does not break the line cap", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bad\nname", argsPreview: "a" }] },
      { role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "evil\nname", isError: false, size: 2 },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).split("\n").length <= 15, rendered(out));
    assert.ok(!rendered(out).includes("bad\nname"), rendered(out));
    assert.ok(!rendered(out).includes("evil\nname"), rendered(out));
    assert.ok(rendered(out).includes("\u2713 bad name"), rendered(out));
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
      assert.ok(rendered(out).includes("running text"), rendered(out));
      assert.ok(!rendered(out).includes("step-x"), rendered(out));
      assert.ok(rendered(out).split("\n").length <= 3, rendered(out));
    }
  });

  it("done collapsed uses issued toolCallCount when valid, falling back to transcript count", () => {
    const tool = captureTool();
    const transcript = sampleTranscript();
    const withCount: any = { ...baseDetails(transcript), toolCallCount: 7 };
    const out = tool.renderResult(resultFor(withCount), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("7 tool calls"), rendered(out));
    assert.ok(!rendered(out).includes("1 tool call"), rendered(out));
    const invalid: any = { ...baseDetails(transcript), toolCallCount: 2.5 };
    const out2 = tool.renderResult(resultFor(invalid), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out2).includes("1 tool call"), rendered(out2));
    assert.ok(!rendered(out2).includes("1 tool calls"), rendered(out2));
    const negative: any = { ...baseDetails(transcript), toolCallCount: -4 };
    const out3 = tool.renderResult(resultFor(negative), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out3).includes("1 tool call"), rendered(out3));
  });

  it("thinking text never appears (only a thought marker)", () => {
    const tool = captureTool();
    const events = [{ role: "assistant", text: "visible", truncatedChars: 0, thinkingChars: 11, toolCalls: [] }];
    // even if a stray event tried to smuggle thinking text elsewhere, activity render only uses thinkingChars
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "tail", lines: 15 }), "visible"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("\u201cvisible\u201d \u00b7 thought"), rendered(out));
    assert.ok(!rendered(out).includes("SECRET_THINKING"), rendered(out));
  });

  it("compact mode: <=5 lines, current-step line + footer", () => {
    const tool = captureTool();
    const events = [
      { role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "a" }] },
    ];
    const out = tool.renderResult(resultFor(partialDetails(activityFor(events), { mode: "compact", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).split("\n").length <= 5, rendered(out));
    assert.ok(rendered(out).includes("\u25b6"), rendered(out));
    assert.ok(rendered(out).includes("read"), rendered(out));
    assert.ok(rendered(out).includes("turn 2"), rendered(out));
  });

  it("off mode: exactly legacy partial behaviour (header + preview, no activity)", () => {
    const tool = captureTool();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many), { mode: "off", lines: 15 }), "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.equal(rendered(out).split("\n").length, 2, rendered(out));
    assert.ok(rendered(out).includes("running text"), rendered(out));
    assert.ok(!rendered(out).includes("step-29"), rendered(out));
    const outExp = tool.renderResult(resultFor(partialDetails(activityFor(many), { mode: "off", lines: 15 }), "running text"), { expanded: true, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(outExp).includes("running text"), rendered(outExp));
    assert.ok(!rendered(outExp).includes("step-29"), rendered(outExp));
  });

  it("activity uses existing tokens and no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(partialDetails(activityFor(many.slice(0, 3)), { mode: "tail", lines: 15 }), "running text"), { expanded: false, isPartial: true }, t, keyHintContext());
    assert.ok(rendered(out).includes("step-2"), rendered(out));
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
    assert.ok(rendered(out).includes("3 tool calls"), rendered(out));
    const rows = rendered(out).split("\n");
    assert.equal(rows.length, 4, rendered(out));
    assert.ok(rows[0].endsWith("\u00b7 3 tool calls (1 failed)"), rows[0]);
    assert.equal(rows[2], "  read\u00d71", rendered(out));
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
      assert.ok(rendered(out).includes("running text"), rendered(out));
      assert.ok(rendered(out).includes("\u2026 running"), rendered(out));
      assert.ok(rendered(out).split("\n").length <= 3, rendered(out));
    }
  });
});

describe("renderResult token scheme", () => {
  it("collapsed preview uses toolOutput token and no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, t, keyHintContext());
    assert.ok(rendered(out).includes("final answer"), rendered(out));
    assert.ok(tokens.includes("toolOutput"), tokens.join(","));
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("expanded step rows use theme tokens and no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, t, keyHintContext());
    assert.ok(rendered(out, 80).includes("read"), rendered(out, 80));
    for (const tok of ["accent", "toolTitle", "success", "toolOutput", "muted", "borderMuted"]) assert.ok(tokens.includes(tok), `${tok} in ${tokens.join(",")}`);
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("divider present in expanded view", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, t, keyHintContext());
    assert.ok(rendered(out).includes("\u2500"), rendered(out));
    assert.ok(tokens.includes("borderMuted"), tokens.join(","));
  });

  it("keyHint is wrapped in muted (no dim token from this extension)", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, t, keyHintContext());
    assert.ok(rendered(out).includes("[app.tools.expand to expand]"), rendered(out));
    assert.ok(tokens.includes("muted"), tokens.join(","));
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("running renders \u2026 not \u2713 in collapsed and expanded partial paths", () => {
    const tool = captureTool();
    for (const expanded of [false, true]) {
      const { theme: t, tokens } = freshTheme();
      const out = tool.renderResult(resultFor({ model: "p/m", thinkingLevel: "high", isError: false }, "running text"), { expanded, isPartial: true }, t, keyHintContext());
      assert.ok(rendered(out).includes("\u2026"), rendered(out));
      assert.ok(!rendered(out).includes("\u2713"), rendered(out));
      assert.ok(tokens.includes("muted"), tokens.join(","));
      assert.ok(!tokens.includes("dim"), tokens.join(","));
    }
  });

  it("success shows \u2713 ok and failure shows \u2717 failed", () => {
    const tool = captureTool();
    const ok = tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(ok).includes("\u2713") && rendered(ok).includes("ok"), rendered(ok));
    const failDetails = { ...baseDetails(sampleTranscript()), isError: true, source: "config", notes: [] as string[], truncatedBytes: 0 };
    const fail = tool.renderResult(resultFor(failDetails, "boom\nmore detail"), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(fail).includes("\u2717") && rendered(fail).includes("failed"), rendered(fail));
    assert.ok(!rendered(fail).includes("\u2713"), rendered(fail));
  });

  it("truncated / fallback / noted results render \u2713 ok, never degraded", () => {
    const tool = captureTool();
    const variants: any[] = [
      { ...baseDetails(sampleTranscript()), source: "pi-default", model: undefined, thinkingLevel: undefined },
      { ...baseDetails(sampleTranscript()), source: "override", notes: ["model \"x\" matched \"p/m\" via bare id"] },
      { ...baseDetails(sampleTranscript()), truncatedBytes: 42 },
      baseDetails({ ...sampleTranscript(), droppedEvents: 2, droppedBytes: 10 }),
      // All degraded conditions combined still render ok (truncation is the norm).
      { ...baseDetails({ ...sampleTranscript(), droppedEvents: 2, droppedBytes: 10 }), source: "pi-default", model: undefined, thinkingLevel: undefined, notes: ["no config for review/hard → Pi default model"], truncatedBytes: 42 },
    ];
    for (const details of variants) {
      const { theme: t, tokens } = freshTheme();
      const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, t, keyHintContext());
      assert.ok(rendered(out).includes("\u2713") && rendered(out).includes("ok"), rendered(out));
      assert.ok(!rendered(out).includes("degraded"), rendered(out));
      assert.ok(tokens.includes("success"), tokens.join(","));
      assert.ok(!tokens.includes("warning"), tokens.join(","));
    }
  });

  it("renderCall uses toolTitle, accent and muted with no dim", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const out = tool.renderCall({ task: "do something" }, t, {});
    assert.ok(rendered(out).includes("smart_dispatch"), rendered(out));
    assert.ok(rendered(out).includes("do something"), rendered(out));
    for (const tok of ["toolTitle", "accent", "muted"]) assert.ok(tokens.includes(tok), `${tok} in ${tokens.join(",")}`);
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });

  it("renderCall shows action/difficulty and the routed target only when known (no … placeholder)", () => {
    const tool = captureTool();
    const plain = (t: string) => t;
    const t: any = { fg: (_s: string, text: string) => text, bold: plain, italic: plain };
    const before = tool.renderCall({ task: "unrouted task", action: "find", difficulty: "easy" }, t, {});
    assert.equal(rendered(before), "smart_dispatch find/easy — unrouted task");
    const noArgs = tool.renderCall({ task: "t" }, t, {});
    assert.ok(rendered(noArgs).includes("?/?"), rendered(noArgs));
  });

  it("renderResult head shows [action/difficulty, model thinking] or pi default", () => {
    const tool = captureTool();
    const t: any = { fg: (_s: string, text: string) => text, bold: (x: string) => x, italic: (x: string) => x };
    const render = (details: any) => rendered(tool.renderResult(resultFor(details, "out"), { expanded: false, isPartial: false }, t, keyHintContext())).split("\n")[0] as string;
    assert.match(render(baseDetails(sampleTranscript())), /smart_dispatch review\/hard p\/m high /);
    const piDefault = render({ ...baseDetails(sampleTranscript()), source: "pi-default", model: undefined, thinkingLevel: undefined });
    assert.match(piDefault, /smart_dispatch review\/hard pi default /);
    assert.ok(!piDefault.includes("p/m"), piDefault);
    const noThinking = render({ ...baseDetails(sampleTranscript()), source: "override", thinkingLevel: undefined });
    assert.match(noThinking, /smart_dispatch review\/hard p\/m /);
    const partial = rendered(tool.renderResult(resultFor({ action: "find", difficulty: "easy", source: "pi-default", isError: false }, "running"), { expanded: false, isPartial: true }, t, keyHintContext())).split("\n")[0];
    assert.match(partial, /smart_dispatch find\/easy pi default/);
    const errNoRoute = render({ action: "find", difficulty: "easy", isError: true });
    assert.match(errNoRoute, /failed smart_dispatch find\/easy/);
    assert.ok(!errNoRoute.includes("pi default"), errNoRoute);
  });

  it("expanded step rows style glyph, name, label, meta, narration and brief separately (fails on unstyled code)", () => {
    const tool = captureTool();
    const out = decodeStyles(rendered(tool.renderResult(resultFor(baseDetails(sampleTranscript())), { expanded: true, isPartial: false }, sgrTheme, keyHintContext()), 80));
    assert.ok(out.includes("<muted>  brief: do the thing (1 line)</>"), out);
    assert.ok(out.includes("<muted><i>  \u201cworking\u201d</i></><muted> \u00b7 thought</>"), out);
    assert.match(out, /<success>\u2713<\/> <accent>read  <\/> <toolOutput>a\.txt<\/> +<muted>18 B<\/>/);
    assert.ok(out.includes("<muted><i>  \u201cfinal answer\u201d</i></>"), out);
  });

  it("non-error evidence in partial-expanded and fallback paths uses the text token", () => {
    const tool = captureTool();
    const markerTheme: any = {
      fg: (style: string, text: string) => `<${style}>${text}</${style}>`,
      bold: (text: string) => text,
      italic: (text: string) => text,
    };
    const partial = tool.renderResult(resultFor({ model: "p/m", thinkingLevel: "high", isError: false }, "running text"), { expanded: true, isPartial: true }, markerTheme, keyHintContext());
    assert.ok(rendered(partial).includes("<text>running text</text>"), rendered(partial));
    const fallback = tool.renderResult(resultFor(baseDetails(undefined), "final answer"), { expanded: true, isPartial: false }, markerTheme, keyHintContext());
    assert.ok(rendered(fallback).includes("<text>final answer</text>"), rendered(fallback));
  });

  it("error evidence first line uses error token, rest muted, in expanded fallback", () => {
    const tool = captureTool();
    const { theme: t, tokens } = freshTheme();
    const details = { ...baseDetails(undefined), isError: true };
    const out = tool.renderResult(resultFor(details, "first boom\nsecond line"), { expanded: true, isPartial: false }, t, keyHintContext());
    assert.ok(rendered(out).includes("first boom"), rendered(out));
    assert.ok(rendered(out).includes("second line"), rendered(out));
    assert.ok(tokens.includes("error"), tokens.join(","));
    assert.ok(tokens.includes("muted"), tokens.join(","));
    assert.ok(!tokens.includes("dim"), tokens.join(","));
  });
});

describe("truncation limits and unified \u2026 ellipsis", () => {
  const plainTheme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
  const markerTheme: any = {
    fg: (style: string, text: string) => `<${style}>${text}</${style}>`,
    bold: (text: string) => text,
    italic: (text: string) => text,
  };

  it("renderCall shows an 80-char task in full (above the old 60-char limit)", () => {
    const tool = captureTool();
    const task = "t".repeat(80);
    const out = tool.renderCall({ task }, markerTheme, {});
    assert.ok(rendered(out).includes(`<muted> \u2014 ${task}</muted>`), rendered(out));
    assert.ok(!rendered(out).includes("..."), rendered(out));
  });

  it("renderCall shows a 150-char objective in full when the width allows (no fixed 100-column cap)", () => {
    const tool = captureTool();
    const task = "t".repeat(150);
    const out = tool.renderCall({ task }, markerTheme, {});
    assert.ok(rendered(out).includes(`<muted> \u2014 ${task}</muted>`), rendered(out));
    assert.ok(!rendered(out).includes("\u2026"), rendered(out));
  });

  it("renderCall cuts the objective at the width with \u2026 inside the muted token", () => {
    const tool = captureTool();
    const task = "t".repeat(150);
    // "smart_dispatch ?/? — " is 21 columns, leaving 79 objective columns at width 100.
    const out = decodeStyles(rendered(tool.renderCall({ task }, sgrTheme, {}), 100));
    assert.ok(out.includes(`<muted> \u2014 ${"t".repeat(78)}\u2026</>`), out);
    assert.ok(!out.includes("t".repeat(79)), out);
    assert.ok(!out.includes("..."), out);
  });

  it("collapsed headline wraps at the width for 3 rows, the last cut with \u2026 inside the toolOutput token", () => {
    const tool = captureTool();
    const text = "b".repeat(300);
    const rows = decodeStyles(rendered(tool.renderResult(resultFor(baseDetails(sampleTranscript()), text), { expanded: false, isPartial: false }, sgrTheme, keyHintContext()), 100)).split("\n");
    // "  " indent plus 98-column bodies: two full rows, then 97 chars and the ellipsis.
    assert.equal(rows[1], `  <toolOutput>${"b".repeat(98)}</>`);
    assert.equal(rows[2], `  <toolOutput>${"b".repeat(98)}</>`);
    assert.equal(rows[3], `  <toolOutput>${"b".repeat(97)}\u2026</>`);
    assert.ok(!rows.join("\n").includes("..."), rows.join("\n"));
  });

  it("expanded call labels wrap under the label column for 3 rows, then a muted \u2026 +N chars row", () => {
    const tool = captureTool();
    const transcript = {
      v: 1,
      droppedEvents: 0,
      droppedBytes: 0,
      events: [
        { role: "user", text: "x".repeat(500), truncatedChars: 0, thinkingChars: 0, toolCalls: [] },
        { role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bash", argsPreview: JSON.stringify({ command: "y".repeat(300) }) }] },
        { role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "bash", isError: false, size: 2 },
      ],
    };
    const rows = rendered(tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, plainTheme, keyHintContext()), 60).split("\n");
    assert.equal(rows[3], `  brief: ${"x".repeat(41)}\u2026 (1 line)`);
    // 60 columns: 9-column prefix; the first row also holds the right-aligned meta ("2 B" plus a space).
    assert.equal(rows[4], `\u2713 bash   $ ${"y".repeat(45)} 2 B`);
    assert.equal(rows[5], `         ${"y".repeat(51)}`);
    assert.equal(rows[6], `         ${"y".repeat(51)}`);
    assert.equal(rows[7], `         \u2026 +${302 - 47 - 51 - 51} chars`);
    assert.ok(!rows.join("\n").includes("..."), rows.join("\n"));
  });

  it("compact current-step label truncates with \u2026 inside the toolOutput token, keeping the meta", () => {
    const tool = captureTool();
    const activity: any = {
      events: [{ role: "assistant", text: "working", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: JSON.stringify({ path: "a".repeat(500) }) }] }],
      totalEvents: 1,
      droppedEvents: 0,
      droppedBytes: 0,
      usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: 10 },
      elapsedMs: 42000,
      lastText: "running text",
    };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "compact", lines: 15 } };
    const out = rendered(tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 80);
    // 80 columns: 9-column prefix, " running" meta, so 62 label chars plus the ellipsis.
    assert.ok(out.split("\n").includes(`\u25b6 read   ${"a".repeat(62)}\u2026 running`), out);
    assert.ok(!out.includes("..."), out);
    const styled = decodeStyles(rendered(tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, sgrTheme, keyHintContext()), 80));
    assert.ok(styled.includes(`<warning>\u25b6</> <accent>read  </> <toolOutput>${"a".repeat(62)}\u2026</> <muted>running</>`), styled);
  });
});

describe("usage footer and formatTokens (no ctx token)", () => {
  it("completed head shows in/cr/cw/out formatted and no ctx token (12.3k/182k/3.2k/4.5k example)", () => {
    const tool = captureTool();
    const details: any = { ...baseDetails(sampleTranscript()), usage: { input: 12300, output: 4500, cacheRead: 182000, cacheWrite: 3200, cost: 0.1234, turns: 9, lastInput: 8100 } };
    const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("in 12.3k cr 182k cw 3.2k out 4.5k turns 9 $0.1234"), rendered(out));
    assert.ok(!rendered(out).includes(" ctx "), rendered(out));
  });

  it("completed head omits cr/cw when older details lack cacheRead/cacheWrite", () => {
    const tool = captureTool();
    const details: any = { ...baseDetails(sampleTranscript()), usage: { input: 10, output: 20, cost: 0.01, turns: 2 } };
    const out = rendered(tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext()));
    assert.ok(out.includes("in 10 out 20 turns 2 $0.0100"), out);
    assert.ok(!/\b(cr|cw) /.test(out) && !out.includes("?") && !out.includes("NaN"), out);
  });

  it("formatTokens thresholds via rendered footers: 999/1000/12345/1500000", () => {
    const tool = captureTool();
    const cases: [number, string][] = [[999, "999"], [1000, "1k"], [1200, "1.2k"], [10000, "10k"], [12345, "12.3k"], [999999, "1M"], [1500000, "1.5M"]];
    for (const [n, expected] of cases) {
      const details: any = { ...baseDetails(sampleTranscript()), usage: { input: n, output: n, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: n } };
      const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
      assert.ok(rendered(out).includes(`in ${expected} cr 0 cw 0 out ${expected}`), `${n}: ${rendered(out)}`);
      assert.ok(!rendered(out).includes(" ctx "), `${n}: ${rendered(out)}`);
    }
  });

  it("partial footer shows formatted in/out before the expand hint, with no ctx token", () => {
    const tool = captureTool();
    const events = manySafe();
    function manySafe() { return [{ role: "assistant", text: "step", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }]; }
    const activity: any = { events, totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 12300, output: 4500, cacheRead: 182000, cacheWrite: 3200, cost: 0.1234, turns: 9, lastInput: 8100 }, elapsedMs: 42000, lastText: "running text" };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "tail", lines: 15 } };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(rendered(out).includes("turn 9 \u00b7 in 12.3k cr 182k cw 3.2k out 4.5k \u00b7 $0.1234 \u00b7 42s"), rendered(out));
    assert.ok(rendered(out).includes("42s"), rendered(out));
    const last = rendered(out).split("\n").pop() ?? "";
    assert.ok(!last.includes(" ctx "), last);
    assert.ok(last.indexOf("in 12.3k") < last.indexOf("to expand"), last);
  });

  it("missing or NaN lastInput still renders without any ctx token (completed and partial)", () => {
    const tool = captureTool();
    for (const usage of [
      { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2 },
      { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2, lastInput: Number.NaN },
    ]) {
      const details: any = { ...baseDetails(sampleTranscript()), usage };
      const out = tool.renderResult(resultFor(details), { expanded: false, isPartial: false }, freshTheme().theme, keyHintContext());
      assert.ok(rendered(out).includes("in 10 cr 0 cw 0 out 20 turns 2 $0.0100"), rendered(out));
      assert.ok(!rendered(out).includes(" ctx "), rendered(out));
      assert.ok(!rendered(out).includes("NaN") && !rendered(out).includes("undefined"), rendered(out));
    }
    const events = [{ role: "assistant", text: "step", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const activity: any = { events, totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01, turns: 2 }, elapsedMs: 42000, lastText: "running text" };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "tail", lines: 15 } };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, keyHintContext());
    assert.ok(!rendered(out).includes(" ctx "), rendered(out));
    assert.ok(rendered(out).includes("step"), rendered(out));
  });

  it("footer fits the width with a long hint and stats survive truncation", () => {
    const tool = captureTool();
    const events = [{ role: "assistant", text: "step", truncatedChars: 0, thinkingChars: 0, toolCalls: [] }];
    const activity: any = { events, totalEvents: 1, droppedEvents: 0, droppedBytes: 0, usage: { input: 12300, output: 4500, cacheRead: 0, cacheWrite: 0, cost: 0.1234, turns: 9, lastInput: 8100 }, elapsedMs: 42000, lastText: "running text" };
    const details: any = { model: "p/m", thinkingLevel: "high", isError: false, activity, progress: { mode: "tail", lines: 15 } };
    const longHint: any = { keyHint: (_k: string, description: string) => `[${"h".repeat(300)} ${description}]` };
    const out = tool.renderResult(resultFor(details, "running text"), { expanded: false, isPartial: true }, freshTheme().theme, longHint);
    const last = rendered(out, 160).split("\n").pop() ?? "";
    assert.ok(last.length <= 160, `footer ${last.length} cols: ${last}`);
    assert.ok(last.includes("in 12.3k"), last);
    assert.ok(!last.includes(" ctx "), last);
  });
});

describe("ANSI background survives truncation (no full SGR reset around ellipsis)", () => {
  it("expanded transcript with over-wide lines emits no \\x1b[0m and ellipsis is followed only by \\x1b[39m", () => {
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
        { role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "bash", argsPreview: JSON.stringify({ command: "y".repeat(500) }) }] },
        { role: "toolResult", text: "z".repeat(500), truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "bash", isError: true, size: 500 },
      ],
    };
    const out = rendered(tool.renderResult(resultFor(baseDetails(transcript)), { expanded: true, isPartial: false }, ansiTheme, keyHintContext()), 160);
    // Host Box bg must survive: truncateToWidth's \x1b[0m around "…" would kill it from the ellipsis onward.
    assert.ok(!out.includes("\x1b[0m"), JSON.stringify(out));
    assert.ok(out.includes("x".repeat(141) + "\u2026 (1 line)\x1b[39m"), JSON.stringify(out));
    assert.ok(out.includes("z".repeat(149) + "\u2026\x1b[39m"), JSON.stringify(out));
    assert.ok(!out.includes("\u2026\x1b[0m"), JSON.stringify(out));
  });
});

describe("collapsed done view (outcome-first)", () => {
  const plainTheme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
  const markerTheme: any = { fg: (s: string, t: string) => `<${s}>${t}</${s}>`, bold: (t: string) => t, italic: (t: string) => t };
  const tool = captureTool();
  const hintContext = (toolCallId?: string): any => ({ keyHint: (_k: string, description: string) => `[${description}]`, toolCallId });
  const rowsFor = (details: unknown, text: string, context: any = hintContext(), width?: number) =>
    rendered(tool.renderResult(resultFor(details, text), { expanded: false, isPartial: false }, plainTheme, context), width).split("\n");
  const card = [
    "**STATUS:** DONE \u2014 Rewrote the parser",
    "**Found:** trailing commas dropped",
    "**Changed:** src/parser.ts",
    "**Verified:** npm test 42/42",
    "**Risk:** none known",
    "**Next:** wire the CLI",
  ].join("\n");

  it("card result: STATUS headline, Changed/Risk/Next with an 8-column label, more count, digest, hint (8 rows)", () => {
    const rows = rowsFor({ ...baseDetails(sampleTranscript()), toolCallCount: 1 }, card);
    assert.equal(rows.length, 8, rows.join("\n"));
    assert.ok(rows[0].endsWith("\u00b7 1 tool call"), rows[0]);
    assert.equal(rows[1], "  STATUS DONE \u2014 Rewrote the parser");
    assert.equal(rows[2], "  Changed src/parser.ts");
    assert.equal(rows[3], "  Risk    none known");
    assert.equal(rows[4], "  Next    wire the CLI");
    assert.equal(rows[5], "  \u2026 2 more lines");
    assert.equal(rows[6], "  read\u00d71");
    assert.equal(rows[7], "[to expand]");
  });

  it("prose result: headline, up to two more lines, then the … N more lines marker", () => {
    const rows = rowsFor(baseDetails(undefined), "Found it\nSecond\nThird\nFourth\nFifth");
    assert.deepEqual(rows.slice(1), ["  Found it", "  Second", "  Third", "  \u2026 2 more lines", "[to expand]"]);
  });

  it("failure: ✗ failed, child error headline, errorMessage and last stderr line; card text is not its status", () => {
    const details = { ...baseDetails(sampleTranscript()), isError: true, errorMessage: "model refused the request", stderr: "warn one\nError: boom happened\n", toolCallCount: 2 };
    const text = "child error (exit 1)\n\nmodel refused the request\n\nError: boom happened\n\n**STATUS:** DONE\n**Changed:** src/x.ts";
    const rows = rowsFor(details, text);
    assert.ok(rows[0].startsWith("\u2717 failed"), rows[0]);
    assert.equal(rows[1], "  child error (exit 1)");
    assert.equal(rows[2], "  model refused the request");
    assert.equal(rows[3], "  stderr: Error: boom happened");
    assert.ok(!rows.some((r: string) => r.includes("STATUS") || r.includes("Changed")), rows.join("\n"));
  });

  it("partial transcript: (+N not retained) and no touched files; a complete transcript lists them", () => {
    const events = [
      { role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "edit", argsPreview: '{"path":"a.ts"}' }, { name: "read", argsPreview: '{"path":"b.ts"}' }] },
      { role: "toolResult", text: "ok", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "edit", isError: false, size: 2 },
    ];
    const partial = rowsFor({ ...baseDetails({ v: 1, droppedEvents: 3, droppedBytes: 0, events }), toolCallCount: 5 }, "done")[2];
    assert.equal(partial, "  edit\u00d71 read\u00d71 (+3 not retained)");
    const complete = rowsFor({ ...baseDetails({ v: 1, droppedEvents: 0, droppedBytes: 0, events }), toolCallCount: 2 }, "done")[2];
    assert.equal(complete, "  edit\u00d71 read\u00d71 \u00b7 touched: a.ts");
    const bytesOnly = rowsFor({ ...baseDetails({ v: 1, droppedEvents: 0, droppedBytes: 10, events }), toolCallCount: 2 }, "done")[2];
    assert.equal(bytesOnly, "  edit\u00d71 read\u00d71 \u00b7 touched: a.ts", "cut bytes alone keep the touched list");
  });

  it("warnings: incomplete (with its reason) uses the warning token; truncation alone stays muted", () => {
    const details = { ...baseDetails(sampleTranscript()), incomplete: true, notes: ["INCOMPLETE: worker's last turn ended with stopReason \"toolUse\""], truncatedBytes: 42, droppedLines: 2 };
    const out = rendered(tool.renderResult(resultFor(details, "final answer"), { expanded: false, isPartial: false }, markerTheme, keyHintContext()));
    assert.ok(out.includes(`<warning>  \u26a0 incomplete \u2014 worker's last turn ended with stopReason "toolUse" \u00b7 \u26a0 output truncated (42 bytes omitted) \u00b7 \u26a0 2 output line(s) dropped</warning>`), out);
    const truncatedOnly = rendered(tool.renderResult(resultFor({ ...baseDetails(sampleTranscript()), truncatedBytes: 42 }, "final answer"), { expanded: false, isPartial: false }, markerTheme, keyHintContext()));
    assert.ok(truncatedOnly.includes("<muted>  \u26a0 output truncated (42 bytes omitted)</muted>"), truncatedOnly);
    assert.ok(!truncatedOnly.includes("<warning>"), truncatedOnly);
  });

  it("height: at most 8 rows with every optional row present, the /dispatches suffix kept last", () => {
    const job = getJobRegistry().start({ toolCallId: "tc-height", action: "review", difficulty: "hard", task: "t", cwd: "/" });
    const worst = `${card}\n**Decision:** keep the fallback\n**Not done:** the docs`;
    const details = { ...baseDetails({ ...sampleTranscript(), droppedEvents: 2 }), toolCallCount: 9, incomplete: true, notes: ["INCOMPLETE: cut"], truncatedBytes: 5, droppedLines: 1 };
    const rows = rowsFor(details, worst, hintContext("tc-height"));
    assert.ok(rows.length <= 8, rows.join("\n"));
    assert.equal(rows.at(-1), `[to expand] \u00b7 /dispatches ${job.id} for the full log`);
    const failing = rowsFor({ ...details, isError: true, errorMessage: "boom", stderr: "last" }, worst, hintContext("tc-height"));
    assert.ok(failing.length <= 8, failing.join("\n"));
  });

  it("old persisted details (no toolCallCount, transcript or notes) render header, headline and hint", () => {
    const rows = rowsFor({ action: "find", difficulty: "easy", model: "p/m", isError: false, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, lastInput: 1 } }, "Found it in src/x.ts");
    assert.deepEqual(rows.slice(1), ["  Found it in src/x.ts", "[to expand]"]);
    assert.ok(!rows[0].includes("tool calls"), rows[0]);
  });

  it("malformed details never throw and still show the headline", () => {
    const variants: any[] = [
      { isError: false, toolCallCount: "x", transcript: { v: 1, events: [{ role: 5 }], droppedEvents: 0, droppedBytes: 0 }, notes: "nope", truncatedBytes: "many", droppedLines: Number.NaN, incomplete: "yes" },
      { isError: true, errorMessage: 42, stderr: { lines: [] }, transcript: null, toolCallCount: -1 },
      { isError: false, transcript: { events: null, droppedEvents: "1" } },
      { isError: false, usage: null, model: 7 },
    ];
    for (const details of variants) {
      const rows = rowsFor(details, "text here");
      assert.ok(rows.some((r: string) => r.includes("text here")), `${JSON.stringify(details)}\n${rows.join("\n")}`);
    }
  });

  it("child text is sanitized: no raw ESC, CR or C1 control characters in the rows", () => {
    const text = "\x1b[31m**STATUS:**\x1b[0m DONE \u2014 ok\r\n**Changed:** \x1b]0;t\x07src/a.ts\x9b";
    const out = rendered(tool.renderResult(resultFor({ ...baseDetails(undefined), isError: false }, text), { expanded: false, isPartial: false }, plainTheme, keyHintContext()));
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(out), JSON.stringify(out));
    assert.ok(out.includes("  STATUS DONE \u2014 ok"), out);
    assert.ok(out.includes("  Changed src/a.ts"), out);
    const failing = rendered(tool.renderResult(resultFor({ ...baseDetails(undefined), isError: true, errorMessage: "bad\x1b[2J", stderr: "e\x1b[1mline\r\n" }, "bad"), { expanded: false, isPartial: false }, plainTheme, keyHintContext()));
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(failing), JSON.stringify(failing));
    assert.ok(failing.includes("  stderr: eline"), failing);
  });

  it("the header glyph follows process success, never the child's STATUS", () => {
    const blocked = rowsFor(baseDetails(undefined), "**STATUS:** BLOCKED\n**Next:** ask a human")[0];
    assert.ok(blocked.startsWith("\u2713 ok"), blocked);
    const failed = rowsFor({ ...baseDetails(undefined), isError: true }, "child error (exit 1)\n\n**STATUS:** DONE\n**Next:** ship")[0];
    assert.ok(failed.startsWith("\u2717 failed"), failed);
  });

  it("every collapsed row fits the render width", () => {
    const long = "x".repeat(400);
    for (const w of [40, 160]) {
      const rows = rowsFor({ ...baseDetails(sampleTranscript()), toolCallCount: 3, incomplete: true, notes: [`INCOMPLETE: ${long}`], stderr: long }, `**STATUS:** ${long}\n**Changed:** ${long}\n**Next:** ${long}`, hintContext(), w);
      for (const r of rows) assert.ok([...r].length <= w, `${w}: ${[...r].length}: ${r.slice(0, 40)}`);
    }
  });

  it("the headline is not cut at 160 columns: a 200-char headline is whole at width 300", () => {
    const headline = `Found ${"z".repeat(194)}`;
    const rows = rowsFor(baseDetails(undefined), headline, hintContext(), 300);
    assert.equal(rows[1], `  ${headline}`);
  });

  it("the headline wraps under the STATUS prefix; extra headline rows yield to detail rows under the 8-row cap", () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const prose = rowsFor(baseDetails(undefined), `**STATUS:** DONE ${words}\n**Changed:** a.ts`, hintContext(), 60);
    assert.ok(prose[1].startsWith("  STATUS DONE word0"), prose[1]);
    assert.ok(prose[2].startsWith("         word"), prose[2]);
    assert.ok(prose[3].startsWith("         word") && prose[3].endsWith("\u2026"), prose[3]);
    assert.equal(prose[4], "  Changed a.ts");
    const job = getJobRegistry().start({ toolCallId: "tc-wrap", action: "review", difficulty: "hard", task: "t", cwd: "/" });
    const full = rowsFor({ ...baseDetails(sampleTranscript()), toolCallCount: 1 }, card.replace("Rewrote the parser", words), hintContext("tc-wrap"), 60);
    assert.equal(full.length, 8, full.join("\n"));
    assert.ok(full[1].startsWith("  STATUS DONE") && full[1].endsWith("\u2026"), full[1]);
    assert.equal(full[2], "  Changed src/parser.ts");
    assert.equal(full.at(-1), `[to expand] \u00b7 /dispatches ${job.id} for the full log`);
  });

  it("a narrow header drops usage, then the model, then the tool-call count, never status or action/difficulty", () => {
    const details = { ...baseDetails(sampleTranscript()), toolCallCount: 3 };
    const head = (w: number) => rowsFor(details, "done", hintContext(), w)[0];
    assert.equal(head(200), "\u2713 ok smart_dispatch review/hard p/m high in 10 cr 0 cw 0 out 20 turns 2 $0.0100 \u00b7 3 tool calls");
    assert.equal(head(60), "\u2713 ok smart_dispatch review/hard p/m high \u00b7 3 tool calls");
    assert.equal(head(50), "\u2713 ok smart_dispatch review/hard \u00b7 3 tool calls");
    assert.equal(head(45), "\u2713 ok smart_dispatch review/hard");
    assert.equal(head(20), "\u2713 ok smart_dispatch\u2026");
  });

  it("truncated collapsed rows keep the host background: no \\x1b[0m with an SGR-emitting theme", () => {
    const ansiTheme: any = { fg: (_s: string, t: string) => `\x1b[38;5;240m${t}\x1b[39m`, bold: (t: string) => t, italic: (t: string) => t };
    const long = "y".repeat(400);
    const out = rendered(tool.renderResult(resultFor({ ...baseDetails(sampleTranscript()), toolCallCount: 2, incomplete: true, notes: [`INCOMPLETE: ${long}`] }, `**STATUS:** ${long}\n**Changed:** ${long}`), { expanded: false, isPartial: false }, ansiTheme, hintContext()), 160);
    assert.ok(!out.includes("\x1b[0m"), JSON.stringify(out));
    assert.ok(out.includes("\u2026\x1b[39m"), JSON.stringify(out));
  });

  it("the /dispatches suffix appears only when a job exists for the tool call", () => {
    const withoutJob = rowsFor(baseDetails(undefined), "done", hintContext("tc-none"));
    assert.equal(withoutJob.at(-1), "[to expand]");
    const job = getJobRegistry().start({ toolCallId: "tc-link", action: "find", difficulty: "easy", task: "t", cwd: "/" });
    assert.equal(rowsFor(baseDetails(undefined), "done", hintContext("tc-link")).at(-1), `[to expand] \u00b7 /dispatches ${job.id} for the full log`);
    assert.equal(rowsFor(baseDetails(undefined), "done", { toolCallId: "tc-link" }).at(-1), `/dispatches ${job.id} for the full log`);
  });
});

describe("renderCall: objective, routed target and expanded brief", () => {
  const plainTheme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
  const markerTheme: any = { fg: (s: string, t: string) => `<${s}>${t}</${s}>`, bold: (t: string) => t, italic: (t: string) => t };
  const tool = captureTool();
  const args = { task: "unrelated objective", action: "find", difficulty: "easy" };

  it("works with an undefined or empty context", () => {
    assert.equal(rendered(tool.renderCall({ task: "t", action: "find", difficulty: "easy" }, plainTheme, undefined)), "smart_dispatch find/easy \u2014 t");
    assert.equal(rendered(tool.renderCall({ task: "t", action: "find", difficulty: "easy" }, plainTheme, {})), "smart_dispatch find/easy \u2014 t");
  });

  it("the objective is the task without a leading OBJECTIVE:, first non-empty line", () => {
    assert.equal(rendered(tool.renderCall({ task: "OBJECTIVE: Fix the parser\nmore detail", action: "find", difficulty: "easy" }, plainTheme, {})), "smart_dispatch find/easy \u2014 Fix the parser");
  });

  it("the routed target comes from the registry job for the tool call and is omitted when unknown", () => {
    getJobRegistry().start({ toolCallId: "tc-target", action: "find", difficulty: "easy", model: "p/route", thinking: "low", task: "other task", cwd: "/" });
    getJobRegistry().start({ toolCallId: "tc-pi", action: "find", difficulty: "easy", task: "other task", cwd: "/" });
    assert.equal(rendered(tool.renderCall(args, plainTheme, { toolCallId: "tc-target" })), "smart_dispatch find/easy \u00b7 p/route low \u2014 unrelated objective");
    assert.equal(rendered(tool.renderCall(args, plainTheme, { toolCallId: "tc-pi" })), "smart_dispatch find/easy \u00b7 pi default \u2014 unrelated objective");
    assert.equal(rendered(tool.renderCall(args, plainTheme, { toolCallId: "tc-unknown" })), "smart_dispatch find/easy \u2014 unrelated objective");
  });

  it("expanded: the full brief sits under the call line with a muted gutter, sanitized", () => {
    const rows = rendered(tool.renderCall({ task: "line one\n\x1b[31mline two\x1b[0m", action: "find", difficulty: "easy" }, markerTheme, { expanded: true })).split("\n");
    assert.equal(rows.length, 3, rows.join("\n"));
    assert.equal(rows[1], "<muted>\u2502 </muted><text>line one</text>");
    assert.equal(rows[2], "<muted>\u2502 </muted><text>line two</text>");
    assert.ok(!rows.join("\n").includes("\x1b[31m"), rows.join("\n"));
  });

  it("expanded: brief capped at 25 rows, then a muted … N more lines (size) marker", () => {
    const task = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    const rows = rendered(tool.renderCall({ task, action: "find", difficulty: "easy" }, plainTheme, { expanded: true })).split("\n");
    assert.equal(rows.length, 1 + 25 + 1, rows.join("\n"));
    assert.equal(rows[25], "\u2502 line 24");
    assert.equal(rows.at(-1), "\u2502 \u2026 5 more lines (39 B)");
  });

  it("not expanded: call line only", () => {
    const rows = rendered(tool.renderCall({ task: "a\nb\nc", action: "find", difficulty: "easy" }, plainTheme, { expanded: false })).split("\n");
    assert.equal(rows.length, 1);
  });

  it("a narrow call line cuts the objective, then drops it, then cuts the routed target", () => {
    getJobRegistry().start({ toolCallId: "tc-narrow", action: "find", difficulty: "easy", model: "p/route", thinking: "low", task: "other task", cwd: "/" });
    const line = (w: number) => rendered(tool.renderCall({ task: "a fairly long objective line", action: "find", difficulty: "easy" }, plainTheme, { toolCallId: "tc-narrow" }), w);
    assert.equal(line(80), "smart_dispatch find/easy \u00b7 p/route low \u2014 a fairly long objective line");
    assert.equal(line(55), "smart_dispatch find/easy \u00b7 p/route low \u2014 a fairly long\u2026");
    assert.equal(line(45), "smart_dispatch find/easy \u00b7 p/route low");
    assert.equal(line(33), "smart_dispatch find/easy \u00b7 p/rou\u2026");
    assert.equal(line(26), "smart_dispatch find/easy");
  });

  it("malformed args still render a call line at any width", () => {
    for (const args of [undefined, null, { task: 42, action: {}, difficulty: [] }]) {
      assert.equal(rendered(tool.renderCall(args, plainTheme, undefined), 40), "smart_dispatch ?/?");
    }
  });

  it("expanded: each brief line is cut (not wrapped) to the width", () => {
    const rows = rendered(tool.renderCall({ task: `short\n${"w".repeat(100)}`, action: "find", difficulty: "easy" }, plainTheme, { expanded: true }), 40).split("\n");
    assert.equal(rows.length, 3, rows.join("\n"));
    assert.equal(rows[2], `\u2502 ${"w".repeat(37)}\u2026`);
  });
});

describe("pi-tui Text stub", () => {
  it("render(width) splits on newlines", async () => {
    const { Text } = await import("@earendil-works/pi-tui");
    assert.deepEqual(new Text("a\nb", 0, 0).render(80), ["a", "b"]);
  });

  it("render(width) hard-wraps long lines", async () => {
    const { Text } = await import("@earendil-works/pi-tui");
    assert.equal(new Text("0123456789", 0, 0).render(4).length, 3);
  });
});

const { visibleWidth } = await import("@earendil-works/pi-tui");
const { Rows } = await import("../src/rows.ts");

describe("width-aware step views", () => {
  const plainTheme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
  const tool = captureTool();
  const usage = { input: 12300, output: 4500, cacheRead: 0, cacheWrite: 0, cost: 0.1234, turns: 9, lastInput: 8100 };
  const ev = (role: string, text: string, extra: any = {}) => ({ role, text, truncatedChars: 0, thinkingChars: 0, toolCalls: [], ...extra });
  const call = (name: string, args: unknown) => ({ name, argsPreview: JSON.stringify(args) });
  function fixture(): any[] {
    const events: any[] = [ev("user", "OBJECTIVE: stress the layout\nline two")];
    events.push(ev("assistant", "Looking around first. ".repeat(20), { thinkingChars: 50, toolCalls: [call("bash", { command: `npm test -- --grep "${"very long pattern ".repeat(20)}" 2>&1 | tail -80` })] }));
    events.push(ev("toolResult", "Error: 3 failed\n" + "detail ".repeat(100), { toolName: "bash", isError: true, size: 9000 }));
    events.push(ev("assistant", "", { toolCalls: [call("bash", { command: "for f in a b c; do\n  echo $f\ndone" }), call("read", { path: `/src/${"p".repeat(300)}.ts` })] }));
    events.push(ev("toolResult", "a", { toolName: "bash", isError: false, size: 6 }));
    events.push(ev("toolResult", "x", { toolName: "read", isError: false, size: 12000 }));
    events.push(ev("assistant", "日本語のナレーション 🚀🚀🚀 ".repeat(10), { toolCalls: [call("write", { path: `/notes/${"日本語ファイル名🚀".repeat(10)}.md` })] }));
    events.push(ev("toolResult", "ok", { toolName: "write", isError: false, size: 3 }));
    for (let i = 0; i < 30; i++) {
      events.push(ev("assistant", "", { toolCalls: [call("grep", { pattern: `needle-${i}`, path: "src" })] }));
      events.push(ev("toolResult", `${i} matches`, { toolName: "grep", isError: i % 7 === 0, size: 100 * i }));
    }
    events.push(ev("assistant", "", { toolCalls: [call("bash", { command: "sleep 100" })] }));
    return events;
  }
  /** The same fixture with per-event `at` (up to ~1 h, wide duration metas) and call/result ids. */
  function timedFixture(): any[] {
    let n = 0;
    const ids: string[] = [];
    const withId = (c: any) => {
      const id = `call_${n++}`;
      ids.push(id);
      return { ...c, id };
    };
    return fixture().map((e, i) => {
      const at = i * 120_000 + (i % 3) * 7;
      if (e.role === "assistant") return { ...e, at, toolCalls: e.toolCalls.map(withId) };
      if (e.role === "toolResult") return { ...e, at, toolCallId: ids.shift() };
      return { ...e, at };
    });
  }
  const activity = (events: any[], extra: any = {}) => ({ events, totalEvents: events.length, droppedEvents: 0, droppedBytes: 0, usage, elapsedMs: 65000, lastText: "", ...extra });
  const partial = (events: any[], progress: any, expanded: boolean) =>
    tool.renderResult(resultFor({ action: "implement", difficulty: "medium", model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high", isError: false, usage, activity: activity(events), progress }, ""), { expanded, isPartial: true }, sgrTheme, keyHintContext());
  const done = (events: any[]) =>
    tool.renderResult(resultFor({ ...baseDetails({ v: 1, droppedEvents: 4, droppedBytes: 99, events }), usage }, "done"), { expanded: true, isPartial: false }, sgrTheme, keyHintContext());

  for (const [kind, build] of [["old-shape", fixture], ["timed", timedFixture]] as const)
  for (const w of [40, 60, 80, 100, 160, 220]) {
    it(`${kind}: every view fits ${w} columns, the tail stays within progress.lines, no \\x1b[0m`, () => {
      const events = build();
      const views: [string, any][] = [
        ["tail", partial(events, { mode: "tail", lines: 12 }, false)],
        ["compact", partial(events, { mode: "compact", lines: 15 }, false)],
        ["live-expanded", partial(events, { mode: "tail", lines: 12 }, true)],
        ["done-expanded", done(events)],
      ];
      for (const [name, component] of views) {
        const lines: string[] = component.render(w);
        for (const line of lines) assert.ok(visibleWidth(line) <= w, `${name} @${w}: ${visibleWidth(line)} cols: ${JSON.stringify(line)}`);
        assert.ok(!lines.join("\n").includes("\x1b[0m"), `${name} @${w}`);
      }
      assert.ok(views[0][1].render(w).length <= 12, views[0][1].render(w).join("\n"));
      assert.ok(views[1][1].render(w).length <= 5, views[1][1].render(w).join("\n"));
      assert.ok(views[2][1].render(w).length > 30, "live expanded is uncapped");
    });
  }

  it("tail: newest steps at the bottom, a failed call adds its ↳ result row inside the budget", () => {
    const events = [
      ev("assistant", "", { toolCalls: [call("read", { path: "a.ts" })] }),
      ev("toolResult", "x", { toolName: "read", size: 10 }),
      ev("assistant", "", { toolCalls: [call("bash", { command: "npm test" })] }),
      ev("toolResult", "Error: boom\nmore", { toolName: "bash", isError: true, size: 20 }),
    ];
    const rows = rendered(tool.renderResult(resultFor({ isError: false, activity: activity(events), progress: { mode: "tail", lines: 5 } }, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 60).split("\n");
    assert.equal(rows.length, 5, rows.join("\n"));
    assert.equal(rows[2], "\u2191 1 earlier step");
    assert.match(rows[3], /^\u2717 bash   \$ npm test +error$/);
    assert.equal(rows.at(-1)?.startsWith("turn 9"), true, rows.join("\n"));
    const wide = rendered(tool.renderResult(resultFor({ isError: false, activity: activity(events), progress: { mode: "tail", lines: 15 } }, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 60).split("\n");
    assert.match(wide[2], /^\u2713 read   a\.ts +10 B$/);
    assert.equal(wide[4], "        \u21b3 Error: boom");
  });

  it("tail: a bounded snapshot adds the events before the live window to the marker", () => {
    const events = [ev("assistant", "only step")];
    const out = rendered(tool.renderResult(resultFor({ isError: false, activity: activity(events, { totalEvents: 40 }), progress: { mode: "tail", lines: 15 } }, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 80);
    assert.ok(out.includes("\u2191 39 earlier events before the live window"), out);
  });

  it("tail and compact show a waiting row before the first step, never the brief", () => {
    for (const mode of ["tail", "compact"]) {
      const out = rendered(tool.renderResult(resultFor({ isError: false, activity: activity([ev("user", "secret brief")]), progress: { mode, lines: 15 } }, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 80);
      assert.ok(out.includes("\u2026 starting \u00b7 waiting for first response"), out);
      assert.ok(!out.includes("secret brief"), out);
    }
  });

  it("compact shows the newest pending call, else the last step", () => {
    const pending = [ev("assistant", "", { toolCalls: [call("read", { path: "a.ts" }), call("bash", { command: "ls" })] }), ev("toolResult", "x", { size: 1 }), ev("assistant", "later narration")];
    const out = rendered(tool.renderResult(resultFor({ isError: false, activity: activity(pending), progress: { mode: "compact", lines: 15 } }, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 80).split("\n");
    assert.match(out[2], /^\u25b6 bash   \$ ls +running$/);
    const settled = rendered(tool.renderResult(resultFor({ isError: false, activity: activity(pending.slice(0, 1).concat(ev("toolResult", "x", { size: 1 }), ev("toolResult", "y", { size: 2 }), ev("assistant", "wrapping up"))), progress: { mode: "compact", lines: 15 } }, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), 80).split("\n");
    assert.equal(settled[2], "  \u201cwrapping up\u201d");
  });

  it("header drops usage first, then the model, and always keeps status and elapsed", () => {
    const details = { action: "implement", difficulty: "medium", model: "anthropic/claude-sonnet-4-5", thinkingLevel: "high", isError: false, usage, activity: activity([ev("assistant", "x")]), progress: { mode: "tail", lines: 15 } };
    const head = (w: number) => rendered(tool.renderResult(resultFor(details, ""), { expanded: false, isPartial: true }, plainTheme, keyHintContext()), w).split("\n")[0];
    assert.equal(head(200), "\u2026 running smart_dispatch implement/medium anthropic/claude-sonnet-4-5 high in 12.3k cr 0 cw 0 out 4.5k turns 9 $0.1234 1m05s");
    assert.equal(head(90), "\u2026 running smart_dispatch implement/medium anthropic/claude-sonnet-4-5 high 1m05s");
    assert.equal(head(60), "\u2026 running smart_dispatch implement/medium 1m05s");
    assert.equal(head(30), "\u2026 running smart_dispatc\u2026 1m05s");
  });

  it("Rows caches per width, invalidate() clears, and a throwing builder renders (render error)", () => {
    let calls = 0;
    const rows = new Rows((w: number) => {
      calls++;
      return ["x".repeat(w + 5), "short"];
    });
    assert.deepEqual(rows.render(10), [`${"x".repeat(9)}\u2026`, "short"]);
    rows.render(10);
    assert.equal(calls, 1);
    rows.render(20.7);
    assert.equal(calls, 2);
    rows.invalidate();
    rows.render(20);
    assert.equal(calls, 3);
    const broken = new Rows(() => {
      throw new Error("boom");
    });
    assert.deepEqual(broken.render(80), ["(render error)"]);
    assert.deepEqual(broken.render(5), ["(ren\u2026"]);
    assert.deepEqual(new Rows(() => ["a"]).render(0), ["a"]);
  });
});

describe("step durations, running time and id pairing", () => {
  const plainTheme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
  const tool = captureTool();
  const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1, lastInput: 1 };
  const ev = (role: string, text: string, extra: any = {}) => ({ role, text, truncatedChars: 0, thinkingChars: 0, toolCalls: [], ...extra });
  const call = (name: string, args: unknown, id?: string) => ({ name, argsPreview: JSON.stringify(args), ...(id ? { id } : {}) });
  const tail = (events: any[], elapsedMs: number, w = 80, mode = "tail") =>
    rendered(
      tool.renderResult(
        resultFor({ isError: false, activity: { events, totalEvents: events.length, droppedEvents: 0, droppedBytes: 0, usage, elapsedMs, lastText: "" }, progress: { mode, lines: 15 } }, ""),
        { expanded: false, isPartial: true },
        plainTheme,
        keyHintContext(),
      ),
      w,
    ).split("\n");
  const doneExpanded = (events: any[], extra: any = {}, context: any = keyHintContext(), w = 80) =>
    rendered(tool.renderResult(resultFor({ ...baseDetails({ v: 1, droppedEvents: 0, droppedBytes: 0, events, ...extra }), usage }, "done"), { expanded: true, isPartial: false }, plainTheme, context), w).split("\n");
  const timed = () => [
    ev("assistant", "", { at: 1000, toolCalls: [call("read", { path: "a.ts" }, "t1"), call("bash", { command: "npm test" }, "t2")] }),
    ev("toolResult", "x", { at: 1100, toolCallId: "t1", size: 4915 }),
    ev("toolResult", "Error: boom", { at: 10_300, toolCallId: "t2", isError: true, size: 20 }),
    ev("assistant", "", { at: 12_000, toolCalls: [call("bash", { command: "sleep 9" }, "t3")] }),
  ];

  it("live tail: <size>  <duration> for ok, error  <duration> for failed, running Ns from the live elapsed", () => {
    const rows = tail(timed(), 16_400);
    assert.match(rows[2], /^\u2713 read   a\.ts +4\.8 KB  0\.1s$/);
    assert.equal(rows[2].length, 80, rows[2]);
    assert.match(rows[3], /^\u2717 bash   \$ npm test +error  9\.2s$/);
    assert.equal(rows[4], "        \u21b3 Error: boom");
    assert.match(rows[5], /^\u25b6 bash   \$ sleep 9 +running 4s$/);
    assert.equal(rows[5].length, 80, rows[5]);
  });

  it("running time: clamped at 0, minutes past a minute; plain `running` without startedAt", () => {
    assert.match(tail(timed(), 500).at(-2)!, / running 0s$/);
    assert.match(tail(timed(), 12_000 + 65_000).at(-2)!, / running 1m05s$/);
    const old = tail([ev("assistant", "", { toolCalls: [call("bash", { command: "ls" })] })], 16_400);
    assert.match(old[2], /^\u25b6 bash   \$ ls +running$/);
  });

  it("callRows without nowMs shows plain running; the done view never shows a duration for an unanswered call", async () => {
    const { callRows } = await import("../src/rows.ts");
    const step = { kind: "call", name: "bash", label: "$ ls", state: "pending", thinkingChars: 0, startedAt: 1000 } as const;
    assert.match(callRows(step, 40, plainTheme, { live: true, wrap: false })[0], / running$/);
    assert.match(callRows(step, 40, plainTheme, { live: true, wrap: false, nowMs: 3500 })[0], / running 2s$/);
    assert.match(callRows(step, 40, plainTheme, { live: false, wrap: true, nowMs: 3500 })[0], / no result retained$/);
  });

  it("compact shows the running time of the current call", () => {
    const rows = tail(timed(), 16_400, 80, "compact");
    assert.match(rows[2], /^\u25b6 bash   \$ sleep 9 +running 4s$/);
  });

  it("a narrow row drops the duration meta before cutting the label below 12 columns", () => {
    const rows = tail(timed(), 16_400, 30);
    for (const r of rows) assert.ok(visibleWidth(r) <= 30, r);
    assert.ok(rows.some((r) => r.startsWith("\u2713 read   a.ts")), rows.join("\n"));
  });

  it("results pair with their call by id even out of order", () => {
    const events = [
      ev("assistant", "", { at: 0, toolCalls: [call("read", { path: "a.ts" }, "t1"), call("read", { path: "b.ts" }, "t2")] }),
      ev("toolResult", "b", { at: 2000, toolCallId: "t2", size: 2 }),
    ];
    const rows = tail(events, 3000);
    assert.match(rows[2], /^\u25b6 read   a\.ts +running 3s$/);
    assert.match(rows[3], /^\u2713 read   b\.ts +2 B  2\.0s$/);
  });

  it("old-shape events render exactly as before (no durations, FIFO)", () => {
    const events = [
      ev("assistant", "", { toolCalls: [call("read", { path: "a.ts" }), call("bash", { command: "npm test" })] }),
      ev("toolResult", "x", { size: 4915 }),
      ev("toolResult", "Error: boom", { isError: true, size: 20 }),
      ev("assistant", "", { toolCalls: [call("bash", { command: "sleep 9" })] }),
    ];
    assert.deepEqual(tail(events, 16_400, 60), [
      "\u2026 running smart_dispatch 16s",
      "\u2500".repeat(60),
      "\u2713 read   a.ts                                         4.8 KB",
      "\u2717 bash   $ npm test                                    error",
      "        \u21b3 Error: boom",
      "\u25b6 bash   $ sleep 9                                   running",
      "turn 1 \u00b7 in 1 cr 0 cw 0 out 2 \u00b7 $0.0000 \u00b7 16s \u00b7 [app.tools.\u2026",
    ]);
    const done = doneExpanded(events);
    assert.equal(done[2], "\u2500".repeat(80));
    assert.match(done[3], /^\u2713 read   a\.ts +4\.8 KB$/);
    assert.ok(!done.some((r) => r.includes("in tools")), done.join("\n"));
  });

  it("malformed at / id values are ignored instead of rejecting the transcript", () => {
    const events = [
      ev("assistant", "", { at: "soon", toolCalls: [{ ...call("read", { path: "a.ts" }), id: 7 }] }),
      ev("toolResult", "x", { at: Number.NaN, toolCallId: { bad: true }, size: 3 }),
    ];
    const done = doneExpanded(events);
    assert.match(done[3], /^\u2713 read   a\.ts +3 B$/);
    assert.match(tail(events, 5000)[2], /^\u2713 read   a\.ts +3 B$/);
  });

  it("done-expanded: tools-time line after the divider, (partial) when events were dropped", () => {
    const events = timed().concat(ev("toolResult", "slept", { at: 21_000, toolCallId: "t3", size: 0 }));
    const rows = doneExpanded(events);
    assert.equal(rows[2], "\u2500".repeat(80));
    assert.equal(rows[3], "3 calls \u00b7 18s in tools");
    assert.match(rows[4], /^\u2713 read   a\.ts +4\.8 KB  0\.1s$/);
    assert.match(rows[7], /^\u2713 bash   \$ sleep 9 +0 B  9\.0s$/);
    const partial = doneExpanded(events, { droppedEvents: 2, droppedBytes: 10 });
    assert.equal(partial[3], "3 calls \u00b7 18s in tools (partial)");
    assert.equal(partial[4], "\u2026 2 events not retained (transcript cap)");
  });

  it("done-expanded header shows the total time from context.durationMs when it is a finite number", () => {
    const events = timed();
    assert.ok(doneExpanded(events, {}, { ...keyHintContext(), durationMs: 65_000 }, 200)[0].endsWith(" \u00b7 1m05s"));
    for (const durationMs of [undefined, Number.NaN, "65000", -1]) {
      const head = doneExpanded(events, {}, { ...keyHintContext(), durationMs }, 200)[0];
      assert.ok(!head.includes("\u00b7"), head);
    }
    assert.ok(!doneExpanded(events, {}, undefined, 200)[0].includes("\u00b7"));
  });

  it("duration metas use the muted token and no dim", () => {
    const { theme: t, tokens } = freshTheme();
    rendered(tool.renderResult(resultFor({ ...baseDetails({ v: 1, droppedEvents: 0, droppedBytes: 0, events: timed() }), usage }, "done"), { expanded: true, isPartial: false }, t, { ...keyHintContext(), durationMs: 1000 }), 80);
    assert.ok(tokens.includes("muted"));
    assert.ok(!tokens.includes("dim"));
  });
});

describe("width property: collapsed done view and call line", () => {
  const tool = captureTool();
  const widths = [30, 40, 60, 80, 100, 160, 220, 300];
  const long = "lorem ipsum dolor sit amet ".repeat(20);
  const context = (toolCallId?: string): any => ({ keyHint: (_k: string, description: string) => `[${"ctrl+o".repeat(5)} ${description}]`, toolCallId });
  getJobRegistry().start({ toolCallId: "tc-prop", action: "review", difficulty: "hard", model: "anthropic/claude-sonnet-4-5", thinking: "high", task: "t", cwd: "/" });
  const transcript = sampleTranscript();
  const cases: [string, unknown, string][] = [
    ["card", { ...baseDetails(transcript), toolCallCount: 4 }, `**STATUS:** DONE \u2014 ${long}\n**Changed:** ${long}\n**Risk:** ${long}\n**Next:** ${long}`],
    ["prose", baseDetails(transcript), `${long}\n${long}\nthird\nfourth`],
    ["failure", { ...baseDetails(transcript), isError: true, errorMessage: long, stderr: `x\n${long}` }, `child error (exit 1)\n\n${long}`],
    ["incomplete", { ...baseDetails(transcript), incomplete: true, notes: [`INCOMPLETE: ${long}`], truncatedBytes: 9, droppedLines: 2 }, long],
    ["cjk/emoji headline", baseDetails(transcript), `${"\u6f22\u5b57\u30c6\u30b9\u30c8 \ud83d\ude80\ud83d\udc4d\ud83c\udffd ".repeat(40)}\nmore`],
    ["5 detail rows", { ...baseDetails(transcript), toolCallCount: 2 }, ["STATUS", "Found", "Changed", "Verified", "Risk", "Next"].map((l) => `**${l}:** ${long}`).join("\n")],
  ];

  it("every collapsed row fits W, at most 8 rows, no \\x1b[0m", () => {
    for (const [name, details, text] of cases) {
      for (const w of widths) {
        const out = rendered(tool.renderResult(resultFor(details, text), { expanded: false, isPartial: false }, sgrTheme, context("tc-prop")), w);
        const rows = out.split("\n");
        assert.ok(rows.length <= 8, `${name} @${w}: ${rows.length} rows`);
        for (const r of rows) assert.ok(visibleWidth(r) <= w, `${name} @${w}: ${visibleWidth(r)} cols: ${r}`);
        assert.ok(!out.includes("\x1b[0m"), `${name} @${w}`);
        if (w >= 100) assert.ok(rows.at(-1)!.includes("/dispatches"), `${name} @${w}: ${rows.at(-1)}`);
      }
    }
  });

  it("every call row fits W (collapsed and expanded with a 40-line brief of long lines), no \\x1b[0m", () => {
    const task = Array.from({ length: 40 }, (_, i) => `${i} ${long}`).join("\n");
    for (const w of widths) {
      for (const expanded of [false, true]) {
        const out = rendered(tool.renderCall({ task, action: "review", difficulty: "hard" }, sgrTheme, { toolCallId: "tc-prop", expanded }), w);
        const rows = out.split("\n");
        assert.equal(rows.length, expanded ? 1 + 25 + 1 : 1, `@${w}`);
        for (const r of rows) assert.ok(visibleWidth(r) <= w, `@${w}: ${visibleWidth(r)} cols: ${r}`);
        assert.ok(!out.includes("\x1b[0m"), `@${w}`);
      }
    }
  });
});
