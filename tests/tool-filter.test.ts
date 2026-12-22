import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { byteLength, filterToolOutput } from "../src/tool-filter.ts";

const ESC = "\x1b";

describe("filterToolOutput", () => {
  it("passes clean input through byte-identical", () => {
    for (const s of ["hello\nworld\n", "single line", "", '{"a":1}', "a\n\nb\n", "trailing space free"]) {
      const r = filterToolOutput(s);
      assert.equal(r.text, s);
      assert.equal(r.changed, false);
      assert.equal(r.savedBytes, 0);
    }
  });

  it("preserves literal ANSI-looking source and hyperlink URLs", () => {
    const source = `const color = "${ESC}[31m";`;
    const link = `${ESC}]8;;https://example.com${ESC}\\click${ESC}]8;;${ESC}\\`;
    assert.equal(filterToolOutput(source).text, source);
    assert.equal(filterToolOutput(link).text, link);
  });

  it("preserves carriage returns, trailing whitespace, and blank lines in arbitrary output", () => {
    for (const input of ["a\r\nb\r\n", "path/to/first\rpath/to/second", "a   \nb\t \n", "a\n\n\n\nb\n", "\n\n\n"]) {
      assert.equal(filterToolOutput(input).text, input);
    }
  });

  it("preserves repeated code and log lines", () => {
    const line = "some_important_call_with_a_long_name();";
    const input = `${line}\n${line}\n${line}\nother`;
    assert.equal(filterToolOutput(input).text, input);
  });

  it("preserves large runs without argument-count failures", () => {
    const input = "x\n".repeat(200_000);
    assert.equal(filterToolOutput(input).text, input);
  });

  it("does not cap large JSON output", () => {
    const payload = "x".repeat(200_000);
    const input = `{\n  "payload": "${payload}",\n  "last": 9007199254740993\n}`;
    assert.equal(filterToolOutput(input).text, `{"payload":"${payload}","last":9007199254740993}`);
  });

  it("preserves JSON numbers, repeated keys, key order, and string escapes", () => {
    const input = '{\n  "10": 9007199254740993,\n  "2": 1e400,\n  "key": "\\u0061",\n  "key": 1.00\n}';
    const result = filterToolOutput(input);
    assert.equal(result.text, '{"10":9007199254740993,"2":1e400,"key":"\\u0061","key":1.00}');
  });

  it("preserves whitespace and escaped quotes inside JSON strings", () => {
    const input = '{\n "text": "a   b\\\" c\\\\ d",\n "x": 1\n}';
    const result = filterToolOutput(input);
    assert.equal(result.text, '{"text":"a   b\\\" c\\\\ d","x":1}');
  });

  it("does not compact JSON with invalid surrounding whitespace", () => {
    const input = '\u00a0{ "a": 1 }';
    assert.equal(filterToolOutput(input).text, input);
  });

  it("compacts pretty-printed JSON after validation", () => {
    const pretty = '{\n  "b": 2,\n  "a": [1, 2,\n    3]\n}\n';
    const r = filterToolOutput(pretty);
    assert.equal(r.text, '{"b":2,"a":[1,2,3]}\n');
    assert.equal(r.changed, true);
    assert.equal(r.savedBytes, byteLength(pretty) - byteLength(r.text));
  });

  it("falls back to the original text when JSON does not parse (never regex)", () => {
    const broken = '{\n  "a":\n}';
    const r = filterToolOutput(broken);
    assert.equal(r.text, broken);
    assert.equal(r.changed, false);
    const embedded = 'log line\n{"a": 1}\nmore';
    assert.equal(filterToolOutput(embedded).text, embedded);
  });

  it("leaves already-compact JSON unchanged, and honors jsonCompact: false", () => {
    const compact = '{"a":1}';
    assert.equal(filterToolOutput(compact).changed, false);
    const pretty = '{\n  "a": 1\n}';
    const off = filterToolOutput(pretty, { jsonCompact: false });
    assert.equal(off.text, pretty);
  });

  it("does not run line dedup inside JSON (would change array contents)", () => {
    const pretty = '[\n  "same",\n  "same"\n]';
    const r = filterToolOutput(pretty);
    assert.equal(r.text, '["same","same"]');
  });

  it("preserves error strings including literal ANSI-looking bytes", () => {
    const original = `${ESC}[31mError: boom${ESC}[0m\nline2  \n\n\nline3`;
    const ansiOnly = filterToolOutput(original, { jsonCompact: false });
    assert.equal(ansiOnly.text, original);
    assert.equal(ansiOnly.changed, false);
  });

  it("applies no transforms when jsonCompact is off", () => {
    const original = `${ESC}[31ma${ESC}[0m\r\n\r\n\r\nb  \r\n`;
    const r = filterToolOutput(original, { jsonCompact: false });
    assert.equal(r.text, original);
    assert.equal(r.changed, false);
  });

  it("handles empty and whitespace-only input without throwing", () => {
    assert.deepEqual(filterToolOutput(""), { text: "", changed: false, savedBytes: 0 });
    const r = filterToolOutput("   \n\t\n");
    assert.equal(r.text, "   \n\t\n");
    assert.equal(r.changed, false);
  });
});

