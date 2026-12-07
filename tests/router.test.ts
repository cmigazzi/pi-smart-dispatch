import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { flattenModels, routeTask } from "../src/router.ts";
import type { SmartDispatchConfig } from "../src/config.ts";

const config: SmartDispatchConfig = {
  decision: "typesafe/jev-latest",
  models: {
    "openrouter/anthropic/claude-sonnet-5": [
      { reasoning: "high", usage: ["implementation coding task", "multi-step feature work"] },
    ],
    "openrouter/openai/gpt-5-mini": [
      { reasoning: "low", usage: ["quick lookup", "single-file small edit"] },
    ],
  },
  default: { model: "openrouter/openai/gpt-5-mini", reasoning: "low" },
};

function registry(classifyImpl?: (...args: unknown[]) => Promise<unknown>, withClassifier = true) {
  const calls: unknown[] = [];
  const reg = {
    calls,
    find: (provider: string, id: string) => {
      if (provider === "openrouter" && ["anthropic/claude-sonnet-5", "openai/gpt-5-mini"].includes(id)) return { provider, id };
      return undefined;
    },
    getAll: () => [
      { provider: "openrouter", id: "anthropic/claude-sonnet-5" },
      { provider: "openrouter", id: "openai/gpt-5-mini" },
    ],
    findOfType: (type: string, provider: string, id: string) =>
      withClassifier && type === "classifier" && provider === "typesafe" && id === "jev-latest" ? { provider, id } : undefined,
    classify: async (...args: unknown[]) => {
      calls.push(args);
      if (classifyImpl) return classifyImpl(...args);
      return { stopReason: "stop", answers: { route: { type: "choice", choice: "opt0", probabilities: { opt0: 0.9, opt1: 0.1 }, confidence: 0.8 } } };
    },
  };
  return reg;
}

describe("flattenModels", () => {
  it("assigns opt ids in order", () => {
    const opts = flattenModels(config.models);
    assert.deepEqual(opts.map((o) => o.optId), ["opt0", "opt1"]);
  });
});

