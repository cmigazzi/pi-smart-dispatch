import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ACTIVITY_HEARTBEAT_MS,
  ACTIVITY_MAX_EVENTS,
  ACTIVITY_THROTTLE_MS,
  accumulateUsage,
  buildActivitySnapshot,
  buildChildArgs,
  getPiInvocation,
  killChildTree,
  parseChildLine,
  runDispatch,
  truncateOutput,
  type SpawnImpl,
  type SpawnOptions,
} from "../src/dispatch.ts";

class FakeChild {
  handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  killCalls: string[] = [];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined;
  outHandlers: ((d: Buffer) => void)[] = [];
  errHandlers: ((d: Buffer) => void)[] = [];
  stdout = {
    on: (_e: string, cb: (d: Buffer) => void) => {
      this.outHandlers.push(cb);
    },
  };
  stderr = {
    on: (_e: string, cb: (d: Buffer) => void) => {
      this.errHandlers.push(cb);
    },
  };

  constructor(pid?: number) {
    this.pid = pid;
  }
  on(event: "exit" | "close" | "error", cb: (...a: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
    return this;
  }
  emit(event: string, ...args: unknown[]) {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  kill(sig: NodeJS.Signals) {
    this.killCalls.push(sig);
    if (sig === "SIGTERM") setTimeout(() => this.close(0, "SIGTERM"), 5);
    else this.close(0, "SIGKILL");
    return true;
  }
  close(code: number | null, signal?: string | null) {
    this.exitCode = code;
    if (signal) this.signalCode = signal as NodeJS.Signals;
    this.emit("close", code, signal ?? null);
  }
  line(s: string) {
    for (const cb of this.outHandlers) cb(Buffer.from(`${s}\n`));
  }
  err(s: string) {
    for (const cb of this.errHandlers) cb(Buffer.from(s));
  }
}

function messageEnd(text: string, usage = { input: 10, output: 20, cacheRead: 1, cacheWrite: 2, cost: { total: 0.01 } }, stopReason = "stop") {
  return JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage, stopReason } });
}

function fakeSpawn(child: FakeChild) {
  const calls: { command: string; args: string[]; opts: SpawnOptions }[] = [];
  const impl: SpawnImpl = (command, args, opts) => {
    calls.push({ command, args, opts });
    setTimeout(() => child.line(messageEnd("hello from child")), 10);
    setTimeout(() => child.close(0), 20);
    return child;
  };
  return { calls, impl };
}

function childImpl(child: FakeChild, body: () => void): SpawnImpl {
  return () => {
    body();
    return child;
  };
}

describe("parseChildLine", () => {
  it("parses message_end and skips malformed lines", () => {
    assert.equal(parseChildLine("not json"), undefined);
    assert.equal(parseChildLine(JSON.stringify({ type: "other" })), undefined);
    const m = parseChildLine(messageEnd("hi"));
    assert.equal(m?.role, "assistant");
  });

  it("skips null, number, string and array JSON lines without throwing", () => {
    for (const line of ["null", "42", '"hello"', "[1,2]", "true"]) {
      assert.equal(parseChildLine(line), undefined);
    }
  });
});

describe("accumulateUsage", () => {
  it("sums cumulatively but lastInput is the LAST assistant message's input", () => {
    const totals = accumulateUsage([
      { role: "user", usage: { input: 999 } },
      { role: "assistant", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } } },
      { role: "assistant", usage: { input: 250, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } } },
    ]);
    assert.equal(totals.input, 350);
    assert.equal(totals.output, 30);
    assert.equal(totals.turns, 2);
    assert.equal(totals.lastInput, 250);
  });

  it("keeps previous lastInput when a later assistant message has no input, and defaults to 0", () => {
    assert.equal(accumulateUsage([]).lastInput, 0);
    const totals = accumulateUsage([
      { role: "assistant", usage: { input: 77, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } },
      { role: "assistant" },
    ]);
    assert.equal(totals.lastInput, 77);
    assert.equal(totals.turns, 2);
  });
});

