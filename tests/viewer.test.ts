import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { JobRegistry, type DispatchJob, type JobStartInfo } from "../src/jobs.ts";
import { FullLog } from "../src/joblog.ts";
import type { BrowserTheme, BrowserTui, DispatchBrowserOptions } from "../src/viewer.ts";

register(new URL("./stubs-loader.mjs", import.meta.url));
const { DispatchBrowser } = await import("../src/viewer.ts");
const { visibleWidth } = await import("@earendil-works/pi-tui");

const KEY = {
  up: "\x1b[A",
  down: "\x1b[B",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  home: "\x1b[H",
  end: "\x1b[F",
  enter: "\r",
  esc: "\x1b",
  ctrlC: "\x03",
};

const SGR_CODES: Record<string, number> = { accent: 36, muted: 90, dim: 2, error: 31, success: 32, warning: 33, toolTitle: 34, toolOutput: 37, thinkingText: 35, border: 90 };
const KNOWN_STYLES = new Set(Object.keys(SGR_CODES));
const usedStyles = new Set<string>();
const ansiTheme: BrowserTheme = {
  fg: (style, text) => {
    usedStyles.add(style);
    return `\x1b[${SGR_CODES[style] ?? 39}m${text}\x1b[39m`;
  },
  bold: (text) => `\x1b[1m${text}\x1b[22m`,
  italic: (text) => `\x1b[3m${text}\x1b[23m`,
};

// eslint-disable-next-line no-control-regex
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
const plain = (lines: readonly string[]) => lines.map(strip);
/** Body text of a frame line without the side borders. */
const inner = (lines: readonly string[]) => plain(lines).map((l) => l.slice(2, -2).trimEnd());
const flat = (lines: readonly string[]) => inner(lines).join("\n");

const info = (over: Partial<JobStartInfo> = {}): JobStartInfo => ({ action: "find", difficulty: "easy", task: "task", cwd: "/tmp", ...over });

interface Harness {
  clock: { t: number };
  registry: JobRegistry;
  tui: BrowserTui & { renders: number };
  done: { calls: number };
  cancelled: string[];
  make(over?: Partial<DispatchBrowserOptions>): InstanceType<typeof DispatchBrowser>;
  start(over?: Partial<JobStartInfo>): DispatchJob;
}

function harness(opts: { rows?: number; maxJobs?: number } = {}): Harness {
  const clock = { t: 1000 };
  const registry = new JobRegistry({ now: () => clock.t, maxJobs: opts.maxJobs });
  const tui = { terminal: { rows: opts.rows ?? 24, columns: 100 }, renders: 0, requestRender() { this.renders++; } };
  const done = { calls: 0 };
  const cancelled: string[] = [];
  return {
    clock,
    registry,
    tui,
    done,
    cancelled,
    make: (over = {}) => new DispatchBrowser({ tui, theme: ansiTheme, registry, done: () => done.calls++, now: () => clock.t, onCancel: (id) => cancelled.push(id), renderThrottleMs: 5, ...over }),
    start: (over = {}) => registry.start(info(over)),
  };
}

const userMsg = (text: string) => ({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
const assistantMsg = (...parts: unknown[]) => ({ type: "message_end", message: { role: "assistant", content: parts } });
const text = (t: string) => ({ type: "text", text: t });
const textDelta = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
const thinkingDelta = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } });
const toolStart = (id: string, name: string, args: unknown) => ({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
const toolEnd = (id: string, name: string, out: string, isError = false) => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName: name,
  isError,
  result: { content: [{ type: "text", text: out }] },
});

const fill = (job: DispatchJob, n: number, start = 0) => {
  for (let i = start; i < start + n; i++) job.log.ingest(assistantMsg(text(`line ${i}`)));
};

