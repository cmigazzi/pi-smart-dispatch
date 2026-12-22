import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { register } from "node:module";

// See render.test.ts: clear an ambient child marker so the tool registers in tests.
delete process.env.SMART_DISPATCH_CHILD;
register(new URL("./stubs-loader.mjs", import.meta.url));
const { default: registerExtension } = await import("../src/index.ts");
const { ACTIONS } = await import("../src/actions.ts");
const { ACTION_PARAM_DESCRIPTION, DIFFICULTY_PARAM_DESCRIPTION, GUIDANCE_SECTION, GUIDANCE_SECTION_NAME, TASK_PARAM_DESCRIPTION, TOOL_DESCRIPTION } = await import("../src/guidance.ts");

const VALID = {
  actions: { implement: { medium: { model: "p/m", reasoning: "low" } } },
};

function fakeChild(text: string) {
  const handlers = new Map<string, ((...a: unknown[]) => void)[]>();
  const outHandlers: ((d: Buffer) => void)[] = [];
  const child = {
    pid: 424242,
    exitCode: null as number | null,
    signalCode: null as string | null,
    stdout: { on: (_e: string, cb: (d: Buffer) => void) => { outHandlers.push(cb); } },
    stderr: { on: (_e: string, _cb: unknown) => {} },
    on: (event: string, cb: (...a: unknown[]) => void) => { handlers.set(event, [...(handlers.get(event) ?? []), cb]); },
    kill: (_sig: string) => true,
  };
  const line = JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }, stopReason: "stop" },
  });
  setTimeout(() => {
    for (const cb of outHandlers) cb(Buffer.from(`${line}\n`));
    child.exitCode = 0;
    for (const cb of handlers.get("close") ?? []) cb(0, null);
  }, 5);
  return child;
}

function setup(config: Record<string, unknown> | undefined) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-dispatch-guidance-"));
  let flagPath: string | undefined;
  if (config) {
    flagPath = path.join(dir, "smart-dispatch.json");
    fs.writeFileSync(flagPath, JSON.stringify(config));
  }
  let tool: any;
  const handlers = new Map<string, ((...a: any[]) => unknown)[]>();
  const commands = new Map<string, any>();
  const spawned: { args: string[] }[] = [];
  const pi: any = {
    registerFlag: () => {},
    on: (event: string, h: (...a: any[]) => unknown) => handlers.set(event, [...(handlers.get(event) ?? []), h]),
    registerCommand: (name: string, def: any) => commands.set(name, def),
    registerTool: (def: any) => {
      tool = def;
    },
    getFlag: (name: string) => (name === "smart-dispatch-config" ? flagPath : undefined),
    getSettings: () => ({}),
  };
  registerExtension(pi, {
    agentDir: dir,
    configDirName: ".pi",
    spawnImpl: ((_cmd: string, args: string[]) => {
      spawned.push({ args });
      return fakeChild("child done");
    }) as any,
    invocation: (a: string[]) => ({ command: "pi", args: a }),
  });
  const ctx: any = { cwd: dir, isProjectTrusted: () => true };
  const fire = (options: Record<string, unknown>) => {
    const event: any = { type: "before_agent_start", messageType: "user", prompt: "hi", systemPrompt: "", systemPromptOptions: options };
    for (const h of handlers.get("before_agent_start") ?? []) h(event, ctx);
    return event;
  };
  return { tool, handlers, commands, spawned, fire, ctx, dir };
}

const opts = (extra: Record<string, unknown> = {}) => ({ selectedTools: ["read", "smart_dispatch"], sections: {} as Record<string, string>, ...extra });

