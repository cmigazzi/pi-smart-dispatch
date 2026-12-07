import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { register } from "node:module";

// See render.test.ts: clear an ambient child marker so the tool registers in tests.
delete process.env.SMART_DISPATCH_CHILD;
register(new URL("./stubs-loader.mjs", import.meta.url));
const { default: registerExtension } = await import("../src/index.ts");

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

function makePi(flagPath: string) {
  let tool: any;
  const pi: any = {
    registerFlag: () => {},
    on: () => {},
    registerCommand: () => {},
    registerTool: (def: any) => {
      tool = def;
    },
    getFlag: (name: string) => (name === "smart-dispatch-config" ? flagPath : undefined),
    getSettings: () => ({}),
  };
  return { pi, getTool: () => tool };
}

function makeRegistry(winner: string) {
  return {
    find: (provider: string, id: string) =>
      provider === "openrouter" && ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5"].includes(id) ? { provider, id } : undefined,
    getAll: () => [
      { provider: "openrouter", id: "anthropic/claude-sonnet-5" },
      { provider: "openrouter", id: "anthropic/claude-opus-5" },
    ],
    findOfType: (type: string, provider: string, id: string) =>
      type === "classifier" && provider === "typesafe" && id === "jev-latest" ? { provider, id } : undefined,
    classify: async () => ({
      stopReason: "stop",
      answers: {
        route: {
          type: "choice",
          choice: winner,
          probabilities: winner === "opt0" ? { opt0: 0.9, opt1: 0.1 } : { opt0: 0.1, opt1: 0.9 },
          confidence: 0.9,
        },
      },
    }),
  };
}

function writeConfig(extra: Record<string, unknown> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-dispatch-test-"));
  const file = path.join(dir, "smart-dispatch.json");
  fs.writeFileSync(
    file,
    JSON.stringify({
      decision: "typesafe/jev-latest",
      models: {
        "openrouter/anthropic/claude-sonnet-5": [{ reasoning: "high", usage: ["implementation coding task"] }],
        "openrouter/anthropic/claude-opus-5": [{ reasoning: "high", usage: ["final code review"] }],
      },
      ...extra,
    }),
  );
  return { dir, file };
}

async function runOnce(winner: string, childText: string, childLines?: string[], configExtra: Record<string, unknown> = {}) {
  const { dir, file } = writeConfig(configExtra);
  const calls: { command: string; args: string[]; opts: any }[] = [];
  const spawnImpl = (command: string, args: string[], opts: any) => {
    calls.push({ command, args, opts });
    return childLines ? makeMultiChild(childLines) : makeChild(childText);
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
    modelRegistry: makeRegistry(winner),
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
  const result = await tool.execute("call-1", { task: "do the thing" }, undefined, (u: unknown) => updates.push(u), ctx);
  return { result, calls, notifications, updates, buildContextEntriesCalls: () => buildContextEntriesCalls };
}

function msgEnd(message: unknown) {
  return JSON.stringify({ type: "message_end", message });
}

describe("registered smart_dispatch tool (integration)", () => {
  it("winner: child argv picks opus/high and prompt is task only", async () => {
    const { result, calls, buildContextEntriesCalls } = await runOnce("opt1", "review done");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.SMART_DISPATCH_CHILD, "1");
    const args = calls[0].args;
    assert.equal(args[args.indexOf("--model") + 1], "openrouter/anthropic/claude-opus-5");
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
    assert.equal(result.details.model, "openrouter/anthropic/claude-opus-5");
    assert.equal(buildContextEntriesCalls(), 0);
    assert.equal(result.details.source, "classifier");
  });

  it("fresh context: child prompt is exactly the task even with session history present", async () => {
    const { result, calls, buildContextEntriesCalls } = await runOnce("opt0", "impl done");
    assert.equal(calls.length, 1);
    const args = calls[0].args;
    assert.equal(args[args.indexOf("--model") + 1], "openrouter/anthropic/claude-sonnet-5");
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
    const { result, updates } = await runOnce("opt1", "", lines);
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
    const { result, updates } = await runOnce("opt1", "", lines);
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
    const { result, updates } = await runOnce("opt1", "", lines, { progress: { mode: "off" } });
    assert.ok(updates.length >= 1, "expected legacy partial updates in off mode");
    for (const u of updates as any[]) {
      assert.equal(u.details.activity, undefined, `off partials must not carry activity: ${JSON.stringify(u.details)}`);
    }
    assert.equal(result.content[0].text, "review done");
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
