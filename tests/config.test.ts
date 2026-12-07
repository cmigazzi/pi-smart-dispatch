import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_PROGRESS_LINES, DEFAULT_PROGRESS_MODE, loadConfig, resolveProgress, validateConfig } from "../src/config.ts";

function fakeFs(files: Record<string, string>) {
  return {
    exists: (p: string) => p in files,
    read: (p: string) => {
      if (!(p in files)) throw new Error(`ENOENT ${p}`);
      return files[p];
    },
  };
}

describe("validateConfig", () => {
  it("accepts childSystemPrompt as inline text and as a file path", () => {
    const inline = validateConfig({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, childSystemPrompt: "Be brief." });
    assert.equal(inline.error, undefined);
    assert.equal(inline.config?.childSystemPrompt, "Be brief.");
    const file = validateConfig({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, childSystemPrompt: "prompts/worker.md" });
    assert.equal(file.error, undefined);
    assert.equal(file.config?.childSystemPrompt, "prompts/worker.md");
  });

  it("rejects non-string and empty childSystemPrompt with a JSON path", () => {
    for (const childSystemPrompt of [42, null, "", "   ", {}]) {
      const { config, error } = validateConfig({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, childSystemPrompt });
      assert.equal(config, undefined);
      assert.ok(error?.startsWith("$.childSystemPrompt: "), `expected JSON path, got ${error}`);
    }
  });

  it("accepts an explicit empty tools allowlist (maps to --no-tools)", () => {
    const { config, error } = validateConfig({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, tools: [] });
    assert.equal(error, undefined);
    assert.deepEqual(config?.tools, []);
  });

  it("accepts the bundled example", () => {
    const example = JSON.parse(fs.readFileSync(path.join(process.cwd(), "examples/smart-dispatch.json"), "utf8"));
    const { config, error } = validateConfig(example);
    assert.equal(error, undefined);
    assert.ok(config);
  });

  const bad: [string, unknown][] = [
    ["missing decision", { models: { "p/m": [{ reasoning: "low", usage: ["x"] }] } }],
    ["decision without slash", { decision: "nomodel", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] } }],
    ["empty usage", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: [] }] } }],
    ["bad reasoning", { decision: "p/m", models: { "p/m": [{ reasoning: "ultra", usage: ["x"] }] } }],
    ["removed entry context field", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"], context: "always inherit" }] } }],
    ["removed entry context null field", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"], context: null }] } }],
    ["unknown top field", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, bogus: 1 }],
    ["unknown entry field", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"], nope: 1 }] } }],
    ["decision empty model part", { decision: "p/", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] } }],
    ["decision empty provider", { decision: "/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] } }],
    ["empty model key", { decision: "p/m", models: { "": [{ reasoning: "low", usage: ["x"] }] } }],
    ["removed top-level contextMode", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, contextMode: "isolate" }],
    ["removed top-level inheritTurns", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, inheritTurns: 10 }],
    ["removed top-level classifierContext", { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, classifierContext: "task+recent" }],
    ["empty models", { decision: "p/m", models: {} }],
  ];
  for (const [name, raw] of bad) {
    it(`rejects ${name} with a JSON path and no throw`, () => {
      const { config, error } = validateConfig(raw);
      assert.equal(config, undefined);
      assert.ok(error && error.startsWith("$"), `expected JSON path, got ${error}`);
    });
  }

  it("removed fields fail with a clear removed-field error", () => {
    const entry = validateConfig({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"], context: "inherit" }] } });
    assert.match(entry.error ?? "", /^\$\.models\["p\/m"\]\[0\]\.context: unknown field \(strict\): "context" was removed/);
    assert.match(entry.error ?? "", /fresh context/);
    for (const field of ["contextMode", "inheritTurns", "classifierContext"]) {
      const r = validateConfig({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, [field]: "x" });
      assert.match(r.error ?? "", new RegExp(`^\\$\\.${field}: unknown field \\(strict\\): "${field}" was removed`));
    }
  });
});

