import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { register } from "node:module";

// See render.test.ts: clear an ambient child marker so the tool registers in tests.
delete process.env.SMART_DISPATCH_CHILD;
register(new URL("./stubs-loader.mjs", import.meta.url));
const { rendered } = await import("./stubs/render-helpers.mjs");
const { default: registerExtension, getJobRegistry } = await import("../src/index.ts");

function makeChild(text: string) {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const outHandlers: ((d: Buffer) => void)[] = [];
  const errHandlers: ((d: Buffer) => void)[] = [];
  const child = {
    pid: 424242,
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdout: {
      on: (_e: string, cb: (d: Buffer) => void) => {
        outHandlers.push(cb);
      },
    },
    stderr: {
      on: (_e: string, cb: (d: Buffer) => void) => {
        errHandlers.push(cb);
      },
    },
    on: (event: string, cb: (...a: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
    },
    kill: (_sig: string) => true,
    emit: (event: string, ...args: unknown[]) => {
      for (const cb of handlers.get(event) ?? []) cb(...args);
    },
  };
  const line = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } },
      stopReason: "stop",
    },
  });
  setTimeout(() => {
    for (const cb of outHandlers) cb(Buffer.from(`${line}\n`));
    child.exitCode = 0;
    child.emit("close", 0, null);
  }, 5);
  return child;
}

function makeMultiChild(lines: string[]) {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const outHandlers: ((d: Buffer) => void)[] = [];
  const errHandlers: ((d: Buffer) => void)[] = [];
  const child = {
    pid: 424242,
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdout: { on: (_e: string, cb: (d: Buffer) => void) => { outHandlers.push(cb); } },
    stderr: { on: (_e: string, cb: (d: Buffer) => void) => { errHandlers.push(cb); } },
    on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, [...(handlers.get(event) ?? []), cb]); },
    kill: (_sig: string) => true,
    emit: (event: string, ...args: unknown[]) => { for (const cb of handlers.get(event) ?? []) cb(...args); },
  };
  setTimeout(() => {
    for (const line of lines) for (const cb of outHandlers) cb(Buffer.from(`${line}\n`));
    child.exitCode = 0;
    child.emit("close", 0, null);
  }, 5);
  return child;
}

// Delivers raw stdout chunks verbatim (no newline appended), then closes cleanly.
function makeRawChild(chunks: string[]) {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const outHandlers: ((d: Buffer) => void)[] = [];
  const child = {
    pid: 424242,
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdout: { on: (_e: string, cb: (d: Buffer) => void) => { outHandlers.push(cb); } },
    stderr: { on: (_e: string, _cb: (d: Buffer) => void) => {} },
    on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, [...(handlers.get(event) ?? []), cb]); },
    kill: (_sig: string) => true,
  };
  setTimeout(() => {
    for (const chunk of chunks) for (const cb of outHandlers) cb(Buffer.from(chunk));
    child.exitCode = 0;
    for (const cb of handlers.get("close") ?? []) cb(0, null);
  }, 5);
  return child;
}

