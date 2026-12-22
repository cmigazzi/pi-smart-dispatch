import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ACTIONS, DIFFICULTIES } from "../src/actions.ts";

const root = resolve(import.meta.dirname, "..");
const skillPath = resolve(root, "skills/smart-dispatch/SKILL.md");
const text = readFileSync(skillPath, "utf8");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));

describe("smart-dispatch skill", () => {
  it("has frontmatter with the skill name", () => {
    const m = text.match(/^---\n([\s\S]*?)\n---\n/);
    assert.ok(m, "frontmatter present");
    assert.match(m[1], /^name: smart-dispatch$/m);
    assert.match(m[1], /^description: /m);
  });

  for (const a of ACTIONS) {
    it(`lists action ${a} as a table row`, () => {
      assert.match(text, new RegExp(`^\\| \`${a}\` \\|`, "m"));
    });
  }

  for (const d of DIFFICULTIES) {
    it(`describes difficulty ${d}`, () => {
      assert.match(text, new RegExp(`^- \`${d}\`: `, "m"));
    });
  }

  it("has no classifier-era wording", () => {
    assert.doesNotMatch(text, /classifier/i);
    assert.doesNotMatch(text, /probabilit/i);
  });

  it("is registered in package.json and exists on disk", () => {
    assert.ok(pkg.pi.skills.includes("./skills"));
    assert.ok(existsSync(resolve(root, "./skills", "smart-dispatch", "SKILL.md")));
  });
});