/** Parses the detail footer "a-b / n". */
const range = (lines: readonly string[]) => {
  const m = /(\d+)-(\d+) \/ (\d+)/.exec(strip(lines.at(-2) ?? ""));
  assert.ok(m, `no scroll indicator in footer: ${strip(lines.at(-2) ?? "")}`);
  return { from: Number(m[1]), to: Number(m[2]), total: Number(m[3]) };
};
const footer = (lines: readonly string[]) => strip(lines.at(-2) ?? "");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("DispatchBrowser list view", () => {
  it("shows the empty state and closes on esc / q", () => {
    const h = harness();
    const b = h.make();
    const out = b.render(80);
    assert.ok(plain(out)[0].includes("Dispatches"));
    assert.ok(flat(out).includes("No dispatches yet."));
    assert.ok(footer(out).includes("esc close"));
    b.handleInput("j");
    b.handleInput(KEY.enter);
    assert.equal(h.done.calls, 0);
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 1);
    b.handleInput("q");
    assert.equal(h.done.calls, 2);
  });

  it("renders one row per job with glyph, id, action/difficulty, model, elapsed, usage and task first line", () => {
    const h = harness();
    const running = h.start({ action: "research", difficulty: "hard", model: "anthropic/claude-x", task: "\n  Investigate the flaky test\nsecond line" });
    const done = h.start({ task: "done task" });
    const failed = h.start({ task: "failed task" });
    const aborted = h.start({ task: "aborted task" });
    h.clock.t += 5000;
    h.registry.update(running.id, { activity: { usage: { input: 1500, output: 200, cacheRead: 0, cacheWrite: 0, cost: 0.0123, turns: 3, lastInput: 0 } } as never });
    h.registry.finish(done.id, { state: "done", details: { isError: false, usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.5, turns: 7, lastInput: 0 } } });
    h.registry.finish(failed.id, { state: "failed" });
    h.registry.finish(aborted.id, { state: "aborted" });
    h.clock.t += 61_000;

    const out = inner(h.make().render(120));
    const rowFor = (id: string) => out.find((l) => l.includes(id)) ?? assert.fail(`no row for ${id}`);
    const r = rowFor(running.id);
    assert.ok(r.includes("▶") && r.includes("research/hard") && r.includes("anthropic/claude-x") && r.includes("1m06s"), r);
    assert.ok(r.includes("$0.0123") && r.includes("3t") && r.includes("Investigate the flaky test"), r);
    assert.ok(!r.includes("second line"));
    const d = rowFor(done.id);
    assert.ok(d.includes("✓") && d.includes("$0.5000") && d.includes("7t") && d.includes("done task"), d);
    assert.ok(rowFor(failed.id).includes("✗"));
    assert.ok(rowFor(aborted.id).includes("■"));
    assert.ok(plain(h.make().render(120))[0].includes("(4, 1 running)"));
    // running first
    assert.ok(out.findIndex((l) => l.includes(running.id)) < out.findIndex((l) => l.includes(done.id)));
  });

  it("running elapsed follows the injected clock", () => {
    const h = harness();
    const job = h.start();
    const b = h.make();
    assert.ok(flat(b.render(100)).includes("0s"));
    h.clock.t += 125_000;
    assert.ok(flat(b.render(100)).includes("2m05s"));
    h.registry.finish(job.id, { state: "done" });
    h.clock.t += 999_000;
    assert.ok(flat(b.render(100)).includes("2m05s"), "finished elapsed is frozen");
  });

  it("moves the selection with up/down/j/k, page, home/end and clamps at the ends", () => {
    const h = harness();
    const jobs = [h.start(), h.start(), h.start()];
    const b = h.make();
    const selected = () => {
      const rows = inner(b.render(100)).filter((l) => l.includes("›"));
      assert.equal(rows.length, 1);
      return jobs.find((j) => rows[0].includes(j.id))?.id;
    };
    assert.equal(selected(), "sd-1");
    b.handleInput(KEY.up);
    assert.equal(selected(), "sd-1");
    b.handleInput(KEY.down);
    assert.equal(selected(), "sd-2");
    b.handleInput("j");
    assert.equal(selected(), "sd-3");
    b.handleInput("j");
    assert.equal(selected(), "sd-3");
    b.handleInput("k");
    assert.equal(selected(), "sd-2");
    b.handleInput(KEY.home);
    assert.equal(selected(), "sd-1");
    b.handleInput(KEY.end);
    assert.equal(selected(), "sd-3");
    b.handleInput(KEY.pageUp);
    assert.equal(selected(), "sd-1");
    b.handleInput(KEY.pageDown);
    assert.equal(selected(), "sd-3");
    b.handleInput("g");
    assert.equal(selected(), "sd-1");
    b.handleInput("G");
    assert.equal(selected(), "sd-3");
  });

  it("scrolls the list window to keep the selection visible", () => {
    const h = harness({ rows: 10 }); // total 8 -> 5 body rows
    for (let i = 0; i < 12; i++) h.start();
    const b = h.make();
    assert.equal(b.render(100).length, 8);
    for (let i = 0; i < 9; i++) b.handleInput("j");
    const out = inner(b.render(100));
    const row = out.find((l) => l.includes("›"));
    assert.ok(row?.includes("sd-10"), row);
    assert.ok(!out.some((l) => l.includes("sd-1 ")));
    assert.ok(footer(b.render(100)).includes("10/12"));
  });

  it("keeps the selection on the same job id when jobs are added or evicted", () => {
    const h = harness({ maxJobs: 3 });
    const a = h.start();
    h.clock.t += 10;
    h.registry.finish(a.id, { state: "done" });
    const bJob = h.start();
    h.clock.t += 10;
    h.registry.finish(bJob.id, { state: "done" });
    const c = h.start();
    h.clock.t += 10;
    h.registry.finish(c.id, { state: "done" });
    const b = h.make();
    const marked = () => inner(b.render(100)).filter((l) => l.includes("›"));
    b.handleInput(KEY.down); // finished newest first: c, b(Job), a -> select bJob
    assert.ok(marked()[0].includes(bJob.id));

    h.start(); // a new running job sorts first and evicts `a`
    assert.equal(marked().length, 1);
    assert.ok(marked()[0].includes(bJob.id), marked()[0]);
    assert.ok(!flat(b.render(100)).includes(a.id));

    h.start(); // evicts bJob: selection must fall back to a valid row
    h.registry.finish("sd-4", { state: "done" });
    const after = marked();
    assert.equal(after.length, 1);
    assert.ok(!after[0].includes(bJob.id));
    b.handleInput(KEY.enter);
    assert.ok(!flat(b.render(100)).includes("no longer available"));
  });

  it("cancels the selected job with x only when it is running and onCancel is set", () => {
    const h = harness();
    const finished = h.start();
    h.registry.finish(finished.id, { state: "done" });
    const running = h.start();
    const b = h.make();
    assert.ok(footer(b.render(100)).includes("x cancel"));
    b.handleInput("x");
    assert.deepEqual(h.cancelled, [running.id]);
    b.handleInput(KEY.down); // finished job
    assert.ok(!footer(b.render(100)).includes("x cancel"));
    b.handleInput("x");
    assert.deepEqual(h.cancelled, [running.id]);

    const noHandler = h.make({ onCancel: undefined });
    assert.ok(!footer(noHandler.render(100)).includes("x cancel"));
    noHandler.handleInput("x");
    assert.deepEqual(h.cancelled, [running.id]);

    const throwing = h.make({ onCancel: () => { throw new Error("boom"); } });
    assert.doesNotThrow(() => throwing.handleInput("x"));
  });
});