describe("routeTask", () => {
  it("criteria are exactly usage.join('; ')", async () => {
    const reg = registry();
    await routeTask({ config, registry: reg, task: "do thing", classifierTimeoutMs: 1000 });
    const ctx = reg.calls[0][1] as { questions: { route: { criteria: Record<string, string> } } };
    assert.deepEqual(ctx.questions.route.criteria, {
      opt0: "implementation coding task; multi-step feature work",
      opt1: "quick lookup; single-file small edit",
    });
  });

  it("winner is the highest probability", async () => {
    const reg = registry(async () => ({
      stopReason: "stop",
      answers: { route: { type: "choice", choice: "opt1", probabilities: { opt0: 0.2, opt1: 0.75 }, confidence: 0.7 } },
    }));
    const r = await routeTask({ config, registry: reg, task: "tiny lookup", classifierTimeoutMs: 1000 });
    assert.equal(r.source, "classifier");
    assert.equal(r.model?.id, "openai/gpt-5-mini");
    assert.equal(r.classifierChoice, "opt1");
    assert.equal(r.probabilities?.opt1, 0.75);
  });

  it("classifier payload sends only the task (no conversation history)", async () => {
    const reg = registry();
    await routeTask({ config, registry: reg, task: "write code", classifierTimeoutMs: 1000 });
    const state = (reg.calls[0][1] as { state: Record<string, unknown> }).state;
    assert.deepEqual(Object.keys(state), ["task"]);
  });

  it("classifier missing falls back to default", async () => {
    const reg = registry(undefined, false);
    const r = await routeTask({ config, registry: reg, task: "x", classifierTimeoutMs: 1000 });
    assert.equal(r.source, "default");
    assert.equal(r.model?.id, "openai/gpt-5-mini");
  });

  it("classifier error falls back to default, then parent", async () => {
    const reg = registry(async () => ({ stopReason: "error", errorMessage: "boom" }));
    const r = await routeTask({ config, registry: reg, task: "x", classifierTimeoutMs: 1000 });
    assert.equal(r.source, "default");

    const noDefault: SmartDispatchConfig = { decision: "typesafe/jev-latest", models: config.models };
    const reg2 = registry(undefined, false);
    const r2 = await routeTask({
      config: noDefault,
      registry: reg2,
      task: "x",
      parentModel: { provider: "openrouter", id: "openai/gpt-5-mini", thinkingLevel: "medium" },
      classifierTimeoutMs: 1000,
    });
    assert.equal(r2.source, "parent");
    assert.equal(r2.entry, undefined);
  });

  it("default model not listed in models dispatches with no entry directive", async () => {
    const unlisted: SmartDispatchConfig = {
      decision: "typesafe/jev-latest",
      models: { "openrouter/anthropic/claude-sonnet-5": [{ reasoning: "high", usage: ["x"] }] },
      default: { model: "openrouter/openai/gpt-5-mini", reasoning: "low" },
    };
    const reg = registry(undefined, false);
    const r = await routeTask({ config: unlisted, registry: reg, task: "x", classifierTimeoutMs: 1000 });
    assert.equal(r.source, "default");
    assert.equal(r.model?.id, "openai/gpt-5-mini");
    assert.equal(r.entry, undefined);
  });

  it("default attaches entry only when reasoning matches exactly one entry (second entry)", async () => {
    const multi: SmartDispatchConfig = {
      decision: "typesafe/jev-latest",
      models: {
        "openrouter/openai/gpt-5-mini": [
          { reasoning: "high", usage: ["impl"] },
          { reasoning: "low", usage: ["lookup"] },
        ],
      },
      default: { model: "openrouter/openai/gpt-5-mini", reasoning: "low" },
    };
    const reg = registry(undefined, false);
    const r = await routeTask({ config: multi, registry: reg, task: "x", classifierTimeoutMs: 1000 });
    assert.equal(r.source, "default");
    assert.equal(r.entry?.reasoning, "low");
    assert.equal(r.entry?.reasoning, "low");
  });

  it("default matching no entry attaches no entry directive", async () => {
    const multi: SmartDispatchConfig = {
      decision: "typesafe/jev-latest",
      models: {
        "openrouter/openai/gpt-5-mini": [
          { reasoning: "high", usage: ["impl"] },
          { reasoning: "low", usage: ["lookup"] },
        ],
      },
      default: { model: "openrouter/openai/gpt-5-mini", reasoning: "medium" },
    };
    const reg = registry(undefined, false);
    const r = await routeTask({ config: multi, registry: reg, task: "x", classifierTimeoutMs: 1000 });
    assert.equal(r.source, "default");
    assert.equal(r.entry, undefined);
  });

  it("default matching multiple entries with same reasoning is ambiguous (no entry)", async () => {
    const dup: SmartDispatchConfig = {
      decision: "typesafe/jev-latest",
      models: {
        "openrouter/openai/gpt-5-mini": [
          { reasoning: "low", usage: ["a"] },
          { reasoning: "low", usage: ["b"] },
        ],
      },
      default: { model: "openrouter/openai/gpt-5-mini", reasoning: "low" },
    };
    const reg = registry(undefined, false);
    const r = await routeTask({ config: dup, registry: reg, task: "x", classifierTimeoutMs: 1000 });
    assert.equal(r.entry, undefined);
  });

  it("already-aborted classifier falls through immediately", async () => {
    const reg = registry(() => new Promise(() => {}));
    const ac = new AbortController();
    ac.abort();
    const r = await routeTask({ config, registry: reg, task: "x", signal: ac.signal, classifierTimeoutMs: 1000 });
    assert.equal(r.source, "default");
    assert.equal(reg.calls.length, 0);
    assert.ok(r.notes.some((n) => n.includes("already aborted")));
  });

  it("hanging classifier times out to default", async () => {
    const reg = registry(() => new Promise(() => {}));
    const r = await routeTask({ config, registry: reg, task: "x", classifierTimeoutMs: 30 });
    assert.equal(r.source, "default");
    assert.ok(r.notes.some((n) => n.includes("timed out")), `expected timeout note, got ${JSON.stringify(r.notes)}`);
  });
});