describe("guidance section injection", () => {
  it("is injected when smart_dispatch is active, without touching other options", () => {
    const { fire } = setup(VALID);
    const o = opts({ customPrompt: "my own system prompt", sections: { other: "keep me" } });
    const event = fire(o);
    assert.equal(event.systemPromptOptions.sections[GUIDANCE_SECTION_NAME], GUIDANCE_SECTION);
    assert.equal(o.sections.other, "keep me");
    assert.equal((o as any).customPrompt, "my own system prompt");
    assert.equal(event.systemPrompt, "", "must not replace the whole system prompt");
  });

  it("is idempotent across turns", () => {
    const { fire } = setup(VALID);
    const o = opts();
    fire(o);
    const first = { ...o.sections };
    fire(o);
    fire(o);
    assert.deepEqual(o.sections, first);
    assert.deepEqual(Object.keys(o.sections), [GUIDANCE_SECTION_NAME]);
  });

  it("is not injected (and is removed) when smart_dispatch is not among selectedTools", () => {
    const { fire } = setup(VALID);
    assert.equal(GUIDANCE_SECTION_NAME in fire(opts({ selectedTools: ["read", "bash"] })).systemPromptOptions.sections, false);
    assert.equal(GUIDANCE_SECTION_NAME in fire(opts({ selectedTools: undefined })).systemPromptOptions.sections, false);
    const stale = opts({ selectedTools: ["read"], sections: { [GUIDANCE_SECTION_NAME]: "old" } });
    assert.equal(GUIDANCE_SECTION_NAME in fire(stale).systemPromptOptions.sections, false);
  });

  it("promptGuidance: false disables it; true keeps it", () => {
    const off = setup({ ...VALID, promptGuidance: false });
    assert.equal(GUIDANCE_SECTION_NAME in off.fire(opts()).systemPromptOptions.sections, false);
    const on = setup({ ...VALID, promptGuidance: true });
    assert.equal(on.fire(opts()).systemPromptOptions.sections[GUIDANCE_SECTION_NAME], GUIDANCE_SECTION);
  });

  it("works with no config at all (unconfigured) and with an invalid config", () => {
    assert.equal(setup(undefined).fire(opts()).systemPromptOptions.sections[GUIDANCE_SECTION_NAME], GUIDANCE_SECTION);
    assert.equal(setup({ actions: "bad" }).fire(opts()).systemPromptOptions.sections[GUIDANCE_SECTION_NAME], GUIDANCE_SECTION);
  });

  describe("child process", () => {
    afterEach(() => {
      delete process.env.SMART_DISPATCH_CHILD;
    });
    it("registers neither the hook nor the tool under SMART_DISPATCH_CHILD=1", () => {
      process.env.SMART_DISPATCH_CHILD = "1";
      const { tool, handlers } = setup(VALID);
      assert.equal(tool, undefined);
      assert.equal(handlers.has("before_agent_start"), false);
    });
  });

  it("section name is a valid pi section tag and not reserved", () => {
    assert.match(GUIDANCE_SECTION_NAME, /^[a-z][a-z0-9_-]*$/);
    assert.notEqual(GUIDANCE_SECTION_NAME, "preamble");
  });
});

describe("tool registration text", () => {
  it("uses the shared descriptions, mentions fresh context, and sets no promptGuidelines", () => {
    const { tool } = setup(VALID);
    assert.equal(tool.description, TOOL_DESCRIPTION);
    assert.match(tool.description, /fresh context/);
    assert.equal(tool.promptGuidelines, undefined);
    assert.equal(tool.parameters.properties.task.description, TASK_PARAM_DESCRIPTION);
    assert.equal(tool.parameters.properties.action.description, ACTION_PARAM_DESCRIPTION);
    assert.equal(tool.parameters.properties.difficulty.description, DIFFICULTY_PARAM_DESCRIPTION);
    assert.deepEqual(tool.parameters.properties.action.anyOf.map((l: any) => l.const), [...ACTIONS]);
    assert.deepEqual(tool.parameters.properties.difficulty.anyOf.map((l: any) => l.const), ["easy", "medium", "hard"]);
  });

  it("task param description names the five parts", () => {
    for (const part of ["objective", "scope", "constraints", "context", "expected output"]) {
      assert.match(TASK_PARAM_DESCRIPTION, new RegExp(part, "i"));
    }
    for (const gone of ["trivial", "moderate", "kind"]) assert.doesNotMatch(TASK_PARAM_DESCRIPTION, new RegExp(gone));
  });

  it("action param description lists every action with its summary", () => {
    for (const a of ACTIONS) assert.match(ACTION_PARAM_DESCRIPTION, new RegExp(`\\b${a}: `));
  });

  it("difficulty param description names all three levels", () => {
    for (const d of ["easy", "medium", "hard"]) assert.match(DIFFICULTY_PARAM_DESCRIPTION, new RegExp(`${d}:`));
  });
});