describe("DispatchBrowser navigation", () => {
  it("enter opens the detail view, esc returns to the list, esc again closes", () => {
    const h = harness();
    const job = h.start({ model: "p/m", task: "do the thing" });
    userAndAnswer(job);
    const b = h.make();
    b.handleInput(KEY.enter);
    let out = flat(b.render(100));
    assert.ok(plain(b.render(100))[0].includes(`Dispatch ${job.id}`));
    assert.ok(out.includes("find/easy") && out.includes("p/m") && out.includes("running") && out.includes("task do the thing"));
    assert.ok(out.includes("USER") && out.includes("ASSISTANT") && out.includes("the answer"));
    assert.ok(footer(b.render(100)).includes("esc back"));
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 0);
    assert.ok(plain(b.render(100))[0].includes("Dispatches"));
    assert.ok(inner(b.render(100)).some((l) => l.includes("›") && l.includes(job.id)));
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 1);
  });

  it("q goes back from the detail view; ctrl+c closes from anywhere", () => {
    const h = harness();
    h.start();
    const b = h.make();
    b.handleInput(KEY.enter);
    b.handleInput("q");
    assert.equal(h.done.calls, 0);
    assert.ok(plain(b.render(100))[0].includes("Dispatches"));
    b.handleInput(KEY.enter);
    b.handleInput(KEY.ctrlC);
    assert.equal(h.done.calls, 1);
  });

  it("initialJobId opens the detail view directly; esc goes to the list, then closes", () => {
    const h = harness();
    h.start();
    const second = h.start({ task: "second task" });
    const b = h.make({ initialJobId: second.id });
    assert.ok(plain(b.render(100))[0].includes(`Dispatch ${second.id}`));
    assert.ok(flat(b.render(100)).includes("second task"));
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 0);
    assert.ok(inner(b.render(100)).some((l) => l.includes("›") && l.includes(second.id)));
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 1);
  });

  it("an unknown initialJobId falls back to the list", () => {
    const h = harness();
    h.start();
    const b = h.make({ initialJobId: "sd-99" });
    assert.ok(plain(b.render(100))[0].includes("Dispatches"));
  });

  it("shows a fallback when the viewed job disappears and still allows esc", () => {
    const h = harness({ maxJobs: 2 });
    const a = h.start();
    h.registry.finish(a.id, { state: "done" });
    const b = h.make({ initialJobId: a.id });
    assert.ok(flat(b.render(100)).includes("task"));
    h.start();
    h.start(); // evicts the finished `a`
    const out = b.render(100);
    assert.ok(flat(out).includes("Dispatch no longer available"));
    assert.ok(footer(out).includes("esc back"));
    assert.doesNotThrow(() => b.handleInput("x"));
    assert.doesNotThrow(() => b.handleInput(KEY.down));
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 0);
    assert.ok(plain(b.render(100))[0].includes("Dispatches"));

    h.registry.clear();
    assert.ok(flat(b.render(100)).includes("No dispatches yet."));
    assert.doesNotThrow(() => b.handleInput(KEY.enter));
  });
});

function userAndAnswer(job: DispatchJob) {
  job.log.ingest(userMsg("please do it"));
  job.log.ingest(assistantMsg(text("the answer")));
}

