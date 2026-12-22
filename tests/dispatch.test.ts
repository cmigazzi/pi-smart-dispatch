import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { createTiming } from "../src/timing.ts";
import {
  ACTIVITY_HEARTBEAT_MS,
  ACTIVITY_MAX_BYTES,
  ACTIVITY_MAX_EVENTS,
  ACTIVITY_THROTTLE_MS,
  accumulateUsage,
  buildActivitySnapshot,
  buildChildArgs,
  defaultToolFilterExtensionPath,
  evictionIndex,
  getPiInvocation,
  killChildTree,
  killLiveChildGroups,
  liveChildGroupCount,
  PARTIAL_LINE_CAP,
  parseChildLine,
  peekChildEventType,
  registerLiveChild,
  unregisterLiveChild,
  runDispatch,
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_EVENT_BYTES,
  TRANSCRIPT_RESULT_PREVIEW_BYTES,
  truncateOutput,
  type TranscriptEvent,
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

describe("peekChildEventType", () => {
  it("returns the event type for any event, including ones parseChildLine drops", () => {
    assert.equal(peekChildEventType('{"type":"message_update","message":{"role":"assistant"}}'), "message_update");
    assert.equal(peekChildEventType('  { "type" : "agent_start" }'), "agent_start");
    assert.equal(peekChildEventType(messageEnd("x")), "message_end");
    assert.equal(parseChildLine('{"type":"message_update","message":{"role":"assistant","content":[]}}'), undefined);
  });
  it("falls back to parsing when type is not the first key", () => {
    assert.equal(peekChildEventType('{"message":{},"type":"message_update"}'), "message_update");
  });
  it("returns undefined for blank, non-JSON, non-object or typeless lines", () => {
    for (const l of ["", "   ", "not json", "[1]", "42", '{"foo":1}', '{"type":5}']) assert.equal(peekChildEventType(l), undefined, l);
  });
});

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

  it("omits --model and --thinking when both are unset (Pi default model)", () => {
    const args = buildChildArgs({ prompt: "t" });
    assert.deepEqual(args, ["--mode", "json", "-p", "--no-session", "t"]);
    assert.ok(!args.includes("--model"));
    assert.ok(!args.includes("--thinking"));
  });

  it("emits --model only when thinking is unset", () => {
    const args = buildChildArgs({ model: "p/m", prompt: "t" });
    assert.deepEqual(args, ["--mode", "json", "-p", "--no-session", "--model", "p/m", "t"]);
  });

  it("emits --thinking only when model is unset", () => {
    const args = buildChildArgs({ thinking: "high", prompt: "t" });
    assert.deepEqual(args, ["--mode", "json", "-p", "--no-session", "--thinking", "high", "t"]);
  });

  it("with both set, emits --model then --thinking directly after --no-session", () => {
    const args = buildChildArgs({ model: "p/m", thinking: "low", prompt: "t" });
    assert.deepEqual(args, ["--mode", "json", "-p", "--no-session", "--model", "p/m", "--thinking", "low", "t"]);
  });

  it("treats empty-string model/thinking as unset", () => {
    const args = buildChildArgs({ model: "", thinking: "", prompt: "t" });
    assert.deepEqual(args, ["--mode", "json", "-p", "--no-session", "t"]);
  });

  it("keeps tail ordering (tools, --system-prompt, -e, prompt last) when model/thinking are unset", () => {
    const args = buildChildArgs({
      tools: ["read", "bash"],
      systemPromptFile: "/tmp/p.md",
      toolFilterExtension: "/pkg/src/tool-filter-extension.ts",
      prompt: "the task",
    });
    assert.deepEqual(args, [
      "--mode", "json", "-p", "--no-session",
      "--tools", "read,bash",
      "--system-prompt", "/tmp/p.md",
      "-e", "/pkg/src/tool-filter-extension.ts",
      "the task",
    ]);
  });

  it("keeps tail ordering with --no-tools after --model/--thinking when both set", () => {
    const args = buildChildArgs({ model: "p/m", thinking: "low", tools: [], systemPromptFile: "/tmp/p.md", prompt: "t" });
    assert.deepEqual(args, [
      "--mode", "json", "-p", "--no-session",
      "--model", "p/m", "--thinking", "low",
      "--no-tools",
      "--system-prompt", "/tmp/p.md",
      "t",
    ]);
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

  it("appends -e <tool-filter extension> before the prompt when a filter path is given, and omits it otherwise", () => {
    const withFilter = buildChildArgs({ model: "p/m", thinking: "low", prompt: "the task", toolFilterExtension: "/pkg/src/tool-filter-extension.ts" });
    const i = withFilter.indexOf("-e");
    assert.ok(i >= 0);
    assert.equal(withFilter[i + 1], "/pkg/src/tool-filter-extension.ts");
    assert.equal(withFilter[withFilter.length - 1], "the task");
    assert.ok(i < withFilter.length - 1);
    const without = buildChildArgs({ model: "p/m", thinking: "low", prompt: "t" });
    assert.ok(!without.includes("-e"));
  });

  it("defaultToolFilterExtensionPath is absolute, package-relative, and exists", () => {
    const p = defaultToolFilterExtensionPath();
    assert.ok(path.isAbsolute(p), p);
    assert.ok(p.endsWith(path.join("src", "tool-filter-extension.ts")), p);
    assert.equal(fs.existsSync(p), true, p);
    assert.notEqual(path.dirname(p), process.cwd(), "must resolve from the package, never cwd");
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.text, "hello from child");
    assert.equal(r.exitCode, 0);
    assert.equal(r.usage.input, 10);
    assert.equal(r.usage.lastInput, 10);
    assert.equal(r.usage.turns, 1);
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.usage.input, 333);
    assert.equal(r.usage.lastInput, 222);
    assert.equal(r.usage.turns, 2);
  });

  it("spawns detached with the recursion-guard env marker", async () => {
    const child = new FakeChild();
    const { calls, impl } = fakeSpawn(child);
    await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.env.SMART_DISPATCH_CHILD, "1");
    const mi = calls[0].args.indexOf("--model");
    assert.equal(calls[0].args[mi + 1], "p/m");
    const ti = calls[0].args.indexOf("--thinking");
    assert.equal(calls[0].args[ti + 1], "low");
  });

  it("with toolFilter enabled: adds -e extension, SMART_DISPATCH_TOOL_FILTER_CONFIG env, and a temp config file that is cleaned up", async () => {
    const { resolveToolFilter } = await import("../src/config.ts");
    const toolFilter = resolveToolFilter({ toolFilter: { jsonCompact: false, perTool: { bash: false } } });
    const child = new FakeChild();
    let configAtSpawn = "";
    let configPath = "";
    const { calls, impl } = fakeSpawn(child);
    const recordingImpl: SpawnImpl = (command, args, opts) => {
      configPath = opts.env.SMART_DISPATCH_TOOL_FILTER_CONFIG ?? "";
      assert.ok(configPath, "spawn env must carry the tool-filter config path");
      assert.equal(fs.existsSync(configPath), true, "config file must exist at spawn");
      configAtSpawn = fs.readFileSync(configPath, "utf8");
      return impl(command, args, opts);
    };
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: recordingImpl,
      toolFilter,
    });
    assert.equal(r.text, "hello from child");
    const args = calls[0].args;
    const ei = args.indexOf("-e");
    assert.ok(ei >= 0, "child argv must contain -e for the tool-filter extension");
    assert.equal(args[ei + 1], defaultToolFilterExtensionPath());
    assert.equal(args[args.length - 1], "t");
    assert.equal(calls[0].opts.env.SMART_DISPATCH_CHILD, "1");
    assert.deepEqual(JSON.parse(configAtSpawn), toolFilter);
    assert.equal(fs.existsSync(configPath), false, "temp config file must be removed after finish");
    assert.equal(fs.existsSync(path.dirname(configPath)), false, "temp dir must be removed after finish");
  });

  it("with toolFilter disabled or absent: no -e arg, no config env, no config file (byte-identical child)", async () => {
    const { resolveToolFilter } = await import("../src/config.ts");
    for (const toolFilter of [resolveToolFilter({ toolFilter: { enabled: false } }), undefined] as const) {
      const child = new FakeChild();
      const { calls, impl } = fakeSpawn(child);
      let dirAtSpawn: string[] = [];
      const recordingImpl: SpawnImpl = (command, args, opts) => {
        dirAtSpawn = fs.readdirSync(path.dirname(args[args.indexOf("--system-prompt") + 1]));
        return impl(command, args, opts);
      };
      await runDispatch({
        model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: recordingImpl,
        env: { SMART_DISPATCH_TOOL_FILTER_CONFIG: "/stale/filter.json" },
        ...(toolFilter ? { toolFilter } : {}),
      });
      assert.ok(!calls[0].args.includes("-e"), "no -e arg when the filter is off/absent");
      assert.equal(Object.hasOwn(calls[0].opts.env, "SMART_DISPATCH_TOOL_FILTER_CONFIG"), false);
      assert.equal(calls[0].opts.env.SMART_DISPATCH_CHILD, "1");
      assert.deepEqual(dirAtSpawn, ["prompt.md"], "only the prompt file in the temp dir");
    }
  });

  it("honors a toolFilterExtensionPath override in runDispatch", async () => {
    const { resolveToolFilter } = await import("../src/config.ts");
    const child = new FakeChild();
    const { calls, impl } = fakeSpawn(child);
    await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
      toolFilter: resolveToolFilter(undefined),
      toolFilterExtensionPath: "/custom/tool-filter-extension.ts",
    });
    const ei = calls[0].args.indexOf("-e");
    assert.ok(ei >= 0);
    assert.equal(calls[0].args[ei + 1], "/custom/tool-filter-extension.ts");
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.ok(r.stderr.length <= 8000, `stderr length ${r.stderr.length}`);
  });

  it("keeps a large final message_end (well over 64 KiB, below the cap) instead of dropping it", async () => {
    const child = new FakeChild();
    const answer = "z".repeat(300 * 1024);
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("intermediate"));
        child.line(messageEnd(answer));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.text, answer);
    assert.equal(r.droppedLines, 0);
  });

  it("discards an overlong partial line (over PARTIAL_LINE_CAP), counts it, and keeps later lines", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const cb of child.outHandlers) cb(Buffer.from("y".repeat(PARTIAL_LINE_CAP + 1024)));
        for (const cb of child.outHandlers) cb(Buffer.from("\n"));
        child.line(messageEnd("after overflow"));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.text, "after overflow");
    assert.equal(r.droppedLines, 1);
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: recordingImpl });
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.exitCode, null);
    assert.equal(fs.existsSync(seen[0]), false, "temp prompt file must be removed on spawn failure");
  });

  it("preserves the sync spawn error message in the result", async () => {
    const impl: SpawnImpl = () => {
      throw new Error("spawn ENOENT fake");
    };
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.exitCode, null);
    assert.ok(r.stderr.includes("spawn ENOENT fake"));
  });

  it("abort kills the child process group (SIGTERM to -pid) and reports aborted", async () => {
    const child = new FakeChild(424242);
    const groupCalls: [number, string][] = [];
    const impl = childImpl(child, () => {});
    const ac = new AbortController();
    const p = runDispatch({
      model: "p/m",
      thinking: "low",
      prompt: "t",
      cwd: "/tmp",
      signal: ac.signal,
      spawnImpl: impl,
      groupKill: (pid, sig) => {
        groupCalls.push([pid, sig]);
        setTimeout(() => child.close(0, "SIGTERM"), 5);
        return true;
      },
    });
    setTimeout(() => ac.abort(), 20);
    const r = await p;
    assert.equal(r.aborted, true);
    assert.deepEqual(groupCalls[0], [-424242, "SIGTERM"]);
  });

  it("abort signal reports aborted", async () => {
    const child = new FakeChild();
    const ac = new AbortController();
    const impl = childImpl(child, () => {});
    const p = runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", signal: ac.signal, spawnImpl: impl });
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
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
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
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
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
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

  it("does not emit activity after abort resolve", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const impl = childImpl(child, () => {});
    const ac = new AbortController();
    const p = runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl, signal: ac.signal,
      onActivity: (s) => snaps.push(s),
      activityHeartbeatMs: 5,
    });
    setTimeout(() => ac.abort(), 15);
    const r = await p;
    assert.equal(r.aborted, true);
    const n = snaps.length;
    await new Promise((res) => setTimeout(res, 12));
    assert.equal(snaps.length, n);
  });

  it("live tail keeps moving after the transcript byte cap (rolling activity buffer)", async () => {
    const child = new FakeChild();
    const snaps: any[] = [];
    const assistantText = (text: string) => JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" } });
    const bigLines = Array.from({ length: 12 }, (_, i) => assistantText(`big-${i}-` + "x".repeat(8000)));
    const freshCall = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "freshtool", arguments: { q: 1 } }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" } });
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const line of [...bigLines, freshCall]) child.line(line);
        child.close(0);
      }, 5),
    );
    await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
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

  it("keeps the activity buffer bounded by 64 KiB, independent of the 96 KiB transcript budget", async () => {
    assert.equal(ACTIVITY_MAX_BYTES, 64 * 1024);
    assert.equal(TRANSCRIPT_MAX_BYTES, 96 * 1024);
    const child = new FakeChild();
    const snaps: any[] = [];
    const lines = Array.from({ length: 40 }, (_, i) => messageEnd(`big-${i}-` + "x".repeat(8000)));
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const line of lines) child.line(line);
        child.close(0);
      }, 5),
    );
    await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
      onActivity: (s) => snaps.push(s),
      activityThrottleMs: 0,
      activityHeartbeatMs: 0,
    });
    assert.ok(snaps.length >= 1);
    for (const snap of snaps) {
      const bytes = snap.events.reduce((n: number, e: any) => n + Buffer.byteLength(JSON.stringify(e), "utf8"), 0);
      assert.ok(bytes <= ACTIVITY_MAX_BYTES, `activity bytes ${bytes}`);
    }
    const last = snaps[snaps.length - 1];
    assert.ok(last.events[last.events.length - 1].text.startsWith("big-39-"));
  });

  it("buildActivitySnapshot accepts old-shape events without at/id/toolCallId/durationMs and keeps new fields when present", () => {
    const old = { role: "toolResult" as const, text: "r", truncatedChars: 0, thinkingChars: 0, toolCalls: [], toolName: "bash", isError: false, size: 1 };
    const fresh: TranscriptEvent = { role: "assistant", text: "", truncatedChars: 0, thinkingChars: 0, toolCalls: [{ name: "read", argsPreview: "{}", id: "c1" }], at: 42 };
    const timed: TranscriptEvent = { ...old, toolCallId: "c1", at: 50, durationMs: 8 };
    const snap = buildActivitySnapshot({ events: [old, fresh, timed], usage, elapsedMs: 1, lastText: "x" });
    assert.deepEqual(JSON.parse(JSON.stringify(snap.events[0])), old);
    assert.equal(snap.events[0].at, undefined);
    assert.equal(snap.events[0].toolCallId, undefined);
    assert.equal(snap.events[0].durationMs, undefined);
    assert.equal(snap.events[2].durationMs, 8);
    assert.equal(snap.events[1].at, 42);
    assert.equal(snap.events[1].toolCalls[0].id, "c1");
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
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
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
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl,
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
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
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
    return runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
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

  it("caps total retained bytes at 96 KiB, keeps counting and retains the final answer", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) lines.push(assistantLine([{ type: "text", text: `event-${i}-` + "x".repeat(8000) }]));
    const r = await runLines(lines);
    const retainedBytes = Buffer.byteLength(JSON.stringify(r.transcript.events), "utf8");
    assert.ok(retainedBytes <= 96 * 1024 + 8192, `retained ${retainedBytes}`);
    assert.ok(r.transcript.droppedEvents > 0);
    assert.equal(r.transcript.droppedEvents + r.transcript.events.length, 20, "every event counted once");
    assert.ok(r.transcript.droppedBytes > 0);
    assert.ok(r.transcript.events.some((e) => e.text.startsWith("event-19-")), "final answer must be retained");
    assert.equal(r.text.startsWith("event-19-"), true);
    assert.equal(r.usage.turns, 20);
  });

  it("bounds many tool calls by cumulative name+preview bytes, including no-arg calls, within the total budget", async () => {
    const noArgCalls = Array.from({ length: 200 }, () => ({ type: "toolCall", name: "n".repeat(2000) }));
    const r = await runLines([assistantLine([...noArgCalls, { type: "text", text: "final answer" }])]);
    const retained = Buffer.byteLength(JSON.stringify(r.transcript.events), "utf8");
    assert.ok(retained <= TRANSCRIPT_MAX_BYTES, `retained ${retained}`);
    assert.ok(r.transcript.events[0].toolCalls.length < 200);
    assert.ok(r.transcript.droppedBytes > 0);
    assert.equal(r.text, "final answer");
    const longCalls = Array.from({ length: 200 }, () => ({ type: "toolCall", name: "n".repeat(2000), arguments: { data: "x".repeat(1000) } }));
    const r2 = await runLines([assistantLine(longCalls)]);
    const retained2 = Buffer.byteLength(JSON.stringify(r2.transcript.events), "utf8");
    assert.ok(retained2 <= TRANSCRIPT_MAX_BYTES, `retained ${retained2}`);
    assert.ok(r2.transcript.events[0].toolCalls.length < 200);
    const retainedContent = r2.transcript.events[0].toolCalls.reduce((s, c) => s + Buffer.byteLength(c.name, "utf8") + Buffer.byteLength(c.argsPreview, "utf8"), 0);
    const originalContent = 200 * (2000 + Buffer.byteLength(JSON.stringify({ data: "x".repeat(1000) }), "utf8"));
    assert.ok(r2.transcript.droppedBytes + retainedContent >= originalContent, `dropped ${r2.transcript.droppedBytes} + retained ${retainedContent} < original ${originalContent}`);
  });

  it("caps tool-result text and counts the overlong partial-line discard in droppedBytes", async () => {
    const big = "y".repeat(20000);
    const r = await runLines([toolResultLine("bash", big), assistantLine([{ type: "text", text: "done" }])]);
    const toolEvent = r.transcript.events[0];
    assert.equal(TRANSCRIPT_RESULT_PREVIEW_BYTES, 1024);
    assert.equal(toolEvent.size, 20000);
    assert.equal(Buffer.byteLength(toolEvent.text, "utf8"), TRANSCRIPT_RESULT_PREVIEW_BYTES);
    assert.equal(toolEvent.truncatedChars, 20000 - 1024);
    const child = new FakeChild();
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const cb of child.outHandlers) cb(Buffer.from("y".repeat(PARTIAL_LINE_CAP + 1024)));
        for (const cb of child.outHandlers) cb(Buffer.from("\n"));
        child.line(messageEnd("after overflow"));
        child.close(0);
      }, 10),
    );
    const r2 = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r2.text, "after overflow");
    assert.ok(r2.transcript.droppedBytes > 0, "partial-line discard must be counted");
  });

  it("caps tool-result preview at 1 KiB by bytes (multibyte-safe) while other events keep the 8 KiB cap", async () => {
    const emoji = "\u{1F600}".repeat(2000);
    const r = await runLines([toolResultLine("read", emoji), assistantLine([{ type: "text", text: "z".repeat(5000) }])]);
    const [res, ans] = r.transcript.events;
    assert.ok(Buffer.byteLength(res.text, "utf8") <= TRANSCRIPT_RESULT_PREVIEW_BYTES);
    assert.ok(!res.text.includes("\uFFFD"));
    assert.equal(res.size, Buffer.byteLength(emoji, "utf8"));
    assert.ok(res.truncatedChars > 0);
    assert.equal(ans.text.length, 5000, "assistant text below 8 KiB is untouched");
    assert.equal(TRANSCRIPT_MAX_EVENT_BYTES, 8 * 1024);
  });

  it("stamps every event with non-decreasing ms since dispatch start from the injected clock, also in activity snapshots", async () => {
    let clock = 1_000_000;
    const now = () => (clock += 7);
    const child = new FakeChild();
    const snaps: any[] = [];
    const lines = [
      userLine("brief"),
      assistantLine([{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" } }]),
      toolResultLine("read", "ok"),
      assistantLine([{ type: "text", text: "done" }]),
    ];
    const impl = childImpl(child, () =>
      setTimeout(() => {
        for (const line of lines) child.line(line);
        child.close(0);
      }, 5),
    );
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl, now,
      onActivity: (s) => snaps.push(s),
      activityThrottleMs: 0,
      activityHeartbeatMs: 0,
    });
    const ats = r.transcript.events.map((e) => e.at);
    assert.equal(ats.length, 4);
    for (const at of ats) assert.ok(Number.isInteger(at) && at! > 0, `at ${at}`);
    for (let i = 1; i < ats.length; i++) assert.ok(ats[i]! >= ats[i - 1]!, `non-monotonic ${ats}`);
    assert.ok(ats[3]! < 1000, "relative to dispatch start, not epoch");
    const last = snaps[snaps.length - 1];
    assert.deepEqual(last.events.map((e: any) => e.at), ats);
  });

  it("clamps at to >= 0 when the clock goes backwards", async () => {
    let clock = 5000;
    const r = await (async () => {
      const child = new FakeChild();
      const impl = childImpl(child, () =>
        setTimeout(() => {
          child.line(messageEnd("x"));
          child.close(0);
        }, 5),
      );
      return runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl, now: () => (clock -= 100) });
    })();
    assert.equal(r.transcript.events[0].at, 0);
  });

  it("records the child tool-call id on calls and toolCallId on results, omitting them when absent and capping at 128 bytes", async () => {
    const longId = "k".repeat(300);
    const resultWithId = (id: string, text: string) =>
      JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: id, toolName: "read", isError: false, content: [{ type: "text", text }] } });
    const r = await runLines([
      assistantLine([
        { type: "toolCall", id: "call_a", name: "read", arguments: { path: "a" } },
        { type: "toolCall", name: "bash", arguments: { cmd: "ls" } },
        { type: "toolCall", id: longId, name: "grep", arguments: {} },
      ]),
      resultWithId("call_a", "A"),
      toolResultLine("bash", "B"),
      resultWithId(longId, "C"),
      assistantLine([{ type: "text", text: "done" }]),
    ]);
    const [call, resA, resB, resC] = r.transcript.events;
    assert.equal(call.toolCalls[0].id, "call_a");
    assert.ok(!("id" in call.toolCalls[1]), "id omitted when the child call has none");
    assert.equal(call.toolCalls[2].id, "k".repeat(128));
    assert.equal(resA.toolCallId, "call_a");
    assert.ok(!("toolCallId" in resB), "toolCallId omitted when the child result has none");
    assert.equal(resC.toolCallId, "k".repeat(128));
    assert.ok(!("toolCallId" in call) && !("toolCallId" in r.transcript.events[4]));
  });

  it("records the child's durationMs on toolResult events (floored), omitting it when absent or invalid", async () => {
    const resultWith = (durationMs: unknown) =>
      JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: "c", toolName: "bash", isError: false, durationMs, content: [{ type: "text", text: "r" }] } });
    const r = await runLines([resultWith(1234.9), resultWith(0), toolResultLine("bash", "old"), resultWith(-1), resultWith("400"), resultWith(null), resultWith(Number.POSITIVE_INFINITY)]);
    const ev = r.transcript.events;
    assert.equal(ev[0].durationMs, 1234);
    assert.equal(ev[1].durationMs, 0);
    for (const e of ev.slice(2)) assert.ok(!("durationMs" in e), JSON.stringify(e));
    assert.equal(ev[2].text, "old");
  });

  it("counts durationMs in the transcript byte budget", async () => {
    const lines = [userLine("brief")];
    for (let i = 0; i < 120; i++) {
      lines.push(JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: `call_${i}`, toolName: "bash", isError: false, durationMs: 123456789, content: [{ type: "text", text: "x".repeat(20000) }] } }));
    }
    const r = await runLines(lines);
    assert.ok(r.transcript.droppedEvents > 0);
    assert.ok(r.transcript.events.slice(1).every((e) => e.durationMs === 123456789));
    assert.ok(Buffer.byteLength(JSON.stringify(r.transcript.events), "utf8") <= TRANSCRIPT_MAX_BYTES);
  });

  it("retains a long run of large tool results (20 KB each) without drops within 96 KiB", async () => {
    const n = 70;
    const lines = [userLine("brief")];
    for (let i = 0; i < n; i++) {
      lines.push(JSON.stringify({ type: "message_end", message: { role: "toolResult", toolCallId: `call_${i}`, toolName: "bash", isError: false, content: [{ type: "text", text: `r-${i}\n` + "x".repeat(20000) }] } }));
    }
    lines.push(assistantLine([{ type: "text", text: "final" }]));
    const r = await runLines(lines);
    assert.equal(r.transcript.droppedEvents, 0);
    assert.equal(r.transcript.events.length, n + 2);
    assert.ok(Buffer.byteLength(JSON.stringify(r.transcript.events), "utf8") <= TRANSCRIPT_MAX_BYTES);
    assert.equal(r.transcript.events[0].text, "brief");
    assert.equal(r.transcript.events[n + 1].text, "final");
  });

  it("keeps the user brief when the 200-event cap evicts, with exact dropped accounting", async () => {
    const lines = [userLine("THE BRIEF")];
    for (let i = 0; i < 300; i++) lines.push(assistantLine([{ type: "text", text: `msg-${i}` }]));
    const r = await runLines(lines);
    const ev = r.transcript.events;
    assert.equal(ev.length, 200);
    assert.equal(ev[0].role, "user");
    assert.equal(ev[0].text, "THE BRIEF");
    assert.equal(ev[1].text, "msg-101");
    assert.equal(ev[199].text, "msg-299");
    assert.equal(r.transcript.droppedEvents + ev.length, 301);
  });

  it("keeps the user brief when making room for the final answer past the byte cap, with exact dropped accounting", async () => {
    const lines = [userLine("THE BRIEF " + "b".repeat(6000))];
    for (let i = 0; i < 30; i++) lines.push(assistantLine([{ type: "text", text: `event-${i}-` + "x".repeat(8000) }]));
    const r = await runLines(lines);
    const ev = r.transcript.events;
    assert.ok(ev[0].text.startsWith("THE BRIEF"), "brief must survive");
    assert.ok(ev[ev.length - 1].text.startsWith("event-29-"), "final answer retained");
    assert.ok(!ev.some((e) => e.text.startsWith("event-0-")), "oldest non-brief evicted first");
    assert.equal(r.transcript.droppedEvents + ev.length, 31, "every event counted once");
    assert.ok(Buffer.byteLength(JSON.stringify(ev), "utf8") <= TRANSCRIPT_MAX_BYTES + TRANSCRIPT_MAX_EVENT_BYTES);
    const sizes = (es: TranscriptEvent[]) => es.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e), "utf8"), 0);
    assert.ok(r.transcript.droppedBytes >= 30 * 8000 - sizes(ev), `droppedBytes ${r.transcript.droppedBytes}`);
  });

  it("evictionIndex prefers the oldest non-final non-brief event and evicts the brief only as a last resort", () => {
    const mk = (role: TranscriptEvent["role"], text: string): TranscriptEvent => ({ role, text, truncatedChars: 0, thinkingChars: 0, toolCalls: [] });
    const brief = mk("user", "brief");
    const a = mk("toolResult", "a");
    const final = mk("assistant", "final");
    assert.equal(evictionIndex([brief, a, final], final, brief), 1);
    assert.equal(evictionIndex([brief, final], final, brief), 0, "brief is the sole remaining candidate");
    assert.equal(evictionIndex([final], final, brief), -1);
    assert.equal(evictionIndex([], final, brief), -1);
    assert.equal(evictionIndex([a, brief], undefined, brief), 0);
  });
});