describe("buildChildArgs", () => {
  it("uses argv array, never interpolates into shell", () => {
    const args = buildChildArgs({ model: "p/m", thinking: "low", prompt: 'task; rm -rf /' });
    assert.equal(args[args.length - 1], "task; rm -rf /");
    assert.ok(args.includes("--no-session"));
    assert.ok(args.includes("--model"));
  });

  it("empty tools maps to explicit --no-tools; non-empty maps to --tools", () => {
    const empty = buildChildArgs({ model: "p/m", thinking: "low", tools: [], prompt: "t" });
    assert.ok(empty.includes("--no-tools"));
    assert.ok(!empty.includes("--tools"));
    const some = buildChildArgs({ model: "p/m", thinking: "low", tools: ["read"], prompt: "t" });
    assert.ok(some.includes("--tools"));
    assert.ok(some.includes("read"));
    assert.ok(!some.includes("--no-tools"));
    const unset = buildChildArgs({ model: "p/m", thinking: "low", prompt: "t" });
    assert.ok(!unset.includes("--tools"));
    assert.ok(!unset.includes("--no-tools"));
  });

  it("includes --system-prompt <file> before the positional prompt when given", () => {
    const args = buildChildArgs({ model: "p/m", thinking: "low", prompt: "the task", systemPromptFile: "/tmp/prompt.md" });
    const i = args.indexOf("--system-prompt");
    assert.ok(i >= 0);
    assert.equal(args[i + 1], "/tmp/prompt.md");
    assert.equal(args[args.length - 1], "the task");
    assert.ok(i < args.length - 1);
  });

  it("omits --system-prompt when no prompt file is given", () => {
    const args = buildChildArgs({ model: "p/m", thinking: "low", prompt: "t" });
    assert.ok(!args.includes("--system-prompt"));
  });

  it("getPiInvocation prefers the current script when it is a real file", () => {
    const inv = getPiInvocation(["--mode"], "/real/pi.js", "/usr/bin/node", () => true);
    assert.deepEqual(inv, { command: "/usr/bin/node", args: ["/real/pi.js", "--mode"] });
  });
});

describe("truncateOutput", () => {
  it("leaves small output untouched", () => {
    assert.equal(truncateOutput("small").truncated, false);
  });
  it("truncates big output with a notice", () => {
    const big = "z".repeat(100 * 1024);
    const out = truncateOutput(big);
    assert.equal(out.truncated, true);
    assert.ok(out.content.includes("[Output truncated:"));
  });
  it("keeps a prefix of a single long line with an accurate omitted count", () => {
    const big = "z".repeat(100 * 1024);
    const out = truncateOutput(big);
    assert.equal(out.truncated, true);
    assert.ok(out.content.startsWith("zzzz"), "prefix of long line must be kept");
    const keptBytes = Buffer.byteLength(out.content.replace(/\n\n\[Output truncated:.*\]$/, ""), "utf8");
    assert.ok(keptBytes > 0 && keptBytes <= 50 * 1024);
    assert.equal(out.omittedBytes, Buffer.byteLength(big, "utf8") - keptBytes);
    assert.ok(!out.content.includes("Full output preserved"));
  });
  it("never cuts a multibyte character or emits a replacement char", () => {
    const big = "\u{1F600}".repeat(30 * 1024);
    const out = truncateOutput(big);
    assert.equal(out.truncated, true);
    assert.ok(!out.content.includes("\uFFFD"));
    const keptBytes = Buffer.byteLength(out.content.replace(/\n\n\[Output truncated:.*\]$/, ""), "utf8");
    assert.ok(keptBytes > 0 && keptBytes <= 50 * 1024, `kept ${keptBytes}`);
    assert.equal(out.omittedBytes, Buffer.byteLength(big, "utf8") - keptBytes);
  });
});

describe("killChildTree", () => {
  it("kills the negative pid process group on Linux", () => {
    const child = new FakeChild(424242);
    const calls: [number, string][] = [];
    const ok = killChildTree(child, "SIGTERM", (pid, sig) => {
      calls.push([pid, sig]);
      return true;
    });
    assert.equal(ok, true);
    assert.deepEqual(calls, [[-424242, "SIGTERM"]]);
    assert.deepEqual(child.killCalls, []);
  });

  it("falls back to direct kill without a pid", () => {
    const child = new FakeChild();
    const calls: [number, string][] = [];
    killChildTree(child, "SIGTERM", (pid, sig) => {
      calls.push([pid, sig]);
      return true;
    });
    assert.deepEqual(calls, []);
    assert.ok(child.killCalls.includes("SIGTERM"));
  });

  it("ignores ESRCH from the group kill", () => {
    const child = new FakeChild(424242);
    const err = Object.assign(new Error("no such process"), { code: "ESRCH" });
    const ok = killChildTree(child, "SIGTERM", () => {
      throw err;
    });
    assert.equal(ok, false);
    assert.deepEqual(child.killCalls, []);
  });
});