describe("DispatchBrowser detail content", () => {
  const tall = { rows: 400 }; // everything fits, so assertions see the whole log

  it("renders the full untruncated long text, wrapped", () => {
    const h = harness(tall);
    const job = h.start();
    const long = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
    const blob = "X".repeat(333);
    job.log.ingest(assistantMsg(text(`${long}\n${blob}`)));
    const out = h.make({ initialJobId: job.id }).render(40);
    const lines = inner(out);
    assert.ok(lines.every((l) => l.length <= 36));
    const body = lines.join("");
    assert.ok(body.replace(/ /g, "").includes(long.replace(/ /g, "")), "wrapped text lost content");
    assert.ok(body.replace(/\s/g, "").includes(blob), "long unbroken token lost content");
    assert.equal(range(out).to, range(out).total);
  });

  it("renders every entry kind with its label, glyphs and durations", () => {
    const h = harness(tall);
    const job = h.start();
    let t = 5000;
    const log = new FullLog({ now: () => t });
    job.log = log;
    log.ingest(userMsg("the task text"));
    log.ingest(assistantMsg({ type: "thinking", thinking: "pondering deeply" }, text("final words")));
    log.ingest(toolStart("c1", "read", { path: "a.ts" }));
    t += 1500;
    log.ingest(toolEnd("c1", "read", "file contents here"));
    log.ingest(toolStart("c2", "bash", { command: "false" }));
    t += 40;
    log.ingest(toolEnd("c2", "bash", "exit 1", true));
    log.ingest(toolStart("c3", "grep", { pattern: "x" }));
    log.ingest({ type: "tool_execution_update", toolCallId: "c3", toolName: "grep", args: { pattern: "x" }, partialResult: { content: [{ type: "text", text: "partial hit" }] } });
    log.ingest({ type: "message_end", message: { role: "toolResult", toolCallId: "orphan", toolName: "lsp", content: [{ type: "text", text: "orphan output" }], isError: true } });
    log.ingest(assistantMsg(text("x")), );
    log.ingest(assistantMsg(), );
    log.ingest({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "model exploded" } });
    log.addStderr("warning from stderr");
    log.ingest(textDelta("streaming now"));
    log.ingest(thinkingDelta("still thinking"));

    const raw = h.make({ initialJobId: job.id }).render(100);
    const out = flat(raw);
    const lineWith = (s: string) => inner(raw).find((l) => l.includes(s)) ?? assert.fail(`missing ${s}`);
    assert.ok(out.includes("USER") && out.includes("the task text"));
    assert.ok(out.includes("THINKING") && out.includes("pondering deeply"));
    assert.ok(out.includes("ASSISTANT") && out.includes("final words"));
    assert.ok(lineWith("TOOL read").startsWith("✓") && lineWith("TOOL read").includes("1.5s"));
    assert.ok(out.includes('"path": "a.ts"') && out.includes("file contents here") && out.includes("↳ output"));
    assert.ok(lineWith("TOOL bash").startsWith("✗") && lineWith("TOOL bash").includes("40ms"));
    assert.ok(lineWith("TOOL grep").startsWith("▶") && out.includes("partial hit"));
    assert.ok(lineWith("TOOL RESULT lsp").startsWith("✗") && out.includes("orphan output"));
    assert.ok(out.includes("ERROR") && out.includes("model exploded"));
    assert.ok(out.includes("STDERR") && out.includes("warning from stderr"));
    // live entries get a cursor; thinking is italic
    assert.ok(lineWith("streaming now").endsWith("▌"));
    assert.ok(lineWith("still thinking").endsWith("▌"));
    assert.ok(raw.some((l) => l.includes("\x1b[3m") && l.includes("still thinking")));
    assert.ok(raw.some((l) => l.includes("\x1b[3m") && l.includes("THINKING")));
    assert.ok(!raw.some((l) => l.includes("\x1b[3m") && l.includes("final words")));
  });

  it("only shows the live cursor and pending glyph while the job is running", () => {
    const h = harness(tall);
    const job = h.start();
    job.log.ingest(textDelta("half a sentence"));
    job.log.ingest(toolStart("c1", "bash", { command: "sleep" }));
    const b = h.make({ initialJobId: job.id });
    let out = inner(b.render(100));
    assert.ok(out.some((l) => l.includes("half a sentence▌")));
    assert.ok(out.some((l) => l.startsWith("▶") && l.includes("TOOL bash")));
    h.registry.finish(job.id, { state: "aborted" });
    out = inner(b.render(100));
    assert.ok(out.some((l) => l.endsWith("half a sentence")));
    assert.ok(!out.some((l) => l.includes("▌")));
    assert.ok(out.some((l) => l.startsWith("■") && l.includes("TOOL bash")));
  });

  it("notes truncated entries and dropped earlier entries", () => {
    const h = harness(tall);
    const job = h.start();
    job.log = new FullLog({ maxEntryBytes: 40, maxTotalBytes: 150 });
    for (let i = 0; i < 6; i++) job.log.ingest(assistantMsg(text(`entry ${i} ${"y".repeat(60)}`)));
    assert.ok(job.log.droppedEntries > 0);
    const out = flat(h.make({ initialJobId: job.id }).render(100));
    assert.ok(out.includes(`${job.log.droppedEntries} earlier ${job.log.droppedEntries === 1 ? "entry" : "entries"} dropped`));
    assert.ok(out.includes("[truncated] entry exceeded the log size limit"));
  });

  it("shows header details: usage, thinking level, wrapped task (capped) and an empty-log note", () => {
    const h = harness(tall);
    const job = h.start({ model: "p/m", thinking: "high", task: "alpha ".repeat(60) });
    h.registry.update(job.id, { activity: { usage: { input: 12_345, output: 678, cacheRead: 182_000, cacheWrite: 3_200, cost: 0.25, turns: 1, lastInput: 0 } } as never });
    assert.ok(flat(h.make({ initialJobId: job.id }).render(120)).includes("in 12.3k cr 182k cw 3.2k out 678 · 1 turn · $0.2500"));
    const old = h.start({ model: "p/m" });
    h.registry.finish(old.id, { state: "done", details: { isError: false, usage: { input: 10, output: 20, cost: 0.5, turns: 2 } } as never });
    const oldHeader = flat(h.make({ initialJobId: old.id }).render(120));
    assert.ok(oldHeader.includes("in 10 out 20 · 2 turns · $0.5000"), oldHeader);
    assert.ok(!/\b(cr|cw) /.test(oldHeader) && !oldHeader.includes("NaN"), oldHeader);
    const out = inner(h.make({ initialJobId: job.id }).render(50));
    const text = out.join("\n");
    assert.ok(text.includes("p/m · thinking high"));
    const taskLines = out.filter((l) => l.includes("alpha") && !l.includes("p/m"));
    assert.equal(taskLines.length, 3);
    assert.ok(taskLines[2].endsWith("…"));
    assert.ok(text.includes("No output yet."));
    h.registry.finish(job.id, { state: "done" });
    assert.ok(flat(h.make({ initialJobId: job.id }).render(50)).includes("No log recorded."));
  });

  it("keeps the line structure of a multi-line task in the header", () => {
    const h = harness(tall);
    const job = h.start({ task: "first step\nsecond step\n\x1b[1mthird\x1b[0m step" });
    const out = inner(h.make({ initialJobId: job.id }).render(80));
    assert.ok(out.includes("task first step"));
    assert.ok(out.includes("     second step"));
    assert.ok(out.includes("     third step"));
  });

  it("strips control sequences other than colours from log text", () => {
    const h = harness(tall);
    const job = h.start();
    job.log.ingest(assistantMsg(text("a\x1b[2Jb\x1b]0;evil\x07c\x1b[31mred\x1b[0m\x07\tz\r\nq")));
    const raw = h.make({ initialJobId: job.id }).render(80);
    const joined = raw.join("\n");
    // eslint-disable-next-line no-control-regex
    assert.ok(!/\x1b\[2J|\x1b\]|\x07|\r/.test(joined));
    assert.ok(joined.includes("\x1b[31mred\x1b[0m"));
    assert.ok(flat(raw).includes("abcred  z"));
  });
});

