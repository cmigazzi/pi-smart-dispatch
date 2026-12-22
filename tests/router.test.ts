import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveRoute, resolveModelRef, splitRef } from "../src/router.ts";
import type { SmartDispatchConfig } from "../src/config.ts";

const config: SmartDispatchConfig = {
  actions: {
    implement: {
      easy: { model: "openrouter/openai/gpt-5-mini" },
      hard: { model: "openrouter/anthropic/claude-sonnet-5", reasoning: "high" },
    },
    review: { hard: { model: "openrouter/anthropic/claude-opus-5", reasoning: "xhigh" } },
    debug: { easy: { model: "openrouter/ghost/model-x" } },
  },
};

const registry = {
  find: (provider: string, id: string) =>
    provider === "openrouter" && ["anthropic/claude-sonnet-5", "anthropic/claude-opus-5", "openai/gpt-5-mini"].includes(id) ? { provider, id } : undefined,
  getAll: () => [
    { provider: "openrouter", id: "anthropic/claude-sonnet-5" },
    { provider: "openrouter", id: "anthropic/claude-opus-5" },
    { provider: "openrouter", id: "openai/gpt-5-mini" },
  ],
};

describe("splitRef / resolveModelRef", () => {
  it("splits at the first slash", () => {
    assert.deepEqual(splitRef("a/b/c"), { provider: "a", id: "b/c" });
    assert.equal(splitRef("bare"), undefined);
    assert.equal(splitRef("/x"), undefined);
    assert.equal(splitRef("x/"), undefined);
  });
  it("resolves via find, then getAll", () => {
    assert.deepEqual(resolveModelRef("openrouter/openai/gpt-5-mini", registry), { provider: "openrouter", id: "openai/gpt-5-mini" });
    assert.equal(resolveModelRef("openrouter/nope", registry), undefined);
  });
});

describe("resolveRoute table lookup", () => {
  it("cell hit -> config with model and reasoning", () => {
    const r = resolveRoute(config, registry, { action: "implement", difficulty: "hard" });
    assert.equal(r.source, "config");
    assert.deepEqual(r.model, { provider: "openrouter", id: "anthropic/claude-sonnet-5" });
    assert.equal(r.thinking, "high");
    assert.equal(r.error, undefined);
  });
  it("cell without reasoning -> thinking undefined", () => {
    const r = resolveRoute(config, registry, { action: "implement", difficulty: "easy" });
    assert.equal(r.source, "config");
    assert.deepEqual(r.model, { provider: "openrouter", id: "openai/gpt-5-mini" });
    assert.equal(r.thinking, undefined);
  });
  it("missing action -> pi-default with note", () => {
    const r = resolveRoute(config, registry, { action: "plan", difficulty: "easy" });
    assert.equal(r.source, "pi-default");
    assert.equal(r.model, undefined);
    assert.equal(r.thinking, undefined);
    assert.deepEqual(r.notes, ["no config for plan/easy → Pi default model"]);
  });
  it("missing difficulty inside a configured action -> pi-default", () => {
    const r = resolveRoute(config, registry, { action: "review", difficulty: "easy" });
    assert.equal(r.source, "pi-default");
    assert.equal(r.model, undefined);
    assert.match(r.notes[0], /review\/easy/);
  });
  it("no actions at all -> pi-default", () => {
    const r = resolveRoute({}, registry, { action: "find", difficulty: "medium" });
    assert.equal(r.source, "pi-default");
    assert.equal(r.model, undefined);
    assert.match(r.notes[0], /no config for find\/medium/);
  });
  it("unresolvable cell model -> loud error naming the path", () => {
    const r = resolveRoute(config, registry, { action: "debug", difficulty: "easy" });
    assert.equal(r.model, undefined);
    assert.match(r.error ?? "", /actions\.debug\.easy\.model "openrouter\/ghost\/model-x" does not resolve in the model catalog/);
  });
  it("is synchronous: returns a plain object, not a Promise", () => {
    const r = resolveRoute(config, registry, { action: "implement", difficulty: "easy" });
    assert.ok(!(r instanceof Promise));
    assert.equal(typeof (r as unknown as { then?: unknown }).then, "undefined");
  });
});

