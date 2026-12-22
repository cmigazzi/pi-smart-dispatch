import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import toolFilterExtension, {
  defaultToolFilterExtensionConfig,
  handleToolResult,
  isToolFilterEnabledForTool,
  loadToolFilterExtensionConfig,
  parseToolFilterExtensionConfig,
  type ToolFilterExtensionConfig,
} from "../src/tool-filter-extension.ts";

const ESC = "\x1b";

function cfg(over: Partial<ToolFilterExtensionConfig> = {}): ToolFilterExtensionConfig {
  return { ...defaultToolFilterExtensionConfig(), ...over };
}

function captureHandler(env: Record<string, string | undefined>) {
  const savedChild = process.env.SMART_DISPATCH_CHILD;
  const savedCfg = process.env.SMART_DISPATCH_TOOL_FILTER_CONFIG;
  if (env.SMART_DISPATCH_CHILD === undefined) delete process.env.SMART_DISPATCH_CHILD;
  else process.env.SMART_DISPATCH_CHILD = env.SMART_DISPATCH_CHILD;
  if (env.SMART_DISPATCH_TOOL_FILTER_CONFIG === undefined) delete process.env.SMART_DISPATCH_TOOL_FILTER_CONFIG;
  else process.env.SMART_DISPATCH_TOOL_FILTER_CONFIG = env.SMART_DISPATCH_TOOL_FILTER_CONFIG;
  try {
    let handler: ((e: any) => any) | undefined;
    let registrations = 0;
    const pi = {
      on: (event: string, h: (e: any) => any) => {
        assert.equal(event, "tool_result");
        handler = h;
        registrations++;
      },
    };
    toolFilterExtension(pi as any);
    return { handler, registrations };
  } finally {
    if (savedChild === undefined) delete process.env.SMART_DISPATCH_CHILD;
    else process.env.SMART_DISPATCH_CHILD = savedChild;
    if (savedCfg === undefined) delete process.env.SMART_DISPATCH_TOOL_FILTER_CONFIG;
    else process.env.SMART_DISPATCH_TOOL_FILTER_CONFIG = savedCfg;
  }
}

describe("tool-filter extension gate", () => {
  it("registers the handler only when SMART_DISPATCH_CHILD=1 (never in the parent)", () => {
    assert.equal(captureHandler({ SMART_DISPATCH_CHILD: undefined }).registrations, 0);
    assert.equal(captureHandler({ SMART_DISPATCH_CHILD: "0" }).registrations, 0);
    const child = captureHandler({ SMART_DISPATCH_CHILD: "1" });
    assert.equal(child.registrations, 1);
    assert.equal(typeof child.handler, "function");
  });

  it("registers nothing else: no smart_dispatch tool, no commands", () => {
    const saved = process.env.SMART_DISPATCH_CHILD;
    process.env.SMART_DISPATCH_CHILD = "1";
    try {
      const calls: string[] = [];
      const pi: any = new Proxy({}, { get: (_t, k) => (...a: unknown[]) => void calls.push(String(k)) });
      // Proxy fabricates every method; assert only `on` was invoked.
      toolFilterExtension(pi);
      assert.deepEqual(calls, ["on"]);
    } finally {
      if (saved === undefined) delete process.env.SMART_DISPATCH_CHILD;
      else process.env.SMART_DISPATCH_CHILD = saved;
    }
  });
});