describe("runDispatch", () => {
  it("returns final text, usage and exit code from fake child", async () => {
    const child = new FakeChild();
    const { impl } = fakeSpawn(child);
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.text, "hello from child");
    assert.equal(r.exitCode, 0);
    assert.equal(r.usage.input, 10);
    assert.equal(r.usage.lastInput, 10);
    assert.equal(r.usage.turns, 1);
    assert.equal(r.timedOut, false);
  });

  it("lastInput is the last assistant message's input while input stays cumulative", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("first", { input: 111, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }));
        child.line(messageEnd("second", { input: 222, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.usage.input, 333);
    assert.equal(r.usage.lastInput, 222);
    assert.equal(r.usage.turns, 2);
  });

  it("spawns detached with the recursion-guard env marker", async () => {
    const child = new FakeChild();
    const { calls, impl } = fakeSpawn(child);
    await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.SMART_DISPATCH_CHILD, "1");
    const mi = calls[0].args.indexOf("--model");
    assert.equal(calls[0].args[mi + 1], "p/m");
    const ti = calls[0].args.indexOf("--thinking");
    assert.equal(calls[0].args[ti + 1], "low");
  });

  it("skips null/number/string lines but still processes valid ones", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line("null");
        child.line("42");
        child.line('"str"');
        child.line("garbage{{{");
        child.line(messageEnd("clean"));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.text, "clean");
  });

  it("collects stderr and reports non-zero exit", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.err("boom on stderr");
        child.close(7);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.exitCode, 7);
    assert.ok(r.stderr.includes("boom"));
  });

  it("caps stderr to the last 8000 chars", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.err("x".repeat(20000));
        child.close(1);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.ok(r.stderr.length <= 8000, `stderr length ${r.stderr.length}`);
  });

  it("discards an overlong partial line and keeps later lines", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const cb of child.outHandlers) cb(Buffer.from("y".repeat(70 * 1024)));
        for (const cb of child.outHandlers) cb(Buffer.from("\n"));
        child.line(messageEnd("after overflow"));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.text, "after overflow");
  });

  it("writes the worker prompt to a temp file, passes it via --system-prompt, and cleans up after finish", async () => {
    const child = new FakeChild();
    const { calls, impl } = fakeSpawn(child);
    let existedAtSpawn = false;
    let contentAtSpawn = "";
    const recordingImpl: SpawnImpl = (command, args, opts) => {
      const i = args.indexOf("--system-prompt");
      assert.ok(i >= 0, "child argv must contain --system-prompt");
      const promptFile = args[i + 1];
      existedAtSpawn = fs.existsSync(promptFile);
      contentAtSpawn = fs.readFileSync(promptFile, "utf8");
      assert.equal(args[args.length - 1], "t");
      return impl(command, args, opts);
    };
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: recordingImpl });
    assert.equal(r.text, "hello from child");
    assert.equal(existedAtSpawn, true);
    assert.match(contentAtSpawn, /worker agent executing ONE task/);
    assert.equal(r.workerPromptSource, "default");
    const promptFile = calls[0].args[calls[0].args.indexOf("--system-prompt") + 1];
    assert.equal(fs.existsSync(promptFile), false, "temp prompt file must be removed after finish");
    assert.equal(fs.existsSync(path.dirname(promptFile)), false, "temp prompt dir must be removed after finish");
  });

  it("passes a custom system prompt and its source through to the result", async () => {
    const child = new FakeChild();
    const { impl } = fakeSpawn(child);
    const seen: string[] = [];
    const recordingImpl: SpawnImpl = (command, args, opts) => {
      seen.push(fs.readFileSync(args[args.indexOf("--system-prompt") + 1], "utf8"));
      return impl(command, args, opts);
    };
    const r = await runDispatch({
      model: "p/m",
      thinking: "low",
      prompt: "t",
      cwd: "/tmp",
      timeoutMs: 5000,
      spawnImpl: recordingImpl,
      systemPrompt: "custom worker prompt",
      workerPromptSource: "config-inline",
    });
    assert.deepEqual(seen, ["custom worker prompt"]);
    assert.equal(r.workerPromptSource, "config-inline");
  });

  it("cleans up the temp prompt file when spawn throws", async () => {
    const seen: string[] = [];
    const impl: SpawnImpl = (_command, args) => {
      seen.push(args[args.indexOf("--system-prompt") + 1]);
      assert.equal(fs.existsSync(seen[0]), true);
      throw new Error("spawn ENOENT fake");
    };
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.exitCode, null);
    assert.equal(fs.existsSync(seen[0]), false, "temp prompt file must be removed on spawn failure");
  });

  it("preserves the sync spawn error message in the result", async () => {
    const impl: SpawnImpl = () => {
      throw new Error("spawn ENOENT fake");
    };
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.exitCode, null);
    assert.ok(r.stderr.includes("spawn ENOENT fake"));
  });

  it("tiny timeout kills the child process group and reports timedOut", async () => {
    const child = new FakeChild(424242);
    const groupCalls: [number, string][] = [];
    const impl = childImpl(child, () => {});
    const r = await runDispatch({
      model: "p/m",
      thinking: "low",
      prompt: "t",
      cwd: "/tmp",
      timeoutMs: 30,
      spawnImpl: impl,
      groupKill: (pid, sig) => {
        groupCalls.push([pid, sig]);
        setTimeout(() => child.close(0, "SIGTERM"), 5);
        return true;
      },
    });
    assert.equal(r.timedOut, true);
    assert.deepEqual(groupCalls[0], [-424242, "SIGTERM"]);
  });

  it("abort signal reports aborted", async () => {
    const child = new FakeChild();
    const ac = new AbortController();
    const impl = childImpl(child, () => {});
    const p = runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, signal: ac.signal, spawnImpl: impl });
    setTimeout(() => ac.abort(), 20);
    const r = await p;
    assert.equal(r.aborted, true);
  });

  it("decodes a multibyte char split across chunks in a final unterminated line", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        const bytes = Buffer.from(messageEnd("hi \u{1F600}"), "utf8");
        const cut = bytes.indexOf(Buffer.from("\u{1F600}", "utf8")) + 2;
        for (const cb of child.outHandlers) cb(bytes.subarray(0, cut));
        for (const cb of child.outHandlers) cb(bytes.subarray(cut));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.text, "hi \u{1F600}");
  });

  it("error stop reason is surfaced from messages", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("failed output", undefined, "error"));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.stopReason, "error");
  });
});

