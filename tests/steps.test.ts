import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildSteps, formatBytes, formatDuration, toolLabel } from "../src/steps.ts";

const args = (o: unknown) => JSON.stringify(o);
const call = (name: unknown, argsPreview?: unknown) => ({ name, argsPreview });
const assistant = (toolCalls: unknown[], text = "", thinkingChars = 0) => ({ role: "assistant", text, truncatedChars: 0, thinkingChars, toolCalls });
const user = (text: string) => ({ role: "user", text, truncatedChars: 0, thinkingChars: 0, toolCalls: [] });
const result = (text = "out", isError = false, size: unknown = 3) => ({
  role: "toolResult",
  text,
  truncatedChars: 0,
  thinkingChars: 0,
  toolCalls: [],
  toolName: "x",
  isError,
  size,
});
// Malformed shapes are part of what is tested.
const steps = (events: unknown, opts?: { cwd?: string; home?: string }) => buildSteps(events as never, opts);

describe("toolLabel", () => {
  const opts = { cwd: "/home/u/proj", home: "/home/u" };
  const cases: [string, string, string | undefined, string][] = [
    ["bash plain", "bash", args({ command: "npm test" }), "$ npm test"],
    ["bash cd && stripped", "bash", args({ command: "cd /home/u/proj && git status" }), "$ git status"],
    ["bash cd ; stripped", "bash", args({ command: "cd /tmp; ls -la" }), "$ ls -la"],
    ["bash repeated cd", "bash", args({ command: "cd /a && cd 'b c' && cd \"d\"; make" }), "$ make"],
    ["bash only cd kept", "bash", args({ command: "cd /a && " }), "$ cd /a &&"],
    ["bash cd not at start kept", "bash", args({ command: "ls && cd /a && ls" }), "$ ls && cd /a && ls"],
    ["bash multiline", "bash", args({ command: "cd /x && echo a\n\n  echo b\n" }), "$ echo a \u23ce echo b"],
    ["bash timeout ignored", "bash", args({ command: "sleep 1", timeout: 5 }), "$ sleep 1"],
    ["bash cut command", "bash", '{"command":"cd /x && grep -rn foo src | hea', "$ grep -rn foo src | hea\u2026"],
    ["bash cut inside escape", "bash", '{"command":"echo \\', "$ echo\u2026"],
    ["bash cut inside unicode escape", "bash", '{"command":"echo \\u00', "$ echo\u2026"],
    ["bash cut with escaped newline", "bash", '{"command":"echo a\\necho b', "$ echo a \u23ce echo b\u2026"],
    ["read plain", "read", args({ path: "/home/u/proj/src/a.ts" }), "src/a.ts"],
    ["read offset+limit", "read", args({ path: "src/a.ts", offset: 10, limit: 20 }), "src/a.ts:10-29"],
    ["read offset only", "read", args({ path: "src/a.ts", offset: 10 }), "src/a.ts:10-"],
    ["read limit only", "read", args({ path: "src/a.ts", limit: 50 }), "src/a.ts:1-50"],
    ["read file_path alias", "read", args({ file_path: "/home/u/notes.md" }), "~/notes.md"],
    ["read cut after path", "read", '{"path":"/home/u/proj/a.ts","offset":5,"limit":1', "a.ts:5-"],
    ["read cut path", "read", '{"path":"/home/u/proj/very/lo', "very/lo\u2026"],
    ["edit single", "edit", args({ path: "/home/u/proj/a.ts", oldText: "x", newText: "y" }), "a.ts"],
    ["edit one of edits", "edit", args({ path: "a.ts", edits: [{ oldText: "x", newText: "y" }] }), "a.ts"],
    ["edit multi", "edit", args({ path: "a.ts", edits: [{}, {}, {}] }), "a.ts (3 edits)"],
    ["edit cut", "edit", '{"path":"/home/u/proj/a.ts","edits":[{"oldText":"aaa', "a.ts"],
    ["write", "write", args({ path: "/etc/hosts", content: "x\ny" }), "/etc/hosts"],
    ["grep pattern", "grep", args({ pattern: "foo|bar" }), "/foo|bar/"],
    ["grep pattern+path", "grep", args({ pattern: "TODO", path: "/home/u/proj/src", glob: "*.ts" }), "/TODO/ src"],
    ["find pattern+path", "find", args({ pattern: "*.ts", path: "/home/u/other" }), "*.ts ~/other"],
    ["find path only", "find", args({ path: "/home/u/proj" }), "."],
    ["find pattern only", "find", args({ pattern: "*.md" }), "*.md"],
    ["ls path", "ls", args({ path: "/home/u" }), "~"],
    ["ls no path", "ls", args({}), "."],
    ["unknown 2 scalar args", "mcp_search", args({ query: "hello world", limit: 5, deep: true }), "query=hello world limit=5"],
    ["unknown skips non-scalars", "mcp", args({ obj: { a: 1 }, list: [1], flag: false }), "flag=false"],
    ["unknown long value", "mcp", args({ q: "x".repeat(60) }), `q=${"x".repeat(40)}\u2026`],
    ["unknown no args", "mcp", args({}), ""],
    ["unknown cut preview", "mcp", '{"path":"/home/u/proj/a","query":"abc', "path=/home/u/proj/a"],
    ["missing preview", "bash", undefined, ""],
    ["empty preview", "read", "", ""],
    ["garbage preview", "read", "not json at all", ""],
    ["garbage preview ls", "ls", "{{{", "."],
    ["non-object JSON", "bash", "[1,2]", ""],
    ["control chars stripped", "bash", args({ command: "echo \x1b[31mred\x1b[0m\x07\r\n\tdone" }), "$ echo red \u23ce done"],
    ["path control chars stripped", "read", args({ path: "a\x1b]0;x\x07b\nc.ts" }), "ab c.ts"],
    ["path outside cwd/home kept", "read", args({ path: "/var/log/x" }), "/var/log/x"],
    ["cwd prefix not a dir boundary", "read", args({ path: "/home/u/project2/a" }), "~/project2/a"],
  ];
  for (const [title, name, preview, expected] of cases) {
    it(title, () => {
      const out = toolLabel(name, preview, opts);
      assert.equal(out, expected);
      assert.ok(!out.includes("\n"));
    });
  }

  it("works without opts and with trailing slashes in opts", () => {
    assert.equal(toolLabel("read", args({ path: "/home/u/proj/a" })), "/home/u/proj/a");
    assert.equal(toolLabel("read", args({ path: "/home/u/proj/a" }), { cwd: "/home/u/proj/" }), "a");
    assert.equal(toolLabel("read", args({ path: "/home/u/x" }), { home: "/home/u/" }), "~/x");
  });

  it("never throws on hostile input", () => {
    assert.equal(toolLabel(undefined as never, args({ a: 1 })), "a=1");
    assert.equal(toolLabel("bash", 42 as never), "");
    assert.equal(toolLabel("read", args({ path: 7 })), "");
    assert.equal(toolLabel("read", args({ path: "a" }), null as never), "a");
  });
});