describe("resolveRoute model override", () => {
  const run = (model: string, reasoning?: string, cfg: SmartDispatchConfig = config) =>
    resolveRoute(cfg, registry, { action: "implement", difficulty: "easy", model, reasoning });

  it("resolves by bare id / last segment / full ref, case-insensitively, ignoring the cell", () => {
    for (const name of ["CLAUDE-OPUS-5", "anthropic/claude-opus-5", "openrouter/anthropic/claude-opus-5"]) {
      const r = run(name);
      assert.equal(r.source, "override", name);
      assert.deepEqual(r.model, { provider: "openrouter", id: "anthropic/claude-opus-5" }, name);
      assert.equal(r.thinking, undefined, name);
      assert.equal(r.error, undefined, name);
    }
  });
  it("unknown model -> error listing known models", () => {
    const r = run("claude-opus");
    assert.equal(r.model, undefined);
    assert.match(r.error ?? "", /unknown model "claude-opus"/);
    assert.match(r.error ?? "", /claude-opus-5/);
  });
  it("model not used in any cell is unknown even if in the registry", () => {
    const r = run("gpt-4");
    assert.match(r.error ?? "", /unknown model/);
  });
  it("ambiguous across models -> error", () => {
    const cfg: SmartDispatchConfig = { actions: { implement: { easy: { model: "openrouter/anthropic/x-1" }, hard: { model: "other/x-1" } } } };
    const r = run("x-1", undefined, cfg);
    assert.match(r.error ?? "", /ambiguous model "x-1"/);
    assert.match(r.error ?? "", /openrouter\/anthropic\/x-1/);
    assert.match(r.error ?? "", /other\/x-1/);
  });
  it("an exact full ref wins over a looser match of another configured ref", () => {
    const cfg: SmartDispatchConfig = { actions: { implement: { easy: { model: "openrouter/anthropic/claude-sonnet-5" }, hard: { model: "anthropic/claude-sonnet-5" } } } };
    const reg = { find: (provider: string, id: string) => (provider === "anthropic" && id === "claude-sonnet-5" ? { provider, id } : undefined) };
    const r = resolveRoute(cfg, reg, { action: "implement", difficulty: "easy", model: "anthropic/claude-sonnet-5" });
    assert.equal(r.error, undefined);
    assert.deepEqual(r.model, { provider: "anthropic", id: "claude-sonnet-5" });
  });
  it("unresolvable in catalog -> error", () => {
    const r = run("model-x");
    assert.match(r.error ?? "", /does not resolve in the catalog/);
    assert.equal(r.model, undefined);
  });
  it("no actions configured -> error", () => {
    const r = run("claude-opus-5", undefined, {});
    assert.match(r.error ?? "", /no models configured/);
    assert.doesNotMatch(r.error ?? "", /known models/);
  });
  it("reasoning is trimmed and lowercased; never inherited from a cell", () => {
    assert.equal(run("claude-sonnet-5", "  HIGH ").thinking, "high");
    assert.equal(run("claude-sonnet-5", "Low").thinking, "low");
    assert.equal(run("claude-sonnet-5").thinking, undefined);
  });
  it("blank reasoning is treated as absent", () => {
    const r = run("claude-sonnet-5", "   ");
    assert.equal(r.thinking, undefined);
    assert.equal(r.error, undefined);
  });
  it("invalid reasoning -> loud error", () => {
    const r = run("claude-sonnet-5", "turbo");
    assert.match(r.error ?? "", /invalid reasoning "turbo"/);
    assert.equal(r.model, undefined);
  });
  it("blank model is treated as absent (falls to table)", () => {
    const r = run("  ");
    assert.equal(r.source, "config");
  });
});

describe("resolveRoute reasoning without model", () => {
  it("is ignored with a note, cell reasoning kept", () => {
    const r = resolveRoute(config, registry, { action: "implement", difficulty: "hard", reasoning: "low" });
    assert.equal(r.source, "config");
    assert.equal(r.thinking, "high");
    assert.ok(r.notes.some((n) => /reasoning "low" ignored/.test(n)));
  });
  it("is ignored on pi-default too", () => {
    const r = resolveRoute(config, registry, { action: "plan", difficulty: "easy", reasoning: "low" });
    assert.equal(r.source, "pi-default");
    assert.equal(r.thinking, undefined);
    assert.ok(r.notes.some((n) => /ignored/.test(n)));
  });
});