describe("handleToolResult", () => {
  it("returns undefined (no-op) when nothing is stripped", () => {
    const r = handleToolResult({ toolName: "bash", content: [{ type: "text", text: "clean\n" }], isError: false }, cfg());
    assert.equal(r, undefined);
  });

  it("compacts JSON without adding a marker even when savings are large", () => {
    const json = `{\n${" ".repeat(120)}"n": 9007199254740993\n}`;
    const r = handleToolResult({ toolName: "grep", content: [{ type: "text", text: json }], isError: false }, cfg());
    assert.ok(r);
    assert.equal((r.content[0] as any).text, '{"n":9007199254740993}');
  });

  it("leaves error results unchanged even when they look like JSON or contain SGR", () => {
    for (const text of [`${ESC}[31mError${ESC}[0m  \r\n`, '{\n "error": 42\n}']) {
      assert.equal(handleToolResult({ toolName: "bash", content: [{ type: "text", text }], isError: true }, cfg()), undefined);
    }
  });

  it("returns structuredContent unchanged when replacing text", () => {
    const structuredContent = { output: '{\n "x": 1\n}' };
    const r = handleToolResult(
      { toolName: "grep", content: [{ type: "text", text: structuredContent.output }], structuredContent, isError: false },
      cfg(),
    );
    assert.ok(r);
    assert.equal((r.content[0] as any).text, '{"x":1}');
    assert.equal(r.structuredContent, structuredContent);
  });

  it("skips null structuredContent because the Pi agent loop would drop it", () => {
    const content = [{ type: "text", text: '{\n "x": 1\n}' }];
    assert.equal(handleToolResult({ toolName: "grep", content, structuredContent: null }, cfg()), undefined);
  });

  it("preserves non-text parts untouched while filtering text parts", () => {
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const r = handleToolResult(
      { toolName: "grep", content: [image, { type: "text", text: '{\n "x": 1\n}' }], isError: false }, cfg(),
    );
    assert.ok(r);
    assert.equal(r.content[0], image);
    assert.equal((r.content[1] as any).text, '{"x":1}');
  });

  it("never compacts read/bash JSON by default (worker must see the bytes on disk)", () => {
    const content = [{ type: "text", text: '{\n  "x": 1\n}\n' }];
    assert.equal(handleToolResult({ toolName: "read", content }, cfg()), undefined);
    assert.equal(handleToolResult({ toolName: "bash", content }, cfg()), undefined);
    assert.ok(handleToolResult({ toolName: "grep", content }, cfg()));
  });

  it("jsonCompactPerTool can opt read back in, and jsonCompact: false disables every tool", () => {
    const content = [{ type: "text", text: '{\n  "x": 1\n}' }];
    const optIn = parseToolFilterExtensionConfig({ jsonCompactPerTool: { read: true } });
    assert.equal((handleToolResult({ toolName: "read", content }, optIn)?.content[0] as any).text, '{"x":1}');
    assert.equal(handleToolResult({ toolName: "bash", content }, optIn), undefined);
    assert.equal(handleToolResult({ toolName: "grep", content }, parseToolFilterExtensionConfig({ jsonCompact: false })), undefined);
  });

  it("isToolFilterEnabledForTool honors enabled, perTool, and unknown-tool default-on", () => {
    const c = defaultToolFilterExtensionConfig();
    assert.equal(isToolFilterEnabledForTool(c, "bash"), true);
    assert.equal(isToolFilterEnabledForTool(c, "read"), true);
    assert.equal(isToolFilterEnabledForTool(c, "edit"), false);
    assert.equal(isToolFilterEnabledForTool(c, "write"), false);
    assert.equal(isToolFilterEnabledForTool(c, "some_custom_tool"), true);
    assert.equal(isToolFilterEnabledForTool({ ...c, enabled: false }, "bash"), false);
    assert.equal(isToolFilterEnabledForTool({ ...c, perTool: { ...c.perTool, bash: false } }, "bash"), false);
  });

  it("respects per-tool settings", () => {
    const content = [{ type: "text", text: '{\n "x": 1\n}' }];
    assert.equal(handleToolResult({ toolName: "edit", content }, cfg()), undefined);
    assert.equal(handleToolResult({ toolName: "write", content }, cfg()), undefined);
    assert.ok(handleToolResult({ toolName: "custom_tool", content }, cfg()));
  });

  it("respects prototype-named tool overrides", () => {
    const config = parseToolFilterExtensionConfig(JSON.parse('{"perTool":{"__proto__":false,"constructor":false}}'));
    const content = [{ type: "text", text: '{\n "x": 1\n}' }];
    assert.equal(handleToolResult({ toolName: "__proto__", content }, config), undefined);
    assert.equal(handleToolResult({ toolName: "constructor", content }, config), undefined);
    assert.ok(handleToolResult({ toolName: "constructor", content }, cfg()));
  });

  it("enabled: false disables everything", () => {
    const r = handleToolResult({ toolName: "grep", content: [{ type: "text", text: '{\n "x": 1\n}' }] }, cfg({ enabled: false }));
    assert.equal(r, undefined);
  });

  it("handles missing/non-array content without throwing", () => {
    assert.equal(handleToolResult({ toolName: "bash", content: "oops", isError: false }, cfg()), undefined);
    assert.equal(handleToolResult({ toolName: "bash", content: [], isError: false }, cfg()), undefined);
    assert.equal(handleToolResult({ toolName: "bash", content: [{ type: "text" }], isError: false }, cfg()), undefined);
  });
});

