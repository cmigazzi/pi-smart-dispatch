import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ACTION_SUMMARIES, ACTIONS, DIFFICULTIES, isAction, isDifficulty } from "../src/actions.ts";

describe("action vocabulary", () => {
  it("has the exact actions and difficulties, without duplicates", () => {
    assert.deepEqual([...ACTIONS], ["find", "search", "implement", "debug", "plan", "specify", "design", "review", "audit", "report"]);
    assert.deepEqual([...DIFFICULTIES], ["easy", "medium", "hard"]);
    assert.equal(new Set(ACTIONS).size, ACTIONS.length);
    assert.equal(new Set(DIFFICULTIES).size, DIFFICULTIES.length);
  });

  it("gives every action a non-empty summary and nothing else", () => {
    assert.deepEqual(Object.keys(ACTION_SUMMARIES).sort(), [...ACTIONS].sort());
    for (const a of ACTIONS) assert.ok(ACTION_SUMMARIES[a].trim().length > 0, a);
  });

  it("isAction / isDifficulty accept only exact vocabulary strings", () => {
    for (const a of ACTIONS) assert.equal(isAction(a), true);
    for (const d of DIFFICULTIES) assert.equal(isDifficulty(d), true);
    for (const x of ["", "Find", "easy", "toString", "__proto__", 1, null, undefined, {}, []]) assert.equal(isAction(x), false, String(x));
    for (const x of ["", "Easy", "find", "constructor", 1, null, undefined, {}, []]) assert.equal(isDifficulty(x), false, String(x));
  });
});
