import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ACTIONS, DIFFICULTIES } from "../src/actions.ts";
import {
  DEFAULT_PROGRESS_LINES,
  DEFAULT_PROGRESS_MODE,
  DEFAULT_TOOL_FILTER,
  loadConfig,
  UNCONFIGURED_WARNING,
  resolveProgress,
  resolveToolFilter,
  validateConfig,
} from "../src/config.ts";
import { DEFAULT_WORKER_PROMPT } from "../src/worker-prompt.ts";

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
  it("accepts promptGuidance only as a strict boolean", () => {
    const base = { actions: { implement: { easy: { model: "p/m" } } } };
    assert.equal(validateConfig({ ...base, promptGuidance: false }).config?.promptGuidance, false);
    assert.equal(validateConfig({ ...base, promptGuidance: true }).config?.promptGuidance, true);
    assert.equal(validateConfig(base).config?.promptGuidance, undefined);
    for (const bad of ["false", 0, 1, null, {}, []]) {
      const r = validateConfig({ ...base, promptGuidance: bad });
      assert.equal(r.config, undefined);
      assert.equal(r.error, "$.promptGuidance: must be a boolean");
    }
  });

  it("accepts childSystemPrompt as inline text and as a file path", () => {
    const inline = validateConfig({ actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt: "Be brief." });
    assert.equal(inline.error, undefined);
    assert.equal(inline.config?.childSystemPrompt, "Be brief.");
    const file = validateConfig({ actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt: "prompts/worker.md" });
    assert.equal(file.error, undefined);
    assert.equal(file.config?.childSystemPrompt, "prompts/worker.md");
  });

  it("rejects non-string and empty childSystemPrompt with a JSON path", () => {
    for (const childSystemPrompt of [42, null, "", "   ", {}]) {
      const { config, error } = validateConfig({ actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt });
      assert.equal(config, undefined);
      assert.ok(error?.startsWith("$.childSystemPrompt: "), `expected JSON path, got ${error}`);
    }
  });

  it("accepts an explicit empty tools allowlist (maps to --no-tools)", () => {
    const { config, error } = validateConfig({ actions: { implement: { easy: { model: "p/m" } } }, tools: [] });
    assert.equal(error, undefined);
    assert.deepEqual(config?.tools, []);
  });

  const cell = { model: "p/m" };
  it("accepts a full actions table", () => {
    const actions: Record<string, Record<string, unknown>> = {};
    for (const a of ACTIONS) actions[a] = Object.fromEntries(DIFFICULTIES.map((d) => [d, { model: "openrouter/x/y", reasoning: "high" }]));
    const { config, error } = validateConfig({ actions });
    assert.equal(error, undefined);
    assert.deepEqual(config?.actions, actions);
  });

  it("accepts sparse actions and cells without reasoning", () => {
    const { config, error } = validateConfig({ actions: { debug: { hard: { model: "p/m", reasoning: "xhigh" } }, find: { easy: cell } } });
    assert.equal(error, undefined);
    assert.deepEqual(config?.actions, { debug: { hard: { model: "p/m", reasoning: "xhigh" } }, find: { easy: { model: "p/m" } } });
    assert.equal(config?.actions?.find?.easy?.reasoning, undefined);
  });

  it("accepts a config without actions", () => {
    const { config, error } = validateConfig({});
    assert.equal(error, undefined);
    assert.deepEqual(config, {});
  });

  const bad: [string, unknown, string][] = [
    ["unknown action", { actions: { cook: { easy: cell } } }, '$.actions.cook: unknown action "cook" (valid: find|search|implement|debug|plan|specify|design|review|audit|report)'],
    ["unknown difficulty", { actions: { find: { trivial: cell } } }, '$.actions.find.trivial: unknown difficulty "trivial" (valid: easy|medium|hard)'],
    ["model without slash", { actions: { find: { easy: { model: "nomodel" } } } }, '$.actions.find.easy.model: required "provider/modelId" string'],
    ["model empty model part", { actions: { find: { easy: { model: "p/" } } } }, '$.actions.find.easy.model: required "provider/modelId" string'],
    ["missing model", { actions: { find: { easy: { reasoning: "low" } } } }, '$.actions.find.easy.model: required "provider/modelId" string'],
    ["bad reasoning", { actions: { find: { easy: { model: "p/m", reasoning: "ultra" } } } }, "$.actions.find.easy.reasoning: must be one of off|minimal|low|medium|high|xhigh|max"],
    ["unknown cell field", { actions: { find: { easy: { model: "p/m", usage: ["x"] } } } }, "$.actions.find.easy.usage: unknown field (strict)"],
    ["non-object cell", { actions: { find: { easy: "p/m" } } }, "$.actions.find.easy: expected object"],
    ["empty actions object", { actions: {} }, "$.actions: must be a non-empty object"],
    ["non-object actions", { actions: [] }, "$.actions: must be a non-empty object"],
    ["empty action object", { actions: { find: {} } }, "$.actions.find: must be a non-empty object"],
    ["unknown top field", { bogus: 1 }, "$.bogus: unknown field (strict)"],
    ["removed aliases field", { aliases: {} }, "$.aliases: unknown field (strict)"],
  ];
  for (const [name, raw, expected] of bad) {
    it(`rejects ${name} with a JSON path and no throw`, () => {
      const { config, error } = validateConfig(raw);
      assert.equal(config, undefined);
      assert.equal(error, expected);
    });
  }

  it("rejects __proto__ as an action or difficulty key", () => {
    const a = validateConfig({ actions: JSON.parse('{"__proto__": {"easy": {"model": "p/m"}}, "find": {"easy": {"model": "p/m"}}}') });
    assert.equal(a.config, undefined);
    assert.ok(a.error?.startsWith("$.actions.__proto__: "), a.error);
    const d = validateConfig({ actions: { find: JSON.parse('{"__proto__": {"model": "p/m"}}') } });
    assert.equal(d.config, undefined);
    assert.ok(d.error?.startsWith("$.actions.find.__proto__: "), d.error);
  });

  it("rejects the old usage-based keys with specific removed-field messages", () => {
    const old = { reasoning: "low", usage: ["x"] };
    assert.equal(
      validateConfig({ models: { "p/m": [old] } }).error,
      '$.models: removed — assign models per action: "actions": { "<action>": { "<easy|medium|hard>": { "model", "reasoning" } } } (see README "Config reference")',
    );
    assert.equal(validateConfig({ decision: "p/m" }).error, "$.decision: removed — the classifier no longer exists; the orchestrator chooses action and difficulty");
    assert.equal(validateConfig({ default: { model: "p/m", reasoning: "low" } }).error, "$.default: removed — a missing action/difficulty now runs on the Pi default model");
    assert.match(validateConfig({ decision: "p/m", models: {}, default: {}, actions: {} }).error ?? "", /^\$\.(decision|models|default): removed/);
  });

  it("rejects the removed timeoutMs key with a specific message", () => {
    assert.equal(validateConfig({ timeoutMs: 300000 }).error, "$.timeoutMs: removed — children now run until they finish; abort the dispatch to stop one");
  });

  it("rejects removed context fields as unknown/removed top-level keys", () => {
    for (const field of ["contextMode", "inheritTurns", "classifierContext"]) {
      const r = validateConfig({ [field]: "x" });
      assert.match(r.error ?? "", new RegExp(`^\\$\\.${field}: unknown field \\(strict\\): "${field}" was removed`));
    }
  });
});