describe("extension config", () => {
  it("defaults mirror the parent toolFilter defaults", () => {
    assert.deepEqual(defaultToolFilterExtensionConfig(), {
      enabled: true,
      jsonCompact: true,
      jsonCompactPerTool: { read: false, bash: false },
      perTool: { read: true, bash: true, grep: true, ls: true, find: true, edit: false, write: false },
    });
  });

  it("parse merges booleans over defaults and ignores invalid values", () => {
    const c = parseToolFilterExtensionConfig({ enabled: false, jsonCompact: "yes" as any, perTool: { bash: false, edit: true, nope: 1 as any } });
    assert.equal(c.enabled, false);
    assert.equal(c.jsonCompact, true); // invalid type ignored, default kept
    assert.equal(c.perTool.bash, false);
    assert.equal(c.perTool.edit, true);
    assert.equal(c.perTool.read, true);
    assert.deepEqual(parseToolFilterExtensionConfig(null), defaultToolFilterExtensionConfig());
    assert.deepEqual(parseToolFilterExtensionConfig(42), defaultToolFilterExtensionConfig());
  });

  it("load reads the parent-written JSON file named by the env var", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-filter-cfg-"));
    try {
      const file = path.join(dir, "tool-filter.json");
      fs.writeFileSync(file, JSON.stringify({ enabled: true, jsonCompact: false, perTool: { bash: false } }), "utf8");
      const c = loadToolFilterExtensionConfig({ SMART_DISPATCH_TOOL_FILTER_CONFIG: file });
      assert.equal(c.jsonCompact, false);
      assert.equal(c.perTool.bash, false);
      // A missing or malformed parent config must not silently enable tools.
      assert.equal(loadToolFilterExtensionConfig({ SMART_DISPATCH_TOOL_FILTER_CONFIG: path.join(dir, "gone.json") }).enabled, false);
      fs.writeFileSync(file, "{not json", "utf8");
      assert.equal(loadToolFilterExtensionConfig({ SMART_DISPATCH_TOOL_FILTER_CONFIG: file }).enabled, false);
      fs.writeFileSync(file, "null", "utf8");
      assert.equal(loadToolFilterExtensionConfig({ SMART_DISPATCH_TOOL_FILTER_CONFIG: file }).enabled, false);
      assert.deepEqual(loadToolFilterExtensionConfig({}), defaultToolFilterExtensionConfig());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the registered child handler loads config from the env file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tool-filter-cfg-"));
    try {
      const file = path.join(dir, "tool-filter.json");
      fs.writeFileSync(file, JSON.stringify({ perTool: { bash: false } }), "utf8");
      const { handler } = captureHandler({ SMART_DISPATCH_CHILD: "1", SMART_DISPATCH_TOOL_FILTER_CONFIG: file });
      assert.ok(handler);
      assert.equal(handler({ toolName: "bash", content: [{ type: "text", text: '{\n "x": 1\n}' }], isError: false }), undefined);
      assert.ok(handler({ toolName: "grep", content: [{ type: "text", text: '{\n "x": 1\n}' }], isError: false }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