describe("buildSteps", () => {
  it("emits narration before the calls it announces", () => {
    const out = steps([assistant([call("bash", args({ command: "ls" })), call("read", args({ path: "a" }))], "Let me look", 12)]);
    assert.deepEqual(out, [
      { kind: "narration", text: "Let me look", thinkingChars: 12 },
      { kind: "call", name: "bash", label: "$ ls", state: "pending", thinkingChars: 0 },
      { kind: "call", name: "read", label: "a", state: "pending", thinkingChars: 0 },
    ]);
  });

  it("attaches thinkingChars to the first call when there is no narration", () => {
    const out = steps([assistant([call("ls"), call("ls")], "  ", 7)]);
    assert.deepEqual(
      out.map((s) => s.kind === "call" && s.thinkingChars),
      [7, 0],
    );
  });

  it("pairs results FIFO across events with several pending calls", () => {
    const out = steps([
      assistant([call("bash", args({ command: "a" })), call("bash", args({ command: "b" }))]),
      assistant([call("read", args({ path: "c" }))]),
      result("\n\n  first line  \nsecond", false, 2048),
      result("boom", true, 4),
      result("third"),
    ]);
    const calls = out.filter((s) => s.kind === "call");
    assert.deepEqual(
      calls.map((s) => [s.label, s.state, s.resultLine, s.resultSize]),
      [
        ["$ a", "ok", "first line", 2048],
        ["$ b", "error", "boom", 4],
        ["c", "ok", "third", 3],
      ],
    );
  });

  it("ignores orphan results and leaves uncompleted calls pending", () => {
    const out = steps([result("orphan"), assistant([call("bash", args({ command: "x" })), call("bash", args({ command: "y" }))]), result("done")]);
    assert.deepEqual(
      out.map((s) => s.kind === "call" && [s.state, s.resultLine]),
      [
        ["ok", "done"],
        ["pending", undefined],
      ],
    );
  });

  it("omits resultLine for blank text and resultSize when invalid", () => {
    const [step] = steps([assistant([call("ls")]), result(" \n ", false, -1)]);
    assert.deepEqual(step, { kind: "call", name: "ls", label: "", state: "ok", thinkingChars: 0 });
    const [step2] = steps([assistant([call("ls")]), result("x", false, 1.5)]);
    assert.equal(step2.kind === "call" && step2.resultSize, undefined);
  });

  it("sanitizes result lines", () => {
    const [step] = steps([assistant([call("ls")]), result("\x1b[1mbold\x1b[0m\r\n")]);
    assert.equal(step.kind === "call" && step.resultLine, "bold");
  });

  it("drops empty assistant events, thinking-only ones included", () => {
    assert.deepEqual(steps([assistant([], ""), assistant([], "  \n", 500)]), []);
  });

  it("keeps user steps (sanitized) in order", () => {
    const out = steps([user("do \x1b[31mit\x1b[0m\nplease"), assistant([], "ok")]);
    assert.deepEqual(out, [
      { kind: "user", text: "do it\nplease" },
      { kind: "narration", text: "ok", thinkingChars: 0 },
    ]);
  });

  it("carries a positive integer truncatedChars onto narration only", () => {
    const cut = (truncatedChars: unknown) => ({ ...assistant([], "long"), truncatedChars });
    assert.deepEqual(steps([cut(120)]), [{ kind: "narration", text: "long", thinkingChars: 0, truncatedChars: 120 }]);
    for (const bad of [0, -3, 1.5, Number.NaN, "9", undefined]) assert.equal("truncatedChars" in steps([cut(bad)])[0], false, String(bad));
  });

  it("passes cwd/home to labels", () => {
    const [step] = steps([assistant([call("read", args({ path: "/r/p/a.ts" }))])], { cwd: "/r/p" });
    assert.equal(step.kind === "call" && step.label, "a.ts");
  });

  it("tolerates malformed events", () => {
    const out = steps([
      null,
      42,
      "x",
      [],
      { role: "system", text: "?" },
      { role: "assistant", text: 5, toolCalls: "nope", thinkingChars: -3 },
      { role: "assistant", toolCalls: [null, { name: 7 }, { name: "\x1b[31mbash\x1b[0m", argsPreview: 9 }] },
      { role: "toolResult" },
      { role: "user" },
    ]);
    assert.deepEqual(out, [
      { kind: "call", name: "unknown", label: "", state: "ok", thinkingChars: 0 },
      { kind: "call", name: "unknown", label: "", state: "pending", thinkingChars: 0 },
      { kind: "call", name: "bash", label: "", state: "pending", thinkingChars: 0 },
      { kind: "user", text: "" },
    ]);
  });

  it("returns [] for empty or non-array input", () => {
    assert.deepEqual(steps([]), []);
    assert.deepEqual(steps(undefined), []);
    assert.deepEqual(steps({ events: [] }), []);
  });
});