describe("progress config", () => {
  const base = { actions: { implement: { easy: { model: "p/m" } } } };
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

describe("toolFilter config", () => {
  const base = { actions: { implement: { easy: { model: "p/m" } } } };

  it("defaults to enabled, edit/write off, and jsonCompact off for read and bash", () => {
    const { config, error } = validateConfig(base);
    assert.equal(error, undefined);
    assert.equal(config?.toolFilter, undefined, "absent toolFilter stays absent on the validated config");
    assert.deepEqual(resolveToolFilter(config), DEFAULT_TOOL_FILTER);
    assert.deepEqual(resolveToolFilter(undefined), DEFAULT_TOOL_FILTER);
    assert.deepEqual(resolveToolFilter(null as any), {
      enabled: true,
      jsonCompact: true,
      jsonCompactPerTool: { read: false, bash: false },
      perTool: { read: true, bash: true, grep: true, ls: true, find: true, edit: false, write: false },
    });
  });

  it("accepts explicit flags and per-tool overrides, merged over defaults", () => {
    const { config, error } = validateConfig({
      ...base,
      toolFilter: { enabled: false, jsonCompact: false, jsonCompactPerTool: { read: true, grep: false }, perTool: { bash: false, edit: true } },
    });
    assert.equal(error, undefined);
    assert.deepEqual(config?.toolFilter, {
      enabled: false,
      jsonCompact: false,
      jsonCompactPerTool: { read: true, grep: false },
      perTool: { bash: false, edit: true },
    });
    const resolved = resolveToolFilter(config);
    assert.equal(resolved.enabled, false);
    assert.equal(resolved.jsonCompact, false);
    assert.deepEqual(resolved.jsonCompactPerTool, { read: true, bash: false, grep: false });
    assert.equal(resolved.perTool.bash, false);
    assert.equal(resolved.perTool.edit, true);
    assert.equal(resolved.perTool.read, true);
    assert.equal(resolved.perTool.write, false);
  });

  it("still accepts the deprecated no-op flags (old configs load) but drops them from the resolved filter", () => {
    const toolFilter = { enabled: true, marker: false, ansi: false, crlf: false, blankLines: false, adjacentDedup: false, perTool: { bash: false } };
    const { config, error } = validateConfig({ ...base, toolFilter });
    assert.equal(error, undefined);
    assert.deepEqual(config?.toolFilter, toolFilter);
    const resolved = resolveToolFilter(config);
    for (const dead of ["marker", "ansi", "crlf", "blankLines", "adjacentDedup"]) assert.equal(dead in resolved, false, dead);
    assert.equal(resolved.perTool.bash, false);
    assert.equal(resolved.jsonCompact, true);
  });

  it("preserves per-tool overrides for prototype-named tools", () => {
    const toolFilter = JSON.parse('{"perTool":{"__proto__":false,"constructor":false},"jsonCompactPerTool":{"__proto__":false}}');
    const { config, error } = validateConfig({ ...base, toolFilter });
    assert.equal(error, undefined);
    const resolved = resolveToolFilter(config);
    assert.equal(Object.hasOwn(resolved.perTool, "__proto__"), true);
    assert.equal(resolved.perTool["__proto__"], false);
    assert.equal(resolved.perTool.constructor, false);
    assert.equal(Object.hasOwn(resolved.jsonCompactPerTool, "__proto__"), true);
    assert.equal(Object.hasOwn(resolveToolFilter().perTool, "constructor"), false);
  });

  it("strictly rejects unknown keys inside toolFilter with $.toolFilter.<key>", () => {
    const { config, error } = validateConfig({ ...base, toolFilter: { enabled: true, bogus: 1 } });
    assert.equal(config, undefined);
    assert.ok(error?.startsWith("$.toolFilter.bogus: "), error);
  });

  it("rejects non-boolean flags and perTool values with JSON paths", () => {
    for (const [toolFilter, path] of [
      [{ enabled: "yes" }, "$.toolFilter.enabled"],
      [{ marker: 1 }, "$.toolFilter.marker"],
      [{ ansi: null }, "$.toolFilter.ansi"],
      [{ jsonCompact: "no" }, "$.toolFilter.jsonCompact"],
      [{ jsonCompactPerTool: { read: 1 } }, "$.toolFilter.jsonCompactPerTool.read"],
      [{ jsonCompactPerTool: { "": true } }, "$.toolFilter.jsonCompactPerTool"],
      [{ jsonCompactPerTool: ["read"] }, "$.toolFilter.jsonCompactPerTool"],
      [{ perTool: { bash: "no" } }, "$.toolFilter.perTool.bash"],
      [{ perTool: { "": true } }, "$.toolFilter.perTool"],
      [{ perTool: ["bash"] }, "$.toolFilter.perTool"],
      ["on", "$.toolFilter"],
      [42, "$.toolFilter"],
    ] as [unknown, string][]) {
      const { config, error } = validateConfig({ ...base, toolFilter });
      assert.equal(config, undefined, JSON.stringify(toolFilter));
      assert.ok(error?.startsWith(`${path}: `), `${JSON.stringify(toolFilter)} -> ${error}`);
    }
  });
});

describe("loadConfig", () => {
  const good = JSON.stringify({ actions: { implement: { easy: { model: "p/m" } } } });

  it("prefers the dev override over everything", () => {
    const f = fakeFs({ "/dev.json": good, "/agent/smart-dispatch.json": JSON.stringify({ decision: "bad" }) });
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
    assert.equal(r.status, "ok");
    assert.equal(r.status === "ok" && r.unconfigured, true);
    assert.ok(r.warnings.some((w) => w.includes("untrusted")));
    assert.ok(r.warnings.includes(UNCONFIGURED_WARNING));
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
      settingsValue: { actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt: "Inline worker prompt." },
    });
    assert.equal(r.status, "ok");
    if (r.status === "ok") {
      assert.equal(r.workerPrompt.source, "config-inline");
      assert.equal(r.workerPrompt.text, "Inline worker prompt.");
    }
  });

  it("resolves childSystemPrompt from a file relative to the config file", () => {
    const cfg = JSON.stringify({ actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt: "prompt.md" });
    const f = fakeFs({ "/dev.json": cfg, "/prompt.md": "file worker prompt" });
    const r = loadConfig({ flagPath: "/dev.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "ok");
    if (r.status === "ok") {
      assert.equal(r.workerPrompt.source, "config-file");
      assert.equal(r.workerPrompt.text, "file worker prompt");
    }
  });

  it("reports a clear config error when the childSystemPrompt file is missing", () => {
    const cfg = JSON.stringify({ actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt: "gone.md" });
    const f = fakeFs({ "/dev.json": cfg });
    const r = loadConfig({ flagPath: "/dev.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r.status, "error");
    assert.match(r.status === "error" ? r.message : "", /Invalid smart-dispatch config.*\$\.childSystemPrompt: prompt file not found: gone\.md/);
  });

  it("resolves a relative childSystemPrompt from cwd only for a trusted project config", () => {
    const cfg = JSON.stringify({ actions: { implement: { easy: { model: "p/m" } } }, childSystemPrompt: "prompt.md" });
    const project = fakeFs({ "/proj/.pi/smart-dispatch.json": cfg, "/proj/prompt.md": "repo prompt" });
    const ok = loadConfig({ cwd: "/proj", projectTrusted: true, fileExists: project.exists, readFile: project.read });
    assert.equal(ok.status, "ok");
    if (ok.status === "ok") assert.equal(ok.workerPrompt.text, "repo prompt");

    // Agent-dir config + a same-named file in the (untrusted) repo cwd: must not be picked up.
    const agent = fakeFs({ "/agent/smart-dispatch.json": cfg, "/proj/prompt.md": "repo prompt" });
    const bad = loadConfig({ agentDir: "/agent", cwd: "/proj", fileExists: agent.exists, readFile: agent.read });
    assert.equal(bad.status, "error");
    assert.match(bad.status === "error" ? bad.message : "", /\$\.childSystemPrompt: prompt file not found: prompt\.md/);

    // Settings-key config has no directory of its own and must not use cwd either.
    const viaSettings = loadConfig({ settingsValue: JSON.parse(cfg), cwd: "/proj", fileExists: agent.exists, readFile: agent.read });
    assert.equal(viaSettings.status, "error");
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
  });

  it("with no config anywhere returns an ok built-in result with a warning (no error)", () => {
    const r = loadConfig({});
    assert.equal(r.status, "ok");
    if (r.status !== "ok") return;
    assert.equal(r.source, "built-in");
    assert.equal(r.unconfigured, true);
    assert.deepEqual(r.config, {});
    assert.deepEqual(r.warnings, [UNCONFIGURED_WARNING]);
    assert.equal(UNCONFIGURED_WARNING, "no smart-dispatch.json found; action routing off, children run on the Pi default model");
    assert.equal(r.workerPrompt.source, "default");
    assert.equal(r.workerPrompt.text, DEFAULT_WORKER_PROMPT);
  });

  it("does not flag a real config as unconfigured", () => {
    const r = loadConfig({ settingsValue: JSON.parse(good) });
    assert.equal(r.status === "ok" && r.unconfigured, undefined);
    assert.deepEqual(r.warnings, []);
  });

  it("still errors loudly for an existing invalid file or a missing explicit override", () => {
    const f = fakeFs({ "/agent/smart-dispatch.json": JSON.stringify({ actions: {} }), "/proj/.pi/smart-dispatch.json": "{nope" });
    const r1 = loadConfig({ agentDir: "/agent", fileExists: f.exists, readFile: f.read });
    assert.equal(r1.status, "error");
    assert.match(r1.status === "error" ? r1.message : "", /\$\.actions/);
    const r2 = loadConfig({ cwd: "/proj", projectTrusted: true, fileExists: f.exists, readFile: f.read });
    assert.equal(r2.status, "error");
    const r3 = loadConfig({ flagPath: "/missing.json", fileExists: f.exists, readFile: f.read });
    assert.equal(r3.status, "error");
    assert.match(r3.status === "error" ? r3.message : "", /not found/);
  });
});