describe("activity snapshot", () => {
  const usage = { input: 10, output: 20, cacheRead: 1, cacheWrite: 2, cost: 0.01, turns: 2, lastInput: 10 };
  function ev(i: number) {
    return { role: "assistant" as const, text: `msg-${i}`, truncatedChars: 0, thinkingChars: 3, toolCalls: [{ name: "read", argsPreview: "{}" }] };
  }
  it("exports throttle/heartbeat constants at spec values", () => {
    assert.equal(ACTIVITY_THROTTLE_MS, 250);
    assert.equal(ACTIVITY_HEARTBEAT_MS, 1000);
    assert.equal(ACTIVITY_MAX_EVENTS, 50);
  });

  it("buildActivitySnapshot bounds to last 50, copies, and never carries thinking text", () => {
    const events = Array.from({ length: 80 }, (_, i) => ev(i));
    const snap = buildActivitySnapshot({ events, totalEvents: 80, droppedEvents: 4, droppedBytes: 123, usage, elapsedMs: 42000, lastText: "hello" });
    assert.equal(snap.events.length, 50);
    assert.equal(snap.events[0].text, "msg-30");
    assert.equal(snap.events[49].text, "msg-79");
    assert.equal(snap.totalEvents, 80);
    assert.equal(snap.droppedEvents, 4);
    assert.equal(snap.droppedBytes, 123);
    assert.equal(snap.elapsedMs, 42000);
    assert.equal(snap.lastText, "hello");
    snap.events[0].text = "MUTATED";
    (snap.events[0].toolCalls[0] as any).name = "MUTATED";
    (snap.usage as any).input = 999;
    assert.equal(events[30].text, "msg-30");
    assert.equal(events[30].toolCalls[0].name, "read");
    assert.equal(usage.input, 10);
    assert.ok(!("thinking" in snap.events[0]), "no thinking text field");
    assert.equal(snap.events[0].thinkingChars, 3);
  });

  it("buildActivitySnapshot derives elapsed from startedAt and defaults dropped counters", () => {
    const snap = buildActivitySnapshot({ events: [ev(0)], usage, startedAt: 1000, now: 65000, lastText: "x" });
    assert.equal(snap.elapsedMs, 64000);
    assert.equal(snap.totalEvents, 1);
    assert.equal(snap.droppedEvents, 0);
  });

  it("emits onActivity on message_end (keeping onUpdate) with a copied snapshot", async () => {
    const child = new FakeChild();
    const updates: string[] = [];
    const snaps: any[] = [];
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("hello from child"));
        child.close(0);
      }, 5),
    );
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl,
      onUpdate: (t) => updates.push(t),
      onActivity: (s) => snaps.push(s),
    });
    assert.equal(r.text, "hello from child");
    assert.ok(updates.includes("hello from child"), updates.join(","));
    assert.ok(snaps.length >= 1, "at least one snapshot emitted");
    const snap = snaps[snaps.length - 1];
    assert.equal(snap.lastText, "hello from child");
    assert.equal(snap.usage.input, 10);
    assert.equal(snap.totalEvents, 1);
    assert.ok(snap.elapsedMs >= 0);
    snap.events[0].text = "MUTATED";
    assert.equal(r.transcript.events[0].text, "hello from child");
  });

  it("heartbeats while running even with no new messages, and stops after finish", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("first"));
        // stay open for a few heartbeats, then close
        setTimeout(() => child.close(0), 18);
      }, 2),
    );
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl,
      onActivity: (s) => snaps.push(s),
      activityHeartbeatMs: 5,
      activityThrottleMs: 250,
    });
    assert.equal(r.text, "first");
    const afterResolve = snaps.length;
    assert.ok(afterResolve >= 2, `expected message + heartbeat snapshots, got ${afterResolve}`);
    await new Promise((res) => setTimeout(res, 12));
    assert.equal(snaps.length, afterResolve, "no callbacks after resolve");
  });

  it("does not emit activity after abort/timeout resolve", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const impl = childImpl(child, () => {});
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 15, spawnImpl: impl,
      onActivity: (s) => snaps.push(s),
      activityHeartbeatMs: 5,
    });
    assert.equal(r.timedOut, true);
    const n = snaps.length;
    await new Promise((res) => setTimeout(res, 12));
    assert.equal(snaps.length, n);
  });

  it("live tail keeps moving after the 64 KiB transcript cap (rolling activity buffer)", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const toolResult = (text: string) => JSON.stringify({ type: "message_end", message: { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text }] } });
    const bigLines = Array.from({ length: 12 }, (_, i) => toolResult(`result-${i}-` + "x".repeat(8000)));
    const freshCall = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "freshtool", arguments: { q: 1 } }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" } });
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const line of [...bigLines, freshCall]) child.line(line);
        child.close(0);
      }, 5),
    );
    await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl,
      onActivity: (s) => snaps.push(s),
      activityThrottleMs: 0,
      activityHeartbeatMs: 0,
    });
    assert.ok(snaps.length >= 1);
    const snap = snaps[snaps.length - 1];
    assert.equal(snap.totalEvents, 13);
    assert.ok(
      snap.events.some((e: any) => e.toolCalls.some((c: any) => c.name === "freshtool")),
      `fresh tool call must be in activity snapshot, got: ${JSON.stringify(snap.events.map((e: any) => e.toolCalls.map((c: any) => c.name)))}`,
    );
  });

  it("buildActivitySnapshot caps lastText at 8 KiB without cutting multibyte chars", () => {
    const big = "\u{1F600}".repeat(5000) + "x".repeat(5000);
    const snap = buildActivitySnapshot({ events: [ev(0)], usage, elapsedMs: 1, lastText: big });
    assert.ok(Buffer.byteLength(snap.lastText, "utf8") <= 8 * 1024, `lastText bytes ${Buffer.byteLength(snap.lastText, "utf8")}`);
    assert.ok(snap.lastText.length > 0);
    assert.ok(!snap.lastText.includes("\uFFFD"), "must not cut a multibyte char");
    assert.ok(big.startsWith(snap.lastText), "capped lastText must be a prefix");
  });

  it("runDispatch keeps final text and legacy onUpdate uncapped while snapshot lastText is capped", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const updates: string[] = [];
    const big = "y".repeat(20000);
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd(big));
        child.close(0);
      }, 5),
    );
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl,
      onUpdate: (t) => updates.push(t),
      onActivity: (s) => snaps.push(s),
      activityThrottleMs: 0,
      activityHeartbeatMs: 0,
    });
    assert.equal(r.text, big);
    assert.ok(updates.includes(big), "legacy onUpdate must receive full text");
    const snap = snaps[snaps.length - 1];
    assert.ok(Buffer.byteLength(snap.lastText, "utf8") <= 8 * 1024, `snapshot lastText bytes ${Buffer.byteLength(snap.lastText, "utf8")}`);
  });

  it("throttle sentinel: a clock stuck at 0 still throttles after the first emit", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("one"));
        child.line(messageEnd("two"));
        child.line(messageEnd("three"));
        setTimeout(() => child.close(0), 10);
      }, 5),
    );
    await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl,
      onActivity: (s) => snaps.push(s),
      now: () => 0,
      activityThrottleMs: 250,
      activityHeartbeatMs: 0,
    });
    assert.equal(snaps.length, 1, `expected 1 throttled snapshot, got ${snaps.length}`);
    assert.equal(snaps[0].lastText, "one");
  });

  it("counts issued tool calls in toolCallCount even when transcript drops them", async () => {
    const child = new FakeChild();
    const calls = Array.from({ length: 20 }, () => ({ type: "toolCall", name: "n".repeat(2000) }));
    const line = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [...calls, { type: "text", text: "done" }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" } });
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(line);
        child.close(0);
      }, 5),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r.toolCallCount, 20);
    assert.ok(r.transcript.events[0].toolCalls.length < 20, "transcript may retain fewer than issued");
    assert.equal(r.text, "done");
  });
});