describe("live child process groups", () => {
  it("registers a spawned child group while running and unregisters it on close", async () => {
    const before = liveChildGroupCount();
    const child = new FakeChild(4321);
    let during = -1;
    const impl = childImpl(child, () =>
      setTimeout(() => {
        during = liveChildGroupCount();
        child.line(messageEnd("done"));
        child.close(0);
      }, 10),
    );
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl, groupKill: () => true });
    assert.equal(r.text, "done");
    assert.equal(during, before + 1);
    assert.equal(liveChildGroupCount(), before);
  });

  it("the exit hook SIGKILLs leftover groups with their own group killer, skips exited children, and clears the registry", () => {
    const before = liveChildGroupCount();
    const calls: [number, string][] = [];
    const live = new FakeChild(111);
    const gone = new FakeChild(222);
    gone.exitCode = 0;
    registerLiveChild(live, (pid, sig) => {
      calls.push([pid, sig]);
      return true;
    });
    registerLiveChild(gone, (pid, sig) => {
      calls.push([pid, sig]);
      return true;
    });
    assert.equal(liveChildGroupCount(), before + 2);
    killLiveChildGroups();
    assert.deepEqual(calls, [[-111, "SIGKILL"]]);
    assert.equal(liveChildGroupCount(), 0);
  });

  it("unregisterLiveChild removes a child so the exit hook no longer touches it", () => {
    const calls: number[] = [];
    const child = new FakeChild(333);
    registerLiveChild(child, (pid) => {
      calls.push(pid);
      return true;
    });
    unregisterLiveChild(child);
    killLiveChildGroups();
    assert.deepEqual(calls, []);
  });

  it("a thrown group kill during the exit hook does not abort killing the others", () => {
    const calls: number[] = [];
    registerLiveChild(new FakeChild(444), () => {
      throw Object.assign(new Error("boom"), { code: "ESRCH" });
    });
    registerLiveChild(new FakeChild(555), (pid) => {
      calls.push(pid);
      return true;
    });
    killLiveChildGroups();
    assert.deepEqual(calls, [-555]);
  });

  it("installs the process exit listener once, not once per child", () => {
    registerLiveChild(new FakeChild(1001), () => true);
    const afterFirst = process.listenerCount("exit");
    registerLiveChild(new FakeChild(1002), () => true);
    registerLiveChild(new FakeChild(1003), () => true);
    assert.equal(process.listenerCount("exit"), afterFirst);
    assert.ok(process.listeners("exit").includes(killLiveChildGroups));
    killLiveChildGroups();
  });
});

