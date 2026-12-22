import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { safePrompt } from "../src/prompt.ts";

describe("safePrompt", () => {
  it("prefixes a newline when the prompt starts with @ or -", () => {
    assert.equal(safePrompt("@src/foo.ts review"), "\n@src/foo.ts review");
    assert.equal(safePrompt("--help me"), "\n--help me");
    assert.equal(safePrompt("-x"), "\n-x");
  });

  it("leaves other prompts unchanged, including leading-whitespace and mid-text @/-", () => {
    for (const p of ["do the thing", " @terra x", "\n@x", "a -b @c", "", "  - item"]) {
      assert.equal(safePrompt(p), p);
    }
  });
});