describe("DispatchBrowser width and height invariants", () => {
  function busy(h: Harness) {
    const job = h.start({ model: "anthropic/claude-sonnet-4-5-with-a-very-long-name", task: `${"long task ".repeat(40)}\n\x1b[1mbold\x1b[0m` });
    job.log.ingest(userMsg("\x1b[31mred user text\x1b[0m ".repeat(10)));
    job.log.ingest(assistantMsg({ type: "thinking", thinking: "t".repeat(200) }, text(`${"w ".repeat(150)}\x1b[32m${"g".repeat(100)}\x1b[0m`)));
    job.log.ingest(toolStart("c1", "a_tool_with_a_really_long_name_indeed_yes_it_is", { path: "/very/long/path/".repeat(8) }));
    job.log.ingest(toolEnd("c1", "a_tool_with_a_really_long_name_indeed_yes_it_is", "out ".repeat(100)));
    job.log.ingest(textDelta("live ".repeat(60)));
    const second = h.start({ task: "short" });
    h.registry.finish(second.id, { state: "failed", details: { isError: true, usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 1.5, turns: 2, lastInput: 0 } } });
    return job;
  }

  for (const width of [8, 9, 20, 40, 120]) {
    it(`every line fits width ${width} in both views and the height is stable`, () => {
      const h = harness({ rows: 30 });
      const job = busy(h);
      const b = h.make();
      const expected = Math.floor(30 * 0.88);
      const list = b.render(width);
      assert.equal(list.length, expected);
      for (const line of list) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${JSON.stringify(line)}`);
      b.handleInput(KEY.enter);
      for (const step of [() => {}, () => b.handleInput(KEY.pageDown), () => b.handleInput(KEY.end), () => b.handleInput(KEY.home)]) {
        step();
        const detail = b.render(width);
        assert.equal(detail.length, expected);
        for (const line of detail) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${JSON.stringify(line)}`);
      }
      job.log.ingest(textDelta("more"));
      assert.equal(b.render(width).length, expected);
    });
  }

  it("returns no lines when the width is too small for the frame, without throwing", () => {
    const h = harness();
    h.start();
    const b = h.make();
    for (const w of [0, 1, 7, -5, NaN]) assert.deepEqual(b.render(w), []);
  });

  it("derives the height from terminal rows (88%, min 8) and follows resizes", () => {
    const h = harness({ rows: 50 });
    h.start();
    const b = h.make();
    assert.equal(b.render(60).length, 44);
    h.tui.terminal.rows = 20;
    assert.equal(b.render(60).length, 17);
    h.tui.terminal.rows = 5;
    assert.equal(b.render(60).length, 8);
  });

  it("pads the body so the overlay does not jitter between views and content", () => {
    const h = harness({ rows: 30 });
    const empty = h.make();
    assert.equal(empty.render(70).length, 26);
    const job = h.start();
    const b = h.make();
    assert.equal(b.render(70).length, 26);
    b.handleInput(KEY.enter);
    assert.equal(b.render(70).length, 26);
    fill(job, 200);
    assert.equal(b.render(70).length, 26);
  });

  it("copes with a tiny terminal (header trimmed, log still visible)", () => {
    const h = harness({ rows: 8 });
    const job = h.start({ task: "t ".repeat(100) });
    fill(job, 10);
    const out = h.make({ initialJobId: job.id }).render(60);
    assert.equal(out.length, 8);
    assert.ok(range(out).to - range(out).from + 1 >= 3);
  });

  it("uses only theme colour names known to pi", () => {
    usedStyles.clear();
    const h = harness({ rows: 400 });
    const job = busy(h);
    const b = h.make({ initialJobId: job.id });
    b.render(100);
    b.handleInput(KEY.esc);
    b.render(100);
    const unknown = [...usedStyles].filter((s) => !KNOWN_STYLES.has(s));
    assert.deepEqual(unknown, []);
  });
});