describe("runDispatch timing and first-assistant-event hook", () => {
  const update = JSON.stringify({ type: "message_update", message: { role: "assistant", content: [] } });
  const userEnd = JSON.stringify({ type: "message_end", message: { role: "user", content: [{ type: "text", text: "t" }] } });

  it("marks phases in order and fires onFirstAssistantEvent once, on the first message_update", async () => {
    const child = new FakeChild();
    const timing = createTiming({ enabled: true });
    const seen: number[] = [];
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(JSON.stringify({ type: "session" }));
        child.line(userEnd);
        child.line(update);
        child.line(update);
        child.line(messageEnd("done"));
        child.close(0);
      }, 5),
    );
    const r = await runDispatch({
      model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl, timing,
      onFirstAssistantEvent: (snap) => seen.push(snap.totalEvents),
    });
    assert.equal(r.text, "done");
    assert.deepEqual(seen, [1], "fires once, after the user message_end was recorded");
    const order = ["dispatch-start", "spawn", "first-stdout", "user-msg", "first-update", "assistant-end", "close"];
    for (const name of order) assert.ok(timing.has(name), name);
    for (let i = 1; i < order.length; i++) assert.ok((timing.between(order[i - 1], order[i]) ?? -1) >= 0, `${order[i - 1]} -> ${order[i]}`);
  });

  it("falls back to the first assistant message_end when no message_update arrives", async () => {
    const child = new FakeChild();
    const timing = createTiming({ enabled: true });
    let fired = 0;
    const impl = childImpl(child, () =>
      setTimeout(() => {
        child.line(messageEnd("only end"));
        child.close(0);
      }, 5),
    );
    await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl, timing, onFirstAssistantEvent: () => fired++ });
    assert.equal(fired, 1);
    assert.ok(timing.has("first-update") && timing.has("assistant-end"));
    assert.equal(timing.has("user-msg"), false);
  });

  it("does not change the result or require timing/hook (no-op when absent)", async () => {
    const child = new FakeChild();
    const impl = childImpl(child, () => setTimeout(() => { child.line(update); child.line(messageEnd("same")); child.close(0); }, 5));
    const r = await runDispatch({ model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp", spawnImpl: impl });
    assert.equal(r.text, "same");
    assert.equal(r.transcript.events.length, 1, "message_update is still not recorded in the transcript");
  });
});