describe("transcript retention", () => {
  function runLines(lines: string[]) {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const line of lines) child.line(line);
        child.close(0);
      }, 5),
    );
    return runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
  }
  function assistantLine(content: unknown, usage = { input: 10, output: 20, cacheRead: 1, cacheWrite: 2, cost: { total: 0.01 } }) {
    return JSON.stringify({ type: "message_end", message: { role: "assistant", content, usage, stopReason: "stop" } });
  }
  function userLine(text: string) {
    return JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
  }
  function toolResultLine(name: string, text: string, isError = false) {
    return JSON.stringify({ type: "message_end", message: { role: "toolResult", toolName: name, isError, content: [{ type: "text", text }] } });
  }

  it("retains interleaved user/assistant/toolResult/assistant in order with display fields only", async () => {
    const thinking = "SECRET_THINKING_TEXT";
    const r = await runLines([
      userLine("do the thing"),
      assistantLine([
        { type: "thinking", thinking },
        { type: "text", text: "working" },
        { type: "toolCall", name: "read", arguments: { path: "a.txt" } },
      ], { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }),
      toolResultLine("read", "file contents\nline2"),
      assistantLine([{ type: "text", text: "final answer" }], { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } }),
    ]);
    assert.equal(r.transcript.v, 1);
    assert.deepEqual(r.transcript.events.map((e) => e.role), ["user", "assistant", "toolResult", "assistant"]);
    assert.equal(r.transcript.events[0].text, "do the thing");
    assert.equal(r.transcript.events[1].thinkingChars, thinking.length);
    assert.equal(r.transcript.events[1].toolCalls[0].name, "read");
    assert.ok(r.transcript.events[1].toolCalls[0].argsPreview.includes("a.txt"));
    assert.equal(r.transcript.events[1].usage?.input, 1);
    assert.equal(r.transcript.events[2].toolName, "read");
    assert.equal(r.transcript.events[2].isError, false);
    assert.equal(r.transcript.events[2].size, Buffer.byteLength("file contents\nline2", "utf8"));
    assert.equal(r.transcript.events[3].text, "final answer");
    assert.ok(!JSON.stringify(r.transcript).includes(thinking), "thinking text must not be retained");
    assert.equal(r.text, "final answer");
    assert.equal(r.usage.input, 4);
    assert.equal(r.usage.output, 6);
    assert.equal(r.usage.turns, 2);
    assert.equal(r.transcript.droppedEvents, 0);
  });

  it("caps events at 200, keeps counting and retains the final answer", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 250; i++) lines.push(assistantLine([{ type: "text", text: `msg-${i}` }]));
    const r = await runLines(lines);
    assert.ok(r.transcript.events.length <= 200, `events ${r.transcript.events.length}`);
    assert.ok(r.transcript.droppedEvents >= 50, `dropped ${r.transcript.droppedEvents}`);
    assert.equal(r.transcript.events[r.transcript.events.length - 1].text, "msg-249");
    assert.equal(r.text, "msg-249");
    assert.equal(r.usage.turns, 250);
  });

  it("caps per-event text at 8 KiB without cutting multibyte chars, with truncation count", async () => {
    const big = "\u{1F600}".repeat(5000);
    const r = await runLines([assistantLine([{ type: "text", text: big }])]);
    const event = r.transcript.events[0];
    assert.ok(Buffer.byteLength(event.text, "utf8") <= 8 * 1024, `event bytes ${Buffer.byteLength(event.text, "utf8")}`);
    assert.ok(event.truncatedChars > 0);
    assert.ok(!event.text.includes("\uFFFD"));
    assert.ok(!JSON.stringify(r.transcript).includes("\uFFFD"));
    assert.equal(r.text, big);
  });

  it("caps total retained bytes at 64 KiB, keeps counting and retains the final answer", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) lines.push(assistantLine([{ type: "text", text: `event-${i}-` + "x".repeat(8000) }]));
    const r = await runLines(lines);
    const retainedBytes = Buffer.byteLength(JSON.stringify(r.transcript.events), "utf8");
    assert.ok(retainedBytes <= 64 * 1024 + 8192, `retained ${retainedBytes}`);
    assert.ok(r.transcript.droppedEvents > 0);
    assert.ok(r.transcript.droppedBytes > 0);
    assert.ok(r.transcript.events.some((e) => e.text.startsWith("event-19-")), "final answer must be retained");
    assert.equal(r.text.startsWith("event-19-"), true);
    assert.equal(r.usage.turns, 20);
  });

  it("bounds many tool calls by cumulative name+preview bytes, including no-arg calls, within the 64 KiB total", async () => {
    const noArgCalls = Array.from({ length: 200 }, () => ({ type: "toolCall", name: "n".repeat(2000) }));
    const r = await runLines([assistantLine([...noArgCalls, { type: "text", text: "final answer" }])]);
    const retained = Buffer.byteLength(JSON.stringify(r.transcript.events), "utf8");
    assert.ok(retained <= 64 * 1024, `retained ${retained}`);
    assert.ok(r.transcript.events[0].toolCalls.length < 200);
    assert.ok(r.transcript.droppedBytes > 0);
    assert.equal(r.text, "final answer");
    const longCalls = Array.from({ length: 200 }, () => ({ type: "toolCall", name: "n".repeat(2000), arguments: { data: "x".repeat(1000) } }));
    const r2 = await runLines([assistantLine(longCalls)]);
    const retained2 = Buffer.byteLength(JSON.stringify(r2.transcript.events), "utf8");
    assert.ok(retained2 <= 64 * 1024, `retained ${retained2}`);
    assert.ok(r2.transcript.events[0].toolCalls.length < 200);
    const retainedContent = r2.transcript.events[0].toolCalls.reduce((s, c) => s + Buffer.byteLength(c.name, "utf8") + Buffer.byteLength(c.argsPreview, "utf8"), 0);
    const originalContent = 200 * (2000 + Buffer.byteLength(JSON.stringify({ data: "x".repeat(1000) }), "utf8"));
    assert.ok(r2.transcript.droppedBytes + retainedContent >= originalContent, `dropped ${r2.transcript.droppedBytes} + retained ${retainedContent} < original ${originalContent}`);
  });

  it("caps tool-result text and counts the overlong partial-line discard in droppedBytes", async () => {
    const big = "y".repeat(20000);
    const r = await runLines([toolResultLine("bash", big), assistantLine([{ type: "text", text: "done" }])]);
    const toolEvent = r.transcript.events[0];
    assert.equal(toolEvent.size, 20000);
    assert.ok(Buffer.byteLength(toolEvent.text, "utf8") <= 8 * 1024);
    assert.ok(toolEvent.truncatedChars > 0);
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const cb of child.outHandlers) cb(Buffer.from("y".repeat(70 * 1024)));
        for (const cb of child.outHandlers) cb(Buffer.from("\n"));
        child.line(messageEnd("after overflow"));
        child.close(0);
      }, 10),
    );
    const r2 = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", timeoutMs: 5000, spawnImpl: impl });
    assert.equal(r2.text, "after overflow");
    assert.ok(r2.transcript.droppedBytes > 0, "partial-line discard must be counted");
  });
});