describe("DispatchBrowser scrolling", () => {
  function scrollHarness(finished: boolean) {
    const h = harness({ rows: 24 }); // total 21, body 18
    const job = h.start({ task: "one line task" });
    fill(job, 40);
    if (finished) h.registry.finish(job.id, { state: "done" });
    const b = h.make({ initialJobId: job.id });
    return { h, job, b };
  }

  it("a finished job starts at the top; arrows, page, home and end move the window", () => {
    const { b } = scrollHarness(true);
    let r = range(b.render(80));
    assert.equal(r.from, 1);
    const viewport = r.to - r.from + 1;
    assert.equal(r.total, 40 * 3 - 1);
    assert.ok(!footer(b.render(80)).includes("follow"));

    b.handleInput(KEY.up);
    assert.equal(range(b.render(80)).from, 1);
    b.handleInput(KEY.down);
    assert.equal(range(b.render(80)).from, 2);
    b.handleInput("j");
    assert.equal(range(b.render(80)).from, 3);
    b.handleInput("k");
    assert.equal(range(b.render(80)).from, 2);
    b.handleInput(KEY.pageDown);
    assert.equal(range(b.render(80)).from, 2 + viewport - 1);
    b.handleInput(KEY.pageUp);
    assert.equal(range(b.render(80)).from, 2);
    b.handleInput(KEY.end);
    r = range(b.render(80));
    assert.equal(r.to, r.total);
    b.handleInput(KEY.down);
    assert.equal(range(b.render(80)).to, r.total, "clamped at the bottom");
    b.handleInput(KEY.pageDown);
    assert.equal(range(b.render(80)).to, r.total);
    b.handleInput(KEY.home);
    assert.equal(range(b.render(80)).from, 1);
    b.handleInput("G");
    assert.equal(range(b.render(80)).to, r.total);
    b.handleInput("g");
    assert.equal(range(b.render(80)).from, 1);
  });

  it("shows exactly the lines of the current window", () => {
    const { b } = scrollHarness(true);
    assert.ok(flat(b.render(80)).includes("line 0"));
    assert.ok(!flat(b.render(80)).includes("line 39"));
    b.handleInput(KEY.end);
    assert.ok(flat(b.render(80)).includes("line 39"));
    assert.ok(!flat(b.render(80)).includes("line 0\n"));
  });

  it("a running job follows the tail; manual scroll up pauses, end/G or f resume", () => {
    const { job, b } = scrollHarness(false);
    let out = b.render(80);
    assert.ok(footer(out).includes("follow"));
    assert.equal(range(out).to, range(out).total);

    fill(job, 5, 40);
    out = b.render(80);
    assert.equal(range(out).total, 45 * 3 - 1);
    assert.equal(range(out).to, range(out).total, "tail followed the growth");
    assert.ok(flat(out).includes("line 44"));

    b.handleInput(KEY.down); // at the bottom: no change, still following
    assert.ok(footer(b.render(80)).includes("follow"));

    b.handleInput(KEY.up);
    out = b.render(80);
    assert.ok(!footer(out).includes("follow"));
    const before = range(out);
    assert.equal(before.to, before.total - 1);
    fill(job, 5);
    assert.equal(range(b.render(80)).from, before.from, "position is kept while paused");

    // reaching the bottom by scrolling alone does not resume following
    b.handleInput(KEY.pageDown);
    b.handleInput(KEY.pageDown);
    out = b.render(80);
    assert.equal(range(out).to, range(out).total);
    assert.ok(!footer(out).includes("follow"));
    b.handleInput("G");
    assert.ok(footer(b.render(80)).includes("follow"));

    b.handleInput(KEY.pageUp);
    assert.ok(!footer(b.render(80)).includes("follow"));
    b.handleInput("f");
    out = b.render(80);
    assert.ok(footer(out).includes("follow"));
    assert.equal(range(out).to, range(out).total);
    b.handleInput("f");
    assert.ok(!footer(b.render(80)).includes("follow"));
    b.handleInput(KEY.home);
    assert.equal(range(b.render(80)).from, 1);
    fill(job, 3);
    assert.equal(range(b.render(80)).from, 1);
  });

  it("End on a finished job does not enable follow; f toggles it and jumps to the bottom", () => {
    const { b } = scrollHarness(true);
    b.handleInput(KEY.end);
    assert.ok(!footer(b.render(80)).includes("follow"));
    b.handleInput(KEY.home);
    b.handleInput("f");
    const out = b.render(80);
    assert.ok(footer(out).includes("follow"));
    assert.equal(range(out).to, range(out).total);
  });

  it("scrolling up in a log that fits the viewport does not disable follow", () => {
    const h = harness({ rows: 40 });
    const job = h.start();
    fill(job, 2);
    const b = h.make({ initialJobId: job.id });
    assert.ok(footer(b.render(80)).includes("follow"));
    b.handleInput(KEY.up);
    b.handleInput(KEY.pageUp);
    b.handleInput(KEY.home);
    assert.ok(footer(b.render(80)).includes("follow"));
    fill(job, 40);
    const out = b.render(80);
    assert.equal(range(out).to, range(out).total);
  });

  it("clamps the offset when the viewport grows or the content shrinks", () => {
    const { h, job, b } = scrollHarness(true);
    b.handleInput(KEY.end);
    b.handleInput(KEY.up);
    b.handleInput(KEY.up);
    assert.ok(range(b.render(80)).to === range(b.render(80)).total - 2);
    h.tui.terminal.rows = 200; // everything fits now
    let r = range(b.render(80));
    assert.deepEqual([r.from, r.to], [1, r.total]);
    h.tui.terminal.rows = 24;
    b.handleInput(KEY.end);
    job.log = new FullLog(); // content shrinks to nothing
    r = range(b.render(80));
    assert.ok(flat(b.render(80)).includes("No log recorded."));
    assert.deepEqual([r.from, r.to, r.total], [1, 1, 1]);
    h.tui.terminal.rows = 10;
    assert.doesNotThrow(() => b.render(80));
  });

  it("scroll position survives a live-growing log and a narrower re-render", () => {
    const { job, b } = scrollHarness(false);
    b.handleInput(KEY.home);
    for (let i = 0; i < 10; i++) {
      job.log.ingest(textDelta(`chunk ${i} `));
      b.render(60);
    }
    const r = range(b.render(60));
    assert.equal(r.from, 1);
    assert.ok(r.total > 40 * 3 - 1 - 1);
    assert.ok(!footer(b.render(60)).includes("follow"));
  });
});