describe("runDispatch onChildEvent", () => {
  const lines = [
    '{"type":"agent_start"}',
    '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"h"}}',
    "garbage{{{",
    "[1]",
    '{"type":"tool_execution_start","toolCallId":"c","toolName":"bash","args":{}}',
  ];
  const makeImpl = () => {
    const child = new FakeChild();
    return childImpl(child, () =>
      setTimeout(() => {
        for (const l of lines) child.line(l);
        child.line(messageEnd("done"));
        child.close(0);
      }, 10),
    );
  };
  const base = { model: "p/m", thinking: "low", prompt: "t", cwd: "/tmp" };

  it("receives every parsed object line in order", async () => {
    const seen: unknown[] = [];
    await runDispatch({ ...base, spawnImpl: makeImpl(), onChildEvent: (e) => seen.push(e) });
    assert.deepEqual(
      seen.map((e) => (e as { type: string }).type),
      ["agent_start", "message_update", "tool_execution_start", "message_end"],
    );
  });

  it("a throwing callback does not alter the result, which equals a run without it", async () => {
    const plain = await runDispatch({ ...base, spawnImpl: makeImpl(), now: () => 0 });
    let calls = 0;
    const withCb = await runDispatch({
      ...base,
      spawnImpl: makeImpl(),
      now: () => 0,
      onChildEvent: () => {
        calls++;
        throw new Error("boom");
      },
    });
    assert.equal(calls, 4);
    assert.deepEqual(withCb, plain);
  });
});

