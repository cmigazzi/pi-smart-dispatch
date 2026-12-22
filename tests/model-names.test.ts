import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { configuredModelRefs, modelNames } from "../src/model-names.ts";

describe("modelNames", () => {
  it("returns full ref, bare id (after first /) and last segment, lowercased and deduplicated", () => {
    assert.deepEqual(modelNames("OpenRouter/Anthropic/Claude-Opus-5"), ["openrouter/anthropic/claude-opus-5", "anthropic/claude-opus-5", "claude-opus-5"]);
    assert.deepEqual(modelNames("p/m"), ["p/m", "m"]);
    assert.deepEqual(modelNames("Bare-Model"), ["bare-model"]);
  });
});

describe("configuredModelRefs", () => {
  it("collects unique refs from action cells in order", () => {
    assert.deepEqual(
      configuredModelRefs({
        actions: {
          implement: { easy: { model: "p/a" }, hard: { model: "p/b", reasoning: "high" } },
          review: { easy: { model: "p/a" } },
        },
      }),
      ["p/a", "p/b"],
    );
  });
  it("is empty without actions", () => {
    assert.deepEqual(configuredModelRefs({}), []);
    assert.deepEqual(configuredModelRefs({ actions: {} }), []);
  });
});