describe("formatBytes", () => {
  it("formats sizes", () => {
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(1023), "1023 B");
    assert.equal(formatBytes(1024), "1.0 KB");
    assert.equal(formatBytes(4915), "4.8 KB");
    assert.equal(formatBytes(1.2 * 1024 * 1024), "1.2 MB");
    assert.equal(formatBytes(1024 * 1024 - 1), "1.0 MB");
    assert.equal(formatBytes(3 * 1024 ** 3), "3.0 GB");
  });

  it("returns ? for invalid input", () => {
    for (const v of [-1, NaN, Infinity, "12", undefined, null, {}]) assert.equal(formatBytes(v), "?");
  });
});

describe("buildSteps: id pairing and durations", () => {
  const idCall = (name: string, id: unknown) => ({ name, argsPreview: args({ command: name }), id });
  const at = <T extends object>(event: T, ms: unknown) => ({ ...event, at: ms });
  const res = (text: string, toolCallId?: unknown, ms?: unknown) => ({ ...result(text), ...(toolCallId === undefined ? {} : { toolCallId }), ...(ms === undefined ? {} : { at: ms }) });
  const calls = (out: ReturnType<typeof steps>) => out.flatMap((s) => (s.kind === "call" ? [s] : []));

  it("pairs results with their call by id, regardless of order", () => {
    const out = calls(steps([assistant([idCall("a", "t1"), idCall("b", "t2"), idCall("c", "t3")]), res("for c", "t3"), res("for a", "t1")]));
    assert.deepEqual(
      out.map((s) => [s.name, s.state, s.resultLine]),
      [
        ["a", "ok", "for a"],
        ["b", "pending", undefined],
        ["c", "ok", "for c"],
      ],
    );
  });

  it("falls back to FIFO for results without an id or with an unknown or malformed id", () => {
    for (const toolCallId of [undefined, "nope", 7, ""]) {
      const out = calls(steps([assistant([idCall("a", "t1"), idCall("b", "t2")]), res("r", toolCallId)]));
      assert.deepEqual(out.map((s) => s.state), ["ok", "pending"], String(toolCallId));
    }
  });

  it("an already-completed id falls back to the oldest pending call", () => {
    const out = calls(steps([assistant([idCall("a", "t1"), idCall("b", "t2")]), res("one", "t1"), res("two", "t1")]));
    assert.deepEqual(out.map((s) => s.resultLine), ["one", "two"]);
  });

  it("mixes calls with and without ids", () => {
    const out = calls(steps([assistant([idCall("a", undefined), idCall("b", "t2"), idCall("c", 42)]), res("for b", "t2"), res("fifo 1"), res("fifo 2")]));
    assert.deepEqual(
      out.map((s) => [s.name, s.resultLine]),
      [
        ["a", "fifo 1"],
        ["b", "for b"],
        ["c", "fifo 2"],
      ],
    );
  });

  it("durations: result at minus call start; startedAt is the assistant event's at", () => {
    const out = calls(steps([at(assistant([idCall("a", "t1")]), 1000), res("r", "t1", 5200)]));
    assert.equal(out[0].startedAt, 1000);
    assert.equal(out[0].durationMs, 4200);
  });

  it("durations: each call takes the child's own durationMs, even when one batch's results arrive together", () => {
    const own = (text: string, id: string, ms: number, durationMs: unknown) => ({ ...res(text, id, ms), durationMs });
    const out = calls(
      steps([at(assistant([idCall("a", "t1"), idCall("b", "t2"), idCall("c", "t3")]), 1000), own("ra", "t1", 31000, 400), own("rb", "t2", 31000, 30000), own("rc", "t3", 31000, 900)]),
    );
    assert.deepEqual(out.map((s) => s.durationMs), [400, 30000, 900]);
    assert.deepEqual(out.map((s) => s.startedAt), [1000, 1000, 1000]);
    const noAt = calls(steps([assistant([idCall("a", "t1")]), { ...res("r", "t1"), durationMs: 250 }]));
    assert.equal(noAt[0].durationMs, 250);
  });

  it("durations: an invalid durationMs falls back to the sequential at estimate", () => {
    for (const bad of [Number.NaN, -5, "400", 1.5, null]) {
      const out = calls(steps([at(assistant([idCall("a", "t1"), idCall("b", "t2")]), 1000), { ...res("ra", "t1", 3000), durationMs: bad }, { ...res("rb", "t2", 3500), durationMs: bad }]));
      assert.deepEqual(out.map((s) => s.durationMs), [2000, 500], String(bad));
    }
  });

  it("durations (fallback without durationMs): calls of one assistant message run one after another", () => {
    const out = calls(
      steps([at(assistant([idCall("a", "t1"), idCall("b", "t2")]), 1000), res("ra", "t1", 3000), res("rb", "t2", 3500), at(assistant([idCall("c", "t3")]), 4000), res("rc", "t3", 4100)]),
    );
    assert.deepEqual(out.map((s) => s.durationMs), [2000, 500, 100]);
  });

  it("durations: an earlier batch's result does not shorten another batch's call; negative gaps clamp to 0", () => {
    const out = calls(steps([at(assistant([idCall("a", "t1")]), 1000), at(assistant([idCall("b", "t2")]), 2000), res("ra", "t1", 3000), res("rb", "t2", 3100), at(assistant([idCall("c", "t3")]), 5000), res("rc", "t3", 4000)]));
    assert.deepEqual(out.map((s) => s.durationMs), [2000, 1100, 0]);
  });

  it("durations are omitted when any needed at is missing or non-finite", () => {
    const noCallAt = calls(steps([assistant([idCall("a", "t1")]), res("r", "t1", 500)]));
    assert.equal("durationMs" in noCallAt[0], false);
    assert.equal("startedAt" in noCallAt[0], false);
    const badResultAt = calls(steps([at(assistant([idCall("a", "t1")]), 0), res("r", "t1", Number.NaN)]));
    assert.equal("durationMs" in badResultAt[0], false);
    assert.equal(badResultAt[0].startedAt, 0);
    const badCallAt = calls(steps([at(assistant([idCall("a", "t1")]), "10"), res("r", "t1", 500)]));
    assert.equal("startedAt" in badCallAt[0], false);
    // The second call's start is the first result's at, which is missing.
    const batch = calls(steps([at(assistant([idCall("a", "t1"), idCall("b", "t2")]), 0), res("ra", "t1"), res("rb", "t2", 900)]));
    assert.deepEqual(batch.map((s) => s.durationMs), [undefined, undefined]);
  });

  it("old-shape events (no at, no ids) build exactly the same steps as before", () => {
    const out = steps([assistant([call("bash", args({ command: "a" })), call("bash", args({ command: "b" }))]), result("x")]);
    assert.deepEqual(out, [
      { kind: "call", name: "bash", label: "$ a", state: "ok", resultLine: "x", resultSize: 3, thinkingChars: 0 },
      { kind: "call", name: "bash", label: "$ b", state: "pending", thinkingChars: 0 },
    ]);
  });
});

describe("formatDuration", () => {
  it("formats durations", () => {
    const cases: [number, string][] = [
      [0, "0.0s"],
      [99, "0.0s"],
      [100, "0.1s"],
      [4200, "4.2s"],
      [9999, "9.9s"],
      [10_000, "10s"],
      [42_900, "42s"],
      [59_999, "59s"],
      [60_000, "1m00s"],
      [65_000, "1m05s"],
      [3_599_999, "59m59s"],
      [3_600_000, "1h00m"],
      [3_720_000, "1h02m"],
      [90_000_000, "25h00m"],
    ];
    for (const [ms, expected] of cases) assert.equal(formatDuration(ms), expected, String(ms));
  });

  it("returns ? for invalid input", () => {
    for (const v of [-1, NaN, Infinity, "12", undefined, null, {}]) assert.equal(formatDuration(v), "?");
  });
});