function makePi(flagPath: string) {
  let tool: any;
  const handlers = new Map<string, ((...a: any[]) => unknown)[]>();
  const commands = new Map<string, any>();
  const shortcuts = new Map<string, any>();
  const pi: any = {
    registerFlag: () => {},
    on: (event: string, handler: (...a: any[]) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    registerCommand: (name: string, def: any) => {
      commands.set(name, def);
    },
    registerShortcut: (key: string, def: any) => {
      shortcuts.set(key, def);
    },
    registerTool: (def: any) => {
      tool = def;
    },
    getFlag: (name: string) => (name === "smart-dispatch-config" ? flagPath : undefined),
    getSettings: () => ({}),
  };
  return { pi, getTool: () => tool, handlers, commands, shortcuts };
}

function makeRegistry() {
  return {
    find: (provider: string, id: string) =>
      provider === "openrouter" && ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5"].includes(id) ? { provider, id } : undefined,
    getAll: () => [
      { provider: "openrouter", id: "anthropic/claude-sonnet-5" },
      { provider: "openrouter", id: "anthropic/claude-opus-5" },
    ],
  };
}

const OPUS = "openrouter/anthropic/claude-opus-5";
const SONNET = "openrouter/anthropic/claude-sonnet-5";

/** find/easy → sonnet/low, review/hard → opus/high; every other cell is unconfigured (Pi default). */
const DEFAULT_ACTIONS = {
  find: { easy: { model: SONNET, reasoning: "low" } },
  review: { hard: { model: OPUS, reasoning: "high" } },
};

/** `extra` keys are merged over the base config; a key set to `undefined` is dropped by JSON.stringify. */
function writeConfig(extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-dispatch-test-"));
  const file = path.join(dir, "smart-dispatch.json");
  fs.writeFileSync(file, JSON.stringify({ actions: DEFAULT_ACTIONS, ...extra }));
  return { dir, file };
}

const REVIEW_HARD = { task: "do the thing", action: "review", difficulty: "hard" };

async function runOnce(params: Record<string, unknown>, childText: string, childLines?: string[], configExtra: Record<string, unknown> = {}, rawChunks?: string[]) {
  const { dir, file } = writeConfig(configExtra);
  const calls: { command: string; args: string[]; opts: any }[] = [];
  const spawnImpl = (command: string, args: string[], opts: any) => {
    calls.push({ command, args, opts });
    return rawChunks ? makeRawChild(rawChunks) : childLines ? makeMultiChild(childLines) : makeChild(childText);
  };
  const { pi, getTool } = makePi(file);
  registerExtension(pi, { spawnImpl, invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir, configDirName: ".pi" });
  const tool = getTool();
  assert.ok(tool, "tool must be registered");
  const notifications: string[] = [];
  const updates: unknown[] = [];
  let buildContextEntriesCalls = 0;
  const ctx: any = {
    cwd: dir,
    isProjectTrusted: () => true,
    modelRegistry: makeRegistry(),
    sessionManager: {
      buildContextEntries: () => {
        buildContextEntriesCalls++;
        return [
          { type: "message", message: { role: "user", content: [{ type: "text", text: "parent context phrase" }] } },
        ];
      },
    },
    model: { provider: "openrouter", id: "anthropic/claude-sonnet-5" },
    thinkingLevel: "medium",
    ui: { notify: (msg: string) => notifications.push(msg) },
  };
  const result = await tool.execute("call-1", params, undefined, (u: unknown) => updates.push(u), ctx);
  return { result, calls, notifications, updates, tool, buildContextEntriesCalls: () => buildContextEntriesCalls };
}

function msgEnd(message: unknown) {
  return JSON.stringify({ type: "message_end", message });
}

describe("registered smart_dispatch tool (integration)", () => {
  it("configured cell: child argv carries the cell model/thinking and the prompt is the task only", async () => {
    const { result, calls, buildContextEntriesCalls } = await runOnce(REVIEW_HARD, "review done");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.SMART_DISPATCH_CHILD, "1");
    const args = calls[0].args;
    assert.equal(args[args.indexOf("--model") + 1], OPUS);
    assert.equal(args[args.indexOf("--thinking") + 1], "high");
    assert.equal(args[args.length - 1], "do the thing");
    const sysIdx = args.indexOf("--system-prompt");
    assert.ok(sysIdx >= 0, "child argv must contain --system-prompt");
    assert.ok(sysIdx < args.length - 1, "--system-prompt must precede the positional task");
    assert.ok(!args.join(" ").includes("parent context phrase"));
    assert.equal(result.details.workerPromptSource, "default");
    const promptFile = args[sysIdx + 1];
    assert.equal(fs.existsSync(promptFile), false, "temp worker prompt file must be removed after the dispatch");
    assert.equal(fs.existsSync(path.dirname(promptFile)), false);
    const content = (result.content as { text: string }[])[0].text;
    assert.ok(content.includes("review done"));
    assert.equal(result.details.isError, false);
    assert.equal(result.details.model, OPUS);
    assert.equal(result.details.thinkingLevel, "high");
    assert.equal(buildContextEntriesCalls(), 0);
    assert.equal(result.details.source, "config");
    assert.equal(result.details.action, "review");
    assert.equal(result.details.difficulty, "hard");
  });

  it("fresh context: child prompt is exactly the task even with session history present", async () => {
    const { result, calls, buildContextEntriesCalls } = await runOnce({ task: "do the thing", action: "find", difficulty: "easy" }, "impl done");
    assert.equal(calls.length, 1);
    const args = calls[0].args;
    assert.equal(args[args.indexOf("--model") + 1], SONNET);
    assert.equal(args[args.indexOf("--thinking") + 1], "low");
    assert.equal(args[args.length - 1], "do the thing");
    assert.ok(!args.join(" ").includes("parent context phrase"));
    assert.equal(buildContextEntriesCalls(), 0);
    assert.equal(result.details.isError, false);
    assert.ok(((result.content as { text: string }[])[0].text.includes("impl done")));
  });

  it("transcript on final details only, content byte-identical to pre-change final-text fixture", async () => {
    const lines = [
      msgEnd({ role: "user", content: [{ type: "text", text: "do the thing" }] }),
      msgEnd({ role: "assistant", content: [{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text: "working" }, { type: "toolCall", name: "read", arguments: { path: "a.txt" } }], usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }, stopReason: "stop" }),
      msgEnd({ role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: "file contents" }] }),
      msgEnd({ role: "assistant", content: [{ type: "text", text: "review done" }], usage: { input: 5, output: 6, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } }, stopReason: "stop" }),
    ];
    const { result, updates } = await runOnce(REVIEW_HARD, "", lines);
    const content = (result.content as { text: string }[])[0].text;
    assert.equal(content, "review done");
    const transcript = result.details.transcript;
    assert.ok(transcript, "final details must carry transcript");
    assert.equal(transcript.v, 1);
    assert.deepEqual(transcript.events.map((e: any) => e.role), ["user", "assistant", "toolResult", "assistant"]);
    assert.equal(transcript.events[3].text, "review done");
    assert.ok(!JSON.stringify(transcript).includes("hidden reasoning"));
    assert.ok(updates.length > 0, "expected partial updates");
    for (const u of updates as any[]) {
      assert.equal(u.details.transcript, undefined, "partials must not carry transcript");
    }
  });

  it("tail mode: every partial carries activity (no legacy interleaving) and final details carry toolCallCount", async () => {
    const lines = [
      msgEnd({ role: "user", content: [{ type: "text", text: "do the thing" }] }),
      msgEnd({ role: "assistant", content: [{ type: "thinking", thinking: "hidden reasoning" }, { type: "text", text: "working" }, { type: "toolCall", name: "read", arguments: { path: "a.txt" } }, { type: "toolCall", name: "bash", arguments: { cmd: "ls" } }], usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }, stopReason: "stop" }),
      msgEnd({ role: "toolResult", toolName: "read", isError: false, content: [{ type: "text", text: "file contents" }] }),
      msgEnd({ role: "assistant", content: [{ type: "text", text: "review done" }], usage: { input: 5, output: 6, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } }, stopReason: "stop" }),
    ];
    const { result, updates } = await runOnce(REVIEW_HARD, "", lines);
    assert.ok(updates.length >= 1, "expected at least one partial update");
    for (const u of updates as any[]) {
      assert.ok(u.details.activity, `every tail partial must carry activity, got details: ${JSON.stringify(u.details)}`);
      assert.equal(u.details.transcript, undefined);
      assert.ok(!JSON.stringify(u.details).includes("hidden reasoning"));
    }
    assert.equal(result.details.toolCallCount, 2);
    assert.equal(result.content[0].text, "review done");
  });

  it("off mode: partials are legacy-only (no activity)", async () => {
    const lines = [
      msgEnd({ role: "assistant", content: [{ type: "text", text: "working" }], usage: { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }, stopReason: "stop" }),
      msgEnd({ role: "assistant", content: [{ type: "text", text: "review done" }], usage: { input: 5, output: 6, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } }, stopReason: "stop" }),
    ];
    const { result, updates } = await runOnce(REVIEW_HARD, "", lines, { progress: { mode: "off" } });
    assert.ok(updates.length >= 1, "expected legacy partial updates in off mode");
    for (const u of updates as any[]) {
      assert.equal(u.details.activity, undefined, `off partials must not carry activity: ${JSON.stringify(u.details)}`);
    }
    assert.equal(result.content[0].text, "review done");
  });

  it("flags a clean exit whose last stopReason is toolUse or length as incomplete (not an error)", async () => {
    for (const stopReason of ["toolUse", "length"]) {
      const lines = [msgEnd({ role: "assistant", content: [{ type: "text", text: "partial thought" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason })];
      const { result } = await runOnce(REVIEW_HARD, "", lines);
      assert.equal(result.details.isError, false, stopReason);
      assert.equal(result.details.incomplete, true, stopReason);
      assert.equal(result.details.stopReason, stopReason);
      const text = result.content[0].text as string;
      assert.ok(text.startsWith("partial thought"), text);
      assert.ok(text.includes(`stopReason "${stopReason}"`), text);
      assert.ok(result.details.notes.some((n: string) => n.startsWith("INCOMPLETE:")));
    }
  });

  it("does not flag a normal stop as incomplete", async () => {
    const { result } = await runOnce(REVIEW_HARD, "all good");
    assert.equal(result.details.incomplete, undefined);
    assert.equal(result.content[0].text, "all good");
  });

  it("flags dropped oversized stdout lines so a stale intermediate text is not reported as plain success", async () => {
    const intermediate = msgEnd({ role: "assistant", content: [{ type: "text", text: "intermediate" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" });
    const { PARTIAL_LINE_CAP } = await import("../src/dispatch.ts");
    const { result } = await runOnce(REVIEW_HARD, "", undefined, {}, [
      `${intermediate}\n`,
      "x".repeat(PARTIAL_LINE_CAP + 10),
      "\n",
    ]);
    assert.equal(result.details.isError, false);
    assert.equal(result.details.incomplete, true);
    assert.equal(result.details.droppedLines, 1);
    const text = result.content[0].text as string;
    assert.ok(text.startsWith("intermediate"), text);
    assert.ok(text.includes("1 oversized worker output line(s) were discarded"), text);
  });

  it("child processes do not re-register smart_dispatch", () => {
    const { file, dir } = writeConfig();
    const { pi, getTool } = makePi(file);
    const prev = process.env.SMART_DISPATCH_CHILD;
    process.env.SMART_DISPATCH_CHILD = "1";
    try {
      const spawnImpl = () => makeChild("unused");
      registerExtension(pi, { spawnImpl, invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir });
      assert.equal(getTool(), undefined);
    } finally {
      if (prev === undefined) delete process.env.SMART_DISPATCH_CHILD;
      else process.env.SMART_DISPATCH_CHILD = prev;
    }
  });
});

/** Run execute() with arbitrary params against a config; captures argv, details and notify levels. */
async function runParams(params: Record<string, unknown>, configExtra: Record<string, unknown> = {}, registry: any = makeRegistry()) {
  const { dir, file } = writeConfig(configExtra);
  const calls: { args: string[]; opts: any }[] = [];
  const spawnImpl = (_command: string, args: string[], opts: any) => {
    calls.push({ args, opts });
    return makeChild("done");
  };
  const { pi, getTool } = makePi(file);
  registerExtension(pi, { spawnImpl, invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir, configDirName: ".pi" });
  const notes: { msg: string; level?: string }[] = [];
  const ctx: any = {
    cwd: dir,
    isProjectTrusted: () => true,
    modelRegistry: registry,
    model: { provider: "openrouter", id: "anthropic/claude-sonnet-5" },
    thinkingLevel: "medium",
    ui: { notify: (msg: string, level?: string) => notes.push({ msg, level }) },
  };
  const result = await getTool().execute("call-1", params, undefined, undefined, ctx);
  const argv = calls[0]?.args;
  return { result, calls, argv, prompt: argv?.[argv.length - 1], notes };
}

const argOf = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];

describe("smart_dispatch execute(): action + difficulty routing at the index layer", () => {
  it("a configured cell passes --model/--thinking from the config", async () => {
    const r = await runParams({ task: "find it", action: "find", difficulty: "easy" });
    assert.equal(r.result.details.isError, false);
    assert.equal(r.result.details.source, "config");
    assert.equal(argOf(r.argv, "--model"), SONNET);
    assert.equal(argOf(r.argv, "--thinking"), "low");
    assert.equal(r.prompt, "find it");
  });

  it("an unconfigured cell spawns without --model/--thinking and reports source pi-default", async () => {
    const r = await runParams({ task: "debug it", action: "debug", difficulty: "medium" });
    assert.equal(r.result.details.isError, false);
    assert.equal(r.calls.length, 1);
    assert.ok(!r.argv.includes("--model"), r.argv.join(" "));
    assert.ok(!r.argv.includes("--thinking"), r.argv.join(" "));
    assert.equal(r.result.details.source, "pi-default");
    assert.equal(r.result.details.model, undefined);
    assert.equal(r.result.details.thinkingLevel, undefined);
    assert.equal(r.result.details.action, "debug");
    assert.equal(r.result.details.difficulty, "medium");
    assert.ok(r.result.details.notes.some((n: string) => n.includes("Pi default")), JSON.stringify(r.result.details.notes));
    assert.ok(r.notes.every((n) => n.level === "info"), JSON.stringify(r.notes));
  });

  it("a config without actions routes every call to the Pi default model", async () => {
    const r = await runParams({ task: "x", action: "find", difficulty: "easy" }, { actions: undefined });
    assert.equal(r.result.details.isError, false);
    assert.equal(r.result.details.source, "pi-default");
    assert.ok(!r.argv.includes("--model") && !r.argv.includes("--thinking"));
  });

  it("missing or invalid action/difficulty is an error naming the param and valid values, with no spawn", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ task: "x", difficulty: "easy" }, /missing action \(valid: find\|search\|implement\|debug\|plan\|specify\|design\|review\|audit\|report\)/],
      [{ task: "x", action: "nope", difficulty: "easy" }, /unknown action "nope" \(valid: find\|/],
      [{ task: "x", action: 7, difficulty: "easy" }, /unknown action 7 \(valid: find\|/],
      [{ task: "x", action: "find" }, /missing difficulty \(valid: easy\|medium\|hard\)/],
      [{ task: "x", action: "find", difficulty: "trivial" }, /unknown difficulty "trivial" \(valid: easy\|medium\|hard\)/],
    ];
    for (const [params, re] of cases) {
      const r = await runParams(params);
      assert.equal(r.result.details.isError, true, JSON.stringify(params));
      assert.match(r.result.content[0].text, re, JSON.stringify(params));
      assert.equal(r.calls.length, 0, JSON.stringify(params));
    }
  });

  it("a cell whose model does not resolve is a loud error without spawning (no fallback)", async () => {
    const r = await runParams({ task: "x", action: "find", difficulty: "easy" }, {}, { find: () => undefined, getAll: () => [] });
    assert.equal(r.result.details.isError, true);
    assert.equal(r.result.details.source, "config");
    assert.match(r.result.content[0].text, /actions\.find\.easy\.model/);
    assert.equal(r.calls.length, 0);
    assert.ok(r.notes.every((n) => n.level === "error"), JSON.stringify(r.notes));
  });

  it("a config with removed fields (models/decision/default) yields an error result and no spawn", async () => {
    for (const removed of [{ models: {} }, { decision: "p/m" }, { default: { model: "p/m", reasoning: "low" } }]) {
      const r = await runParams({ task: "x", action: "find", difficulty: "easy" }, removed);
      assert.equal(r.result.details.isError, true, JSON.stringify(removed));
      assert.match(r.result.content[0].text, /removed/, JSON.stringify(removed));
      assert.equal(r.calls.length, 0);
    }
  });

  it("model param overrides the cell: configured model, unset thinking, info-level note, task untouched", async () => {
    const r = await runParams({ task: "do the thing", action: "find", difficulty: "easy", model: "claude-opus-5" });
    assert.equal(r.result.details.isError, false);
    assert.equal(r.result.details.source, "override");
    assert.equal(argOf(r.argv, "--model"), OPUS);
    assert.ok(!r.argv.includes("--thinking"), "thinking only comes from `reasoning` on an override");
    assert.equal(r.prompt, "do the thing");
    assert.ok(r.notes.length > 0 && r.notes.every((n) => n.level === "info"), JSON.stringify(r.notes));
  });

  it("model + reasoning (padded, uppercase) is normalized; a blank model is no override", async () => {
    const picked = await runParams({ task: "@sonnet leave this", action: "find", difficulty: "easy", model: "claude-opus-5", reasoning: " LOW " });
    assert.equal(picked.result.details.isError, false);
    assert.equal(argOf(picked.argv, "--model"), OPUS);
    assert.equal(argOf(picked.argv, "--thinking"), "low");
    assert.equal(picked.prompt, "\n@sonnet leave this", "the task is never rewritten; prompt is newline-prefixed so pi does not read it as a file");
    const blank = await runParams({ task: "x", action: "find", difficulty: "easy", model: "  ", reasoning: " " });
    assert.equal(blank.result.details.source, "config");
    assert.equal(argOf(blank.argv, "--model"), SONNET);
  });

  it("an invalid reasoning with a model override is a loud error; without a model it is ignored with a note", async () => {
    const bad = await runParams({ task: "x", action: "find", difficulty: "easy", model: "claude-opus-5", reasoning: "turbo" });
    assert.equal(bad.result.details.isError, true);
    assert.match(bad.result.content[0].text, /invalid reasoning "turbo"/);
    assert.equal(bad.calls.length, 0);
    const ignored = await runParams({ task: "x", action: "find", difficulty: "easy", reasoning: "turbo" });
    assert.equal(ignored.result.details.isError, false);
    assert.equal(argOf(ignored.argv, "--thinking"), "low");
    assert.ok(ignored.result.details.notes.some((n: string) => n.includes("ignored")));
  });

  it("prompts starting with @ or - are prefixed with a newline; others pass verbatim", async () => {
    for (const task of ["@src/file.ts needs a fix", "--version please", "-x flag"]) {
      const r = await runParams({ task, action: "find", difficulty: "easy" });
      assert.equal(r.prompt, `\n${task}`, task);
    }
    const plain = await runParams({ task: "plain task", action: "find", difficulty: "easy" });
    assert.equal(plain.prompt, "plain task");
  });

  it("@tokens (decorators, JSDoc) in the task never force a model: the cell routes and the task is verbatim", async () => {
    const task = "Add @Injectable to the class and a @param tag; use claude-opus-5 style";
    const r = await runParams({ task, action: "review", difficulty: "hard" });
    assert.equal(r.result.details.source, "config");
    assert.equal(argOf(r.argv, "--model"), OPUS);
    assert.equal(r.prompt, task);
    const other = await runParams({ task, action: "find", difficulty: "easy" });
    assert.equal(argOf(other.argv, "--model"), SONNET);
  });

  it("override failures surface as tool errors without spawning", async () => {
    const unknown = await runParams({ task: "do x", action: "find", difficulty: "easy", model: "nope" });
    assert.equal(unknown.result.details.isError, true);
    assert.equal(unknown.result.details.source, "override");
    assert.match(unknown.result.content[0].text, /unknown model "nope"/);
    assert.equal(unknown.calls.length, 0);
    assert.ok(unknown.notes.every((n) => n.level === "error"), JSON.stringify(unknown.notes));
  });

  it("renderCall reflects the routing of the last dispatch with the same task (model/thinking or pi default)", async () => {
    const { dir, file } = writeConfig();
    const { pi, getTool } = makePi(file);
    registerExtension(pi, { spawnImpl: () => makeChild("done"), invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir, configDirName: ".pi" });
    const tool = getTool();
    const ctx: any = { cwd: dir, isProjectTrusted: () => true, modelRegistry: makeRegistry(), ui: { notify: () => {} } };
    const theme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
    await tool.execute("1", { task: "routed task", action: "find", difficulty: "easy" }, undefined, undefined, ctx);
    assert.equal(rendered(tool.renderCall({ task: "routed task", action: "find", difficulty: "easy" }, theme, {})), `smart_dispatch find/easy · ${SONNET} low — routed task`);
    await tool.execute("2", { task: "default task", action: "debug", difficulty: "hard" }, undefined, undefined, ctx);
    assert.equal(rendered(tool.renderCall({ task: "default task", action: "debug", difficulty: "hard" }, theme, {})), "smart_dispatch debug/hard · pi default — default task");
  });

  it("a stale per-call timeoutMs is ignored: the call still dispatches", async () => {
    const r = await runParams({ task: "do x", action: "find", difficulty: "easy", timeoutMs: 1 });
    assert.equal(r.result.details.isError, false, r.result.content[0].text);
  });
});

describe("smart_dispatch /smart-dispatch command", () => {
  function setup(extra: Record<string, unknown> = {}) {
    const { dir, file } = writeConfig(extra);
    const { pi, commands } = makePi(file);
    registerExtension(pi, { agentDir: dir, configDirName: ".pi", spawnImpl: () => makeChild("x"), invocation: (a: string[]) => ({ command: "pi", args: a }) });
    const ctx: any = { cwd: dir, isProjectTrusted: () => true, ui: { notify: () => {} } };
    return { commands, ctx };
  }

  it("lists configured actions and one toolFilter status line", async () => {
    const t = setup();
    const shown: { msg: string; level: string }[] = [];
    await t.commands.get("smart-dispatch").handler("", { ...t.ctx, ui: { notify: (msg: string, level: string) => shown.push({ msg, level }) } });
    const text = shown[0].msg;
    assert.match(text, /^actions: find: easy; review: hard$/m);
    assert.ok(!/^(decision|default|models):/m.test(text), text);
    assert.equal(text.split("\n").filter((l) => l.startsWith("toolFilter:")).length, 1);
    assert.match(text, /toolFilter: enabled \(off for: edit, write\)/);
    const off = setup({ toolFilter: { enabled: false } });
    const shown2: { msg: string }[] = [];
    await off.commands.get("smart-dispatch").handler("", { ...off.ctx, ui: { notify: (msg: string) => shown2.push({ msg }) } });
    assert.match(shown2[0].msg, /toolFilter: disabled/);
  });
});

describe("SMART_DISPATCH_TIMING opt-in", () => {
  const lines = [
    msgEnd({ role: "user", content: [{ type: "text", text: "do the thing" }] }),
    JSON.stringify({ type: "message_update", message: { role: "assistant", content: [] } }),
    msgEnd({ role: "assistant", content: [{ type: "text", text: "all done" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" }),
  ];
  const withTiming = async <T>(value: string | undefined, fn: () => Promise<T>): Promise<T> => {
    const prev = process.env.SMART_DISPATCH_TIMING;
    if (value === undefined) delete process.env.SMART_DISPATCH_TIMING;
    else process.env.SMART_DISPATCH_TIMING = value;
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.SMART_DISPATCH_TIMING;
      else process.env.SMART_DISPATCH_TIMING = prev;
    }
  };

  it("appends a Timing summary (no task text) when enabled", async () => {
    const { result } = await withTiming("1", () => runOnce(REVIEW_HARD, "", lines));
    const text = result.content[0].text as string;
    assert.ok(text.startsWith("all done\n\nTiming: prep="), text);
    assert.ok(!/route=|classifier/.test(text), text);
    assert.match(text, /prep=\S+ boot\(spawn→first stdout\)=\S+ boot\(spawn→user msg\)=\S+ first-update=\S+ first-assistant=\S+ child\(spawn→close\)=\S+ total=\S+ source=config model=openrouter\/anthropic\/claude-opus-5 thinking=high/);
    assert.ok(!text.includes("do the thing"));
  });

  it("leaves the result text untouched when disabled", async () => {
    const { result } = await withTiming(undefined, () => runOnce(REVIEW_HARD, "", lines));
    assert.equal(result.content[0].text, "all done");
  });

  it("emits starting / thinking status updates in order (no routing status)", async () => {
    const { updates } = await withTiming(undefined, () => runOnce(REVIEW_HARD, "", lines));
    const texts = (updates as any[]).map((u) => u.content[0].text as string);
    assert.equal(texts[0], `starting review/hard on ${OPUS}/high…`);
    assert.ok(!texts.includes("routing…"));
    assert.ok(texts.indexOf("thinking…") > 0, texts.join(" | "));
    assert.equal(texts.filter((t) => t === "thinking…").length, 1);
  });

  it("status line says pi default for an unconfigured cell", async () => {
    const { updates } = await withTiming(undefined, () => runOnce({ task: "x", action: "debug", difficulty: "easy" }, "", lines));
    assert.equal((updates as any[])[0].content[0].text, "starting debug/easy on pi default/pi default…");
  });
});

describe("job registry wiring", () => {
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
  const assistant = (text: string, stopReason = "stop") => msgEnd({ role: "assistant", content: [{ type: "text", text }], usage, stopReason });

  it("records a finished job with log entries and full final text", async () => {
    getJobRegistry().clear();
    const { result } = await runOnce(REVIEW_HARD, "", [assistant("all good")]);
    const jobs = getJobRegistry().list();
    assert.equal(jobs.length, 1);
    const job = jobs[0];
    assert.equal(job.state, "done");
    assert.equal(job.finalText, "all good");
    assert.equal(job.toolCallId, "call-1");
    assert.equal(job.task, "do the thing");
    assert.equal(job.action, "review");
    assert.equal(job.model, OPUS);
    assert.equal(job.thinking, "high");
    assert.equal(job.details?.isError, false);
    assert.ok(job.log.entries().some((e) => e.kind === "assistant" && e.text.includes("all good")));
    assert.equal(result.content[0].text, "all good");
  });

  it("collapsed done view links the job's full log; renderCall names the routed model for the job's tool call", async () => {
    getJobRegistry().clear();
    const card = "**STATUS:** DONE \u2014 shipped it\n**Found:** the bug\n**Changed:** src/a.ts\n**Next:** review it";
    const { result, tool } = await runOnce(REVIEW_HARD, "", [assistant(card)]);
    const [job] = getJobRegistry().list();
    const theme: any = { fg: (_s: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };
    const collapsed = rendered(tool.renderResult(result, { expanded: false, isPartial: false }, theme, { keyHint: (_k: string, d: string) => `[${d}]`, toolCallId: "call-1" })).split("\n");
    assert.equal(collapsed[1], "  STATUS DONE \u2014 shipped it");
    assert.ok(collapsed.includes("  Changed src/a.ts"), collapsed.join("\n"));
    assert.equal(collapsed.at(-1), `[to expand] \u00b7 /dispatches ${job.id} for the full log`);
    assert.equal(rendered(tool.renderCall(REVIEW_HARD, theme, { toolCallId: "call-1" })), `smart_dispatch review/hard \u00b7 ${OPUS} high \u2014 do the thing`);
  });

  it("marks an error run failed", async () => {
    getJobRegistry().clear();
    await runOnce(REVIEW_HARD, "", [assistant("bad", "error")]);
    const [job] = getJobRegistry().list();
    assert.equal(job.state, "failed");
    assert.equal(job.isError, true);
  });

  it("marks an aborted run aborted", async () => {
    getJobRegistry().clear();
    const { dir, file } = writeConfig();
    const handlers: ((...a: unknown[]) => void)[] = [];
    const spawnImpl = () => ({
      pid: undefined,
      exitCode: null as number | null,
      signalCode: null as string | null,
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: (event: string, cb: (...a: unknown[]) => void) => {
        if (event === "close") handlers.push(cb);
      },
      kill: () => {
        setTimeout(() => handlers.forEach((cb) => cb(null, "SIGTERM")), 1);
        return true;
      },
    });
    const { pi, getTool } = makePi(file);
    registerExtension(pi, { spawnImpl: spawnImpl as never, invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir, configDirName: ".pi" });
    const ctx: any = { cwd: dir, isProjectTrusted: () => true, modelRegistry: makeRegistry(), ui: { notify: () => {} } };
    const ac = new AbortController();
    const p = getTool().execute("call-9", REVIEW_HARD, ac.signal, undefined, ctx);
    setTimeout(() => ac.abort(), 5);
    const result = await p;
    assert.equal(result.details.isError, true);
    const [job] = getJobRegistry().list();
    assert.equal(job.state, "aborted");
    assert.equal(job.toolCallId, "call-9");
  });
});

describe("dispatch browser wiring", () => {
  const setup = () => {
    const { dir, file } = writeConfig();
    const made = makePi(file);
    registerExtension(made.pi, { spawnImpl: (() => { throw new Error("no spawn"); }) as never, invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir, configDirName: ".pi" });
    return { ...made, dir };
  };
  const tuiCtx = (customImpl: (...a: any[]) => unknown) => {
    const calls: any[][] = [];
    const notes: string[] = [];
    const ctx: any = { mode: "tui", hasUI: true, ui: { notify: (m: string) => notes.push(m), custom: (...a: any[]) => (calls.push(a), customImpl(...a)) } };
    return { ctx, calls, notes };
  };

  it("registers /dispatches and ctrl+alt+d", () => {
    const { commands, shortcuts } = setup();
    assert.ok(commands.get("dispatches"));
    assert.ok(shortcuts.get("ctrl+alt+d"));
  });

  it("opens one floating overlay and ignores a second open while pending", async () => {
    const { commands, shortcuts } = setup();
    let resolve!: () => void;
    const { ctx, calls } = tuiCtx(() => new Promise<void>((r) => (resolve = r)));
    await commands.get("dispatches").handler("", ctx);
    await commands.get("dispatches").handler("", ctx);
    shortcuts.get("ctrl+alt+d").handler(ctx);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1].overlay, true);
    assert.equal(calls[0][1].overlayOptions.maxHeight, "90%");
    const comp = calls[0][0]({ requestRender: () => {}, terminal: { rows: 30, columns: 100 } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, {}, () => {});
    assert.equal(typeof comp.render, "function");
    assert.equal(typeof comp.handleInput, "function");
    assert.equal(typeof comp.dispose, "function");
    comp.dispose();
    resolve();
    await new Promise((r) => setTimeout(r, 1));
    await commands.get("dispatches").handler("", ctx);
    assert.equal(calls.length, 2);
    resolve();
  });

  it("falls back to notify without a TUI", async () => {
    const { commands } = setup();
    getJobRegistry().clear();
    getJobRegistry().start({ action: "find", difficulty: "easy", task: "first line\nsecond", cwd: "/tmp", model: "m/x" });
    const notes: string[] = [];
    await commands.get("dispatches").handler("", { mode: "print", hasUI: false, ui: { notify: (m: string) => notes.push(m) } });
    assert.equal(notes.length, 1);
    assert.match(notes[0], /sd-\d+ \[running\] find\/easy m\/x — first line/);
    assert.doesNotMatch(notes[0], /second/);
    getJobRegistry().clear();
  });

  it("registry.cancel aborts a running foreground dispatch", async () => {
    getJobRegistry().clear();
    const { dir, file } = writeConfig();
    const handlers: ((...a: unknown[]) => void)[] = [];
    const spawnImpl = () => ({
      pid: undefined, exitCode: null as number | null, signalCode: null as string | null,
      stdout: { on: () => {} }, stderr: { on: () => {} },
      on: (event: string, cb: (...a: unknown[]) => void) => { if (event === "close") handlers.push(cb); },
      kill: () => { setTimeout(() => handlers.forEach((cb) => cb(null, "SIGTERM")), 1); return true; },
    });
    const { pi, getTool } = makePi(file);
    registerExtension(pi, { spawnImpl: spawnImpl as never, invocation: (a: string[]) => ({ command: "pi", args: a }), agentDir: dir, configDirName: ".pi" });
    const ctx: any = { cwd: dir, isProjectTrusted: () => true, modelRegistry: makeRegistry(), ui: { notify: () => {} } };
    const p = getTool().execute("call-c", REVIEW_HARD, new AbortController().signal, undefined, ctx);
    await new Promise((r) => setTimeout(r, 5));
    const [job] = getJobRegistry().list();
    assert.equal(getJobRegistry().cancel(job.id), true);
    const result = await p;
    assert.equal(result.details.isError, true);
    assert.equal(job.state, "aborted");
    assert.equal(getJobRegistry().cancel(job.id), false);
  });
});