describe("guidance text", () => {
  const all = [TOOL_DESCRIPTION, TASK_PARAM_DESCRIPTION, ACTION_PARAM_DESCRIPTION, DIFFICULTY_PARAM_DESCRIPTION, GUIDANCE_SECTION].join("\n");

  it("is card-agnostic and free of author-specific names", () => {
    for (const banned of [/STATUS/, /Found:/, /Changed:/, /Next:/, /CONTRADICTION/, /my-team/, /orchestrator\.md/, /orchestrator/i, /classifier/i, /probabilit/i, /trivial|moderate/]) {
      assert.doesNotMatch(all, banned);
    }
    assert.doesNotMatch([TOOL_DESCRIPTION, TASK_PARAM_DESCRIPTION, ACTION_PARAM_DESCRIPTION, DIFFICULTY_PARAM_DESCRIPTION].join("\n"), /skill/i);
  });

  it("states the action+difficulty routing rules", () => {
    assert.match(GUIDANCE_SECTION, /`action` and `difficulty` on every call/);
    assert.match(GUIDANCE_SECTION, /`smart-dispatch` skill/);
    assert.match(GUIDANCE_SECTION, /one difficulty higher/);
    assert.match(GUIDANCE_SECTION, /Pass `model` only when the user names a model/);
    assert.match(TOOL_DESCRIPTION, /Pi default model/);
  });

  it("covers the key rules and the extension's own markers", () => {
    assert.match(GUIDANCE_SECTION, /\[Output truncated/);
    assert.match(GUIDANCE_SECTION, /\[smart_dispatch warning/);
    assert.match(GUIDANCE_SECTION, /as we discussed/);
    assert.match(GUIDANCE_SECTION, /prior failed attempts/);
    assert.match(GUIDANCE_SECTION, /exactly as the user wrote/);
  });

  it("is static and compact (stable prompt cache)", () => {
    assert.ok(GUIDANCE_SECTION.split("\n").length <= 14);
    assert.doesNotMatch(GUIDANCE_SECTION, /\b20\d\d\b|\/home\/|\/tmp\//);
  });
});

describe("unconfigured mode (no smart-dispatch.json)", () => {
  function execCtx(dir: string, notifications: [string, string][], withModel = true): any {
    return {
      cwd: dir,
      isProjectTrusted: () => true,
      modelRegistry: { find: () => ({}), getAll: () => [] },
      model: withModel ? { provider: "openrouter", id: "anthropic/claude-sonnet-5" } : undefined,
      thinkingLevel: "medium",
      ui: { notify: (msg: string, level: string) => notifications.push([msg, level]) },
    };
  }

  it("dispatches on the Pi default model (no --model flag, not the parent model) and warns exactly once", async () => {
    const { tool, spawned, dir } = setup(undefined);
    const notes: [string, string][] = [];
    const r1 = await tool.execute("1", { task: "do it", action: "find", difficulty: "easy" }, undefined, undefined, execCtx(dir, notes));
    const r2 = await tool.execute("2", { task: "again", action: "find", difficulty: "easy" }, undefined, undefined, execCtx(dir, notes));
    for (const r of [r1, r2]) assert.equal(r.details.isError, false);
    assert.equal(spawned[0].args.includes("--model"), false);
    assert.equal(spawned[0].args.join(" ").includes("claude-sonnet-5"), false);
    const warnings = notes.filter(([m]) => m.includes("no smart-dispatch.json found"));
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0][1], "warning");
  });

  it("a configured action with no cell for the difficulty runs on the Pi default model", async () => {
    const { tool, spawned, dir } = setup(VALID);
    const r = await tool.execute("1", { task: "do it", action: "find", difficulty: "easy" }, undefined, undefined, execCtx(dir, []));
    assert.equal(r.details.isError, false);
    assert.equal(spawned[0].args.includes("--model"), false);
  });

  it("an existing invalid config still errors loudly instead of degrading", async () => {
    const { tool, spawned, dir } = setup({ actions: "bad" });
    const r = await tool.execute("1", { task: "do it", action: "find", difficulty: "easy" }, undefined, undefined, execCtx(dir, []));
    assert.equal(r.details.isError, true);
    assert.match(r.content[0].text, /\$\.actions/);
    assert.equal(spawned.length, 0);
  });

  it("/smart-dispatch shows 'unconfigured'", async () => {
    const { commands, dir } = setup(undefined);
    const notes: [string, string][] = [];
    await commands.get("smart-dispatch").handler("", execCtx(dir, notes));
    assert.match(notes[0][0], /unconfigured/);
    assert.match(notes[0][0], /warning: no smart-dispatch\.json found/);
    assert.equal(notes[0][1], "info");
  });
});