describe("DispatchBrowser render cache", () => {
  it("reuses the wrapped log for the same job, width and log version", () => {
    const h = harness();
    const job = h.start();
    fill(job, 30);
    const b = h.make({ initialJobId: job.id });
    b.render(80);
    assert.deepEqual(b.stats, { layouts: 1, entryWraps: 30 });
    b.render(80);
    b.handleInput(KEY.down);
    b.render(80);
    b.handleInput(KEY.pageDown);
    b.render(80);
    assert.deepEqual(b.stats, { layouts: 1, entryWraps: 30 }, "scrolling must not re-wrap");

    b.render(50); // new width
    assert.deepEqual(b.stats, { layouts: 2, entryWraps: 60 });
    b.render(50);
    assert.equal(b.stats.layouts, 2);
  });

  it("re-wraps only the entries that changed when the log version moves", () => {
    const h = harness();
    const job = h.start();
    fill(job, 30);
    job.log.ingest(textDelta("par"));
    const b = h.make({ initialJobId: job.id });
    b.render(80);
    assert.deepEqual(b.stats, { layouts: 1, entryWraps: 31 });
    job.log.ingest(textDelta("tial"));
    b.render(80);
    assert.deepEqual(b.stats, { layouts: 2, entryWraps: 32 }, "only the live entry");
    job.log.ingest(assistantMsg(text("new one")));
    b.render(80);
    assert.deepEqual(b.stats, { layouts: 3, entryWraps: 33 }, "the live entry was replaced by the final one");
  });

  it("re-wraps when the job switches state (settled) and after invalidate()", () => {
    const h = harness();
    const job = h.start();
    fill(job, 5);
    const b = h.make({ initialJobId: job.id });
    b.render(80);
    h.registry.finish(job.id, { state: "done" });
    b.render(80);
    assert.equal(b.stats.layouts, 2);
    b.render(80);
    assert.equal(b.stats.layouts, 2);
    b.invalidate();
    b.render(80);
    assert.deepEqual(b.stats, { layouts: 3, entryWraps: 15 });
  });

  it("does not leak cached lines between jobs", () => {
    const h = harness();
    const a = h.start();
    const c = h.start();
    a.log.ingest(assistantMsg(text("alpha content")));
    c.log.ingest(assistantMsg(text("gamma content")));
    const b = h.make();
    b.handleInput(KEY.enter);
    assert.ok(flat(b.render(80)).includes("alpha content"));
    b.handleInput(KEY.esc);
    b.handleInput(KEY.down);
    b.handleInput(KEY.enter);
    const out = flat(b.render(80));
    assert.ok(out.includes("gamma content") && !out.includes("alpha content"));
  });
});