describe("progress config", () => {
  const base = { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] } };
  it("defaults to tail/15 when progress is absent", () => {
    const { config, error } = validateConfig(base);
    assert.equal(error, undefined);
    assert.deepEqual(resolveProgress(config), { mode: DEFAULT_PROGRESS_MODE, lines: DEFAULT_PROGRESS_LINES });
    assert.deepEqual(resolveProgress(undefined), { mode: "tail", lines: 15 });
    assert.deepEqual(resolveProgress(null as any), { mode: "tail", lines: 15 });
  });

  it("accepts explicit mode/lines and partial progress", () => {
    assert.deepEqual(resolveProgress(validateConfig({ ...base, progress: { mode: "compact", lines: 8 } }).config), { mode: "compact", lines: 8 });
    assert.deepEqual(resolveProgress(validateConfig({ ...base, progress: { mode: "off" } }).config), { mode: "off", lines: 15 });
    assert.deepEqual(resolveProgress(validateConfig({ ...base, progress: { lines: 40 } }).config), { mode: "tail", lines: 40 });
    assert.deepEqual(resolveProgress(validateConfig({ ...base, progress: {} }).config), { mode: "tail", lines: 15 });
    assert.deepEqual(resolveProgress(validateConfig({ ...base, progress: { lines: 5 } }).config), { mode: "tail", lines: 5 });
  });

  it("strictly rejects unknown keys inside progress with $.progress.<key>", () => {
    const { config, error } = validateConfig({ ...base, progress: { mode: "tail", bogus: 1 } });
    assert.equal(config, undefined);
    assert.ok(error?.startsWith("$.progress.bogus: "), error);
  });

  it("rejects invalid mode and out-of-range / non-integer lines with JSON paths", () => {
    for (const [progress, path] of [
      [{ mode: "verbose" }, "$.progress.mode"],
      [{ mode: 42 }, "$.progress.mode"],
      [{ lines: 4 }, "$.progress.lines"],
      [{ lines: 41 }, "$.progress.lines"],
      [{ lines: 15.5 }, "$.progress.lines"],
      [{ lines: "15" }, "$.progress.lines"],
      ["tail", "$.progress"],
      [42, "$.progress"],
    ] as [unknown, string][]) {
      const { config, error } = validateConfig({ ...base, progress });
      assert.equal(config, undefined, JSON.stringify(progress));
      assert.ok(error?.startsWith(`${path}: `), `${JSON.stringify(progress)} -> ${error}`);
    }
  });
});

describe("loadConfig", () => {
  const good = JSON.stringify({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] } });

  it("prefers the dev override over everything", () => {
    const f = fakeFs({ "/dev.json": good, "/agent/smart-dispatch.json": JSON.stringify({ decision: "bad", models: {} }) });
    const r = loadConfig({ flagPath: "/dev.json", agentDir: "/agent", fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "ok");
    assert.equal(r.source, "dev override /dev.json");
  });

  it("honors the env override", () => {
    const f = fakeFs({ "/env.json": good });
    const r = loadConfig({ envPath: "/env.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "ok");
  });

  it("ignores an untrusted project file with a warning", () => {
    const f = fakeFs({ "/proj/.pi/smart-dispatch.json": good });
    const r = loadConfig({ cwd: "/proj", projectTrusted: false, fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "error");
    assert.ok(r.warnings.some((w) => w.includes("untrusted")));
  });

  it("uses a trusted project file", () => {
    const f = fakeFs({ "/proj/.pi/smart-dispatch.json": good });
    const r = loadConfig({ cwd: "/proj", projectTrusted: true, fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "ok");
  });

  it("falls back to the settings smart-dispatch key", () => {
    const r = loadConfig({ settingsValue: JSON.parse(good) });
    assert.equal(r.status, "ok");
  });

  it("resolves childSystemPrompt inline text from the settings value", () => {
    const r = loadConfig({
      settingsValue: { decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, childSystemPrompt: "Inline worker prompt." },
    });
    assert.equal(r.status, "ok");
    if (r.status === "ok") {
      assert.equal(r.workerPrompt.source, "config-inline");
      assert.equal(r.workerPrompt.text, "Inline worker prompt.");
    }
  });

  it("resolves childSystemPrompt from a file relative to the config file", () => {
    const cfg = JSON.stringify({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, childSystemPrompt: "prompt.md" });
    const f = fakeFs({ "/dev.json": cfg, "/prompt.md": "file worker prompt" });
    const r = loadConfig({ flagPath: "/dev.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "ok");
    if (r.status === "ok") {
      assert.equal(r.workerPrompt.source, "config-file");
      assert.equal(r.workerPrompt.text, "file worker prompt");
    }
  });

  it("reports a clear config error when the childSystemPrompt file is missing", () => {
    const cfg = JSON.stringify({ decision: "p/m", models: { "p/m": [{ reasoning: "low", usage: ["x"] }] }, childSystemPrompt: "gone.md" });
    const f = fakeFs({ "/dev.json": cfg });
    const r = loadConfig({ flagPath: "/dev.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "error");
    assert.match(r.status === "error" ? r.message : "", /Invalid smart-dispatch config.*\$\.childSystemPrompt: prompt file not found: gone\.md/);
  });

  it("uses the shipped default worker prompt when childSystemPrompt is unset", () => {
    const r = loadConfig({ settingsValue: JSON.parse(good) });
    assert.equal(r.status, "ok");
    if (r.status === "ok") {
      assert.equal(r.workerPrompt.source, "default");
      assert.match(r.workerPrompt.text, /worker agent executing ONE task/);
    }
  });

  it("reports invalid JSON and missing config without throwing", () => {
    const f = fakeFs({ "/bad.json": "{nope" });
    const r1 = loadConfig({ flagPath: "/bad.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r1.status, "error");
    assert.match(r1.status === "error" ? r1.message : "", /not valid JSON/);
    const r2 = loadConfig({});
    assert.equal(r2.status, "error");
    assert.match(r2.status === "error" ? r2.message : "", /No smart-dispatch config/);
  });
});
