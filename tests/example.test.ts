import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ACTIONS, DIFFICULTIES } from "../src/actions.ts";
import { validateConfig } from "../src/config.ts";

const raw = JSON.parse(readFileSync(new URL("../examples/smart-dispatch.json", import.meta.url), "utf8"));

describe("examples/smart-dispatch.json", () => {
  it("passes config validation", () => {
    const res = validateConfig(raw);
    assert.equal(res.error, undefined);
    assert.ok(res.config);
  });

  it("covers every action x difficulty cell with a model", () => {
    const actions = validateConfig(raw).config?.actions;
    assert.ok(actions);
    for (const a of ACTIONS) {
      for (const d of DIFFICULTIES) {
        const cell = actions[a]?.[d];
        assert.ok(cell, `missing cell ${a}/${d}`);
        assert.match(cell.model, /^[^/]+\/.+/, `${a}/${d} model must be provider/modelId`);
      }
    }
    assert.deepEqual(Object.keys(actions).sort(), [...ACTIONS].sort());
  });
});
