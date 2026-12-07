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

  it("falls back to cwd when the config directory has no such file", () => {
    const files = { "/work/prompt.txt": "cwd prompt text" };
    const r = resolveWorkerPrompt("prompt.txt", {
      configDir: "/cfg",
      cwd: "/work",
      fileExists: (p) => p in files,
      readFile: (p) => files[p],
    });
    assert.equal(r.workerPrompt?.source, "config-file");
    assert.equal(r.workerPrompt?.text, "cwd prompt text");
  });

  it("prefers the config directory over cwd", () => {
    const files = { "/cfg/prompt.md": "config prompt", "/work/prompt.md": "cwd prompt" };
    const r = resolveWorkerPrompt("prompt.md", {
      configDir: "/cfg",
      cwd: "/work",
      fileExists: (p) => p in files,
      readFile: (p) => files[p],
    });
    assert.equal(r.workerPrompt?.text, "config prompt");
  });

  it("errors clearly when a .md path does not resolve (no inline fallback)", () => {
    const r = resolveWorkerPrompt("missing.md", {
      configDir: "/cfg",
      cwd: "/work",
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
