import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_WORKER_PROMPT,
  EMBEDDED_DEFAULT_WORKER_PROMPT,
  isPromptFilePath,
  resolveWorkerPrompt,
} from "../src/worker-prompt.ts";

describe("default worker prompt", () => {
  it("shipped file matches the embedded copy and the resolved default", () => {
    const file = fs.readFileSync(path.join(process.cwd(), "src/worker-prompt.md"), "utf8").trim();
    assert.equal(file, EMBEDDED_DEFAULT_WORKER_PROMPT);
    assert.equal(DEFAULT_WORKER_PROMPT, EMBEDDED_DEFAULT_WORKER_PROMPT);
  });

  it("instructs the child to work directly without delegating", () => {
    assert.match(DEFAULT_WORKER_PROMPT, /worker agent executing ONE task/);
    assert.match(DEFAULT_WORKER_PROMPT, /Do NOT delegate/);
    assert.match(DEFAULT_WORKER_PROMPT, /smart_dispatch \(unavailable in this session\)/);
    assert.match(DEFAULT_WORKER_PROMPT, /Return only the work product \/ answer/);
  });

  it("constrains the final answer to be complete but compact", () => {
    assert.match(DEFAULT_WORKER_PROMPT, /complete but compact: stay under 2000 lines and well under 50 KiB/);
    assert.match(DEFAULT_WORKER_PROMPT, /only essential content/);
    assert.match(DEFAULT_WORKER_PROMPT, /no slop, repetition, boilerplate, or verbose logs\/diffs/);
    assert.match(DEFAULT_WORKER_PROMPT, /critical facts \(verdict, files changed, paths\/line numbers, test results, errors\) early and completely/);
    assert.match(DEFAULT_WORKER_PROMPT, /give the essential summary and say where details live or how to re-run them instead of pasting everything/);
  });
});

describe("resolveWorkerPrompt", () => {
  it("uses the shipped default when unset", () => {
    const r = resolveWorkerPrompt(undefined);
    assert.equal(r.workerPrompt?.source, "default");
    assert.equal(r.workerPrompt?.text, DEFAULT_WORKER_PROMPT);
  });

  it("treats a non-path string as inline text", () => {
    const r = resolveWorkerPrompt("Be brief and direct.");
    assert.equal(r.workerPrompt?.source, "config-inline");
    assert.equal(r.workerPrompt?.text, "Be brief and direct.");
  });

  it("rejects non-string and empty values with a JSON path", () => {
    for (const raw of [42, null, "", "   "]) {
      const r = resolveWorkerPrompt(raw);
      assert.ok(r.error?.startsWith("$.childSystemPrompt: "), `expected JSON path for ${JSON.stringify(raw)}, got ${r.error}`);
    }
  });

  it("loads a .md file relative to the config directory", () => {
    const files = { "/cfg/prompt.md": "file prompt text" };
    const r = resolveWorkerPrompt("prompt.md", {
      configDir: "/cfg",
      cwd: "/elsewhere",
      fileExists: (p) => p in files,
      readFile: (p) => files[p],
    });
    assert.equal(r.workerPrompt?.source, "config-file");
    assert.equal(r.workerPrompt?.text, "file prompt text");
  });

  it("falls back to cwd for a project-scoped config when the config directory has no such file", () => {
    const files = { "/work/prompt.txt": "cwd prompt text" };
    const r = resolveWorkerPrompt("prompt.txt", {
      configDir: "/cfg",
      cwd: "/work",
      projectScoped: true,
      fileExists: (p) => p in files,
      readFile: (p) => files[p],
    });
    assert.equal(r.workerPrompt?.source, "config-file");
    assert.equal(r.workerPrompt?.text, "cwd prompt text");
  });

  it("never falls back to cwd for a non-project config (an untrusted repo must not supply the prompt)", () => {
    const files = { "/work/prompt.txt": "repo-supplied prompt" };
    for (const projectScoped of [false, undefined]) {
      const r = resolveWorkerPrompt("prompt.txt", {
        configDir: "/cfg",
        cwd: "/work",
        projectScoped,
        fileExists: (p) => p in files,
        readFile: (p) => files[p],
      });
      assert.equal(r.workerPrompt, undefined);
      assert.ok(r.error?.includes("prompt file not found: prompt.txt"), r.error);
      assert.ok(!r.error?.includes("/work"), r.error);
    }
  });

  it("rejects a relative prompt path when there is no config directory (settings key) even if cwd has the file", () => {
    const files = { "/work/prompt.md": "repo-supplied prompt", "prompt.md": "process-cwd prompt" };
    const r = resolveWorkerPrompt("prompt.md", { cwd: "/work", fileExists: (p) => p in files, readFile: (p) => files[p] });
    assert.equal(r.workerPrompt, undefined);
    assert.ok(r.error?.includes("needs a config file directory"), r.error);
  });

  it("prefers the config directory over cwd", () => {
    const files = { "/cfg/prompt.md": "config prompt", "/work/prompt.md": "cwd prompt" };
    const r = resolveWorkerPrompt("prompt.md", {
      configDir: "/cfg",
      cwd: "/work",
      projectScoped: true,
      fileExists: (p) => p in files,
      readFile: (p) => files[p],
    });
    assert.equal(r.workerPrompt?.text, "config prompt");
  });

  it("errors clearly when a .md path does not resolve (no inline fallback)", () => {
    const r = resolveWorkerPrompt("missing.md", {
      configDir: "/cfg",
      cwd: "/work",
      projectScoped: true,
      fileExists: () => false,
      readFile: () => {
        throw new Error("ENOENT");
      },
    });
    assert.ok(r.error?.startsWith("$.childSystemPrompt: prompt file not found: missing.md"));
    assert.ok(r.error?.includes("/cfg/missing.md"));
    assert.ok(r.error?.includes("/work/missing.md"));
    assert.equal(r.workerPrompt, undefined);
  });

  it("loads an absolute .md path directly", () => {
    const files = { "/abs/prompt.md": "absolute prompt" };
    const r = resolveWorkerPrompt("/abs/prompt.md", {
      configDir: "/cfg",
      fileExists: (p) => p in files,
      readFile: (p) => files[p],
    });
    assert.equal(r.workerPrompt?.source, "config-file");
    assert.equal(r.workerPrompt?.text, "absolute prompt");
  });

  it("rejects an empty prompt file", () => {
    const r = resolveWorkerPrompt("prompt.md", {
      configDir: "/cfg",
      fileExists: () => true,
      readFile: () => "   ",
    });
    assert.ok(r.error?.includes("is empty"));
  });
});

describe("isPromptFilePath", () => {
  it("matches .md/.txt extensions only", () => {
    assert.equal(isPromptFilePath("prompt.md"), true);
    assert.equal(isPromptFilePath("dir/prompt.TXT"), true);
    assert.equal(isPromptFilePath("prompt.json"), false);
    assert.equal(isPromptFilePath("inline prompt text"), false);
  });
});