describe("DispatchBrowser render scheduling and lifecycle", () => {
  it("throttles requestRender triggered by registry and log changes", async () => {
    const h = harness();
    const job = h.start();
    const b = h.make({ renderThrottleMs: 25 });
    for (let i = 0; i < 30; i++) job.log.ingest(textDelta("x"));
    h.registry.update(job.id, { model: "m" });
    assert.equal(h.tui.renders, 0, "never synchronous");
    await wait(80);
    assert.equal(h.tui.renders, 1, "a burst coalesces into one render");
    job.log.ingest(textDelta("y"));
    await wait(80);
    assert.equal(h.tui.renders, 2);
    await wait(60);
    assert.equal(h.tui.renders, 2, "idle: no renders");
    b.dispose();
  });

  it("limits renders to one per throttle window under a steady stream", async () => {
    const h = harness();
    const job = h.start();
    const b = h.make({ renderThrottleMs: 40 });
    const started = Date.now();
    while (Date.now() - started < 200) {
      job.log.ingest(textDelta("."));
      await wait(2);
    }
    const elapsed = Date.now() - started;
    assert.ok(h.tui.renders >= 2, `renders=${h.tui.renders}`);
    assert.ok(h.tui.renders <= Math.ceil(elapsed / 40) + 1, `renders=${h.tui.renders} elapsed=${elapsed}`);
    b.dispose();
  });

  it("dispose stops requestRender, cancels pending timers and unsubscribes", async () => {
    const h = harness();
    const job = h.start();
    const b = h.make({ renderThrottleMs: 20 });
    job.log.ingest(textDelta("pending"));
    b.dispose();
    await wait(60);
    assert.equal(h.tui.renders, 0, "pending timer was cleared");
    job.log.ingest(textDelta("after"));
    h.registry.update(job.id, { model: "z" });
    h.registry.finish(job.id, { state: "done" });
    await wait(60);
    assert.equal(h.tui.renders, 0, "unsubscribed");
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 0, "input is ignored after dispose");
    assert.doesNotThrow(() => b.dispose());
    assert.doesNotThrow(() => b.render(80));
  });

  it("timers are unref'd so they never keep the process alive", async () => {
    const realSetTimeout = globalThis.setTimeout;
    const handles: { hasRef(): boolean }[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const t = realSetTimeout(fn, ms);
      handles.push(t);
      return t;
    }) as typeof setTimeout;
    try {
      const h = harness();
      const job = h.start();
      const b = h.make({ renderThrottleMs: 10 });
      job.log.ingest(textDelta("x"));
      assert.ok(handles.length >= 2, "render throttle and clock tick timers were created");
      for (const t of handles) assert.equal(t.hasRef(), false);
      b.dispose();
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it("ticks while a job is running so elapsed time stays live, and stops when none run", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      const h = harness();
      const job = h.start();
      const b = h.make({ renderThrottleMs: 1 });
      mock.timers.tick(1000);
      mock.timers.tick(10);
      assert.equal(h.tui.renders, 1, "clock tick requested a render");
      mock.timers.tick(1000);
      mock.timers.tick(10);
      assert.equal(h.tui.renders, 2, "and re-armed itself");
      h.registry.finish(job.id, { state: "done" });
      mock.timers.tick(1000); // the final render plus the already-armed tick
      mock.timers.tick(10);
      const settled = h.tui.renders;
      mock.timers.tick(10_000);
      assert.equal(h.tui.renders, settled, "no ticking without running jobs");
      b.dispose();
    } finally {
      mock.timers.reset();
    }
  });

  it("a throwing requestRender does not escape the timer", async () => {
    const h = harness();
    const job = h.start();
    const b = h.make({ tui: { terminal: { rows: 24 }, requestRender: () => { throw new Error("nope"); } }, renderThrottleMs: 5 });
    job.log.ingest(textDelta("x"));
    await wait(30);
    b.dispose();
  });
});

describe("DispatchBrowser robustness", () => {
  it("never throws from render or handleInput on broken data", () => {
    const h = harness();
    const job = h.start();
    const b = h.make({ initialJobId: job.id });
    job.log.entries = () => {
      throw new Error("broken log");
    };
    let out: string[] = [];
    assert.doesNotThrow(() => (out = b.render(80)));
    assert.ok(out.every((l) => visibleWidth(l) <= 80));
    assert.doesNotThrow(() => b.handleInput(KEY.down));
    assert.doesNotThrow(() => b.handleInput("\x00weird"));
    assert.doesNotThrow(() => b.handleInput(""));
    b.handleInput(KEY.esc);
    assert.equal(h.done.calls, 0);

    const broken = h.make({ registry: { list: () => { throw new Error("x"); }, get: () => { throw new Error("y"); }, subscribe: () => () => {} } as unknown as JobRegistry });
    assert.doesNotThrow(() => broken.render(80));
    assert.ok(flat(broken.render(80)).includes("No dispatches yet."));
    assert.doesNotThrow(() => broken.handleInput(KEY.enter));
  });

  it("handles malformed usage data on a job", () => {
    const h = harness();
    const job = h.start();
    h.registry.update(job.id, { activity: { usage: { input: "x", output: NaN, cost: Infinity, turns: undefined } } as never });
    const b = h.make();
    assert.doesNotThrow(() => b.render(80));
    b.handleInput(KEY.enter);
    assert.doesNotThrow(() => b.render(80));
    assert.ok(!flat(b.render(80)).includes("NaN"));
  });
});
