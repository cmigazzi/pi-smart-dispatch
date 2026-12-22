/**
 * Bounded in-memory log of a child's full event stream (pure; no pi/fs deps).
 * Unlike the dispatch transcript it keeps streamed text, thinking and live
 * tool output, so a viewer can render everything the child did.
 */

export type LogEntry =
  | { kind: "user"; text: string; truncated?: true }
  | { kind: "assistant"; text: string; live?: true; truncated?: true }
  | { kind: "thinking"; text: string; live?: true; truncated?: true }
  | {
      kind: "tool-call";
      toolCallId: string;
      toolName: string;
      args: string;
      output: string;
      done: boolean;
      isError: boolean;
      durationMs?: number;
      truncated?: true;
    }
  | { kind: "tool-result"; toolCallId?: string; toolName?: string; text: string; isError: boolean; truncated?: true }
  | { kind: "error"; text: string; truncated?: true }
  | { kind: "stderr"; text: string; truncated?: true };

export interface FullLogOptions {
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

type Obj = Record<string, unknown>;
type ToolEntry = Extract<LogEntry, { kind: "tool-call" }>;
type TextEntry = Extract<LogEntry, { kind: "user" | "assistant" | "thinking" | "error" | "stderr" }>;

const TRUNCATION_MARKER = "\n… [truncated]";

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const byteLen = (s: string): number => Buffer.byteLength(s, "utf8");

function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (byteLen(text) <= max) return { text, truncated: false };
  const cut = Buffer.from(text, "utf8").subarray(0, max).toString("utf8").replace(/\uFFFD$/, "");
  return { text: cut + TRUNCATION_MARKER, truncated: true };
}

function entryBytes(e: LogEntry): number {
  switch (e.kind) {
    case "tool-call":
      return byteLen(e.toolName) + byteLen(e.args) + byteLen(e.output);
    case "tool-result":
      return byteLen(e.text);
    default:
      return byteLen(e.text);
  }
}

/** Text of a tool result / partialResult: `{content:[{type:"text",text}]}`, a string, or JSON fallback. */
function resultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  if (isObj(result) && Array.isArray(result.content)) {
    return result.content
      .map((p) => (isObj(p) && p.type === "text" ? (str(p.text) ?? "") : ""))
      .filter(Boolean)
      .join("\n");
  }
  return prettyJson(result);
}

function prettyJson(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? "";
  } catch {
    return String(v);
  }
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (isObj(p) && p.type === "text" ? (str(p.text) ?? "") : "")).join("");
}

export class FullLog {
  version = 0;
  bytes = 0;
  droppedEntries = 0;
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  private list: LogEntry[] = [];
  private listeners = new Set<() => void>();
  private tools = new Map<string, ToolEntry>();
  private toolStarts = new Map<string, number>();
  private liveText?: Extract<LogEntry, { kind: "assistant" }>;
  private liveThinking?: Extract<LogEntry, { kind: "thinking" }>;
  private readonly now: () => number;

  constructor(opts: FullLogOptions = {}) {
    this.maxEntryBytes = opts.maxEntryBytes ?? 64 * 1024;
    this.maxTotalBytes = opts.maxTotalBytes ?? 4 * 1024 * 1024;
    this.now = opts.now ?? Date.now;
  }

  entries(): readonly LogEntry[] {
    return this.list;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  addStderr(text: string): void {
    if (typeof text !== "string" || !text) return;
    this.push({ kind: "stderr", text });
    this.changed();
  }

  ingest(event: unknown): void {
    if (!isObj(event)) return;
    try {
      const changed = this.handle(event);
      if (changed) this.changed();
    } catch {
      // malformed events must never break the log
    }
  }

  private handle(e: Obj): boolean {
    switch (e.type) {
      case "message_update":
        return this.onUpdate(e.assistantMessageEvent);
      case "message_end":
        return this.onMessageEnd(e.message);
      case "tool_execution_start":
        return this.onToolStart(e);
      case "tool_execution_update":
        return this.onToolOutput(e, e.partialResult, false);
      case "tool_execution_end":
        return this.onToolOutput(e, e.result, true);
      default:
        return false;
    }
  }

  private onUpdate(ev: unknown): boolean {
    if (!isObj(ev)) return false;
    const delta = str(ev.delta);
    if (!delta) return false;
    if (ev.type === "text_delta") {
      this.liveText = this.appendLive(this.liveText, "assistant", delta);
      return true;
    }
    if (ev.type === "thinking_delta") {
      this.liveThinking = this.appendLive(this.liveThinking, "thinking", delta);
      return true;
    }
    return false;
  }

  private appendLive<K extends "assistant" | "thinking">(
    cur: Extract<LogEntry, { kind: K }> | undefined,
    kind: K,
    delta: string,
  ): Extract<LogEntry, { kind: K }> {
    let entry = cur && this.list.includes(cur) ? cur : undefined;
    if (!entry) {
      entry = { kind, text: "", live: true } as Extract<LogEntry, { kind: K }>;
      this.push(entry);
    }
    if (!entry.truncated) this.setText(entry, entry.text + delta);
    this.evict();
    return entry;
  }

  private dropLive(): void {
    for (const live of [this.liveText, this.liveThinking]) {
      const i = live ? this.list.indexOf(live) : -1;
      if (live && i >= 0) {
        this.list.splice(i, 1);
        this.bytes -= entryBytes(live);
      }
    }
    this.liveText = undefined;
    this.liveThinking = undefined;
  }

  private onMessageEnd(msg: unknown): boolean {
    if (!isObj(msg)) return false;
    if (msg.role === "user") {
      const text = contentText(msg.content);
      if (!text) return false;
      this.push({ kind: "user", text });
      return true;
    }
    if (msg.role === "assistant") return this.onAssistantEnd(msg);
    if (msg.role === "toolResult") return this.onToolResultMessage(msg);
    return false;
  }

  private onAssistantEnd(msg: Obj): boolean {
    this.dropLive();
    const parts = Array.isArray(msg.content) ? msg.content : [];
    for (const p of parts) {
      if (!isObj(p)) continue;
      if (p.type === "thinking" && str(p.thinking)) this.push({ kind: "thinking", text: str(p.thinking)! });
      else if (p.type === "text" && str(p.text)) this.push({ kind: "assistant", text: str(p.text)! });
      else if (p.type === "toolCall") this.ensureTool(str(p.id), str(p.name), p.arguments);
    }
    const err = str(msg.errorMessage);
    if (msg.stopReason === "error" && err) this.push({ kind: "error", text: err });
    return true;
  }

  private onToolResultMessage(msg: Obj): boolean {
    const id = str(msg.toolCallId);
    const text = contentText(msg.content);
    const isError = msg.isError === true;
    const tool = id ? this.tools.get(id) : undefined;
    if (tool && this.list.includes(tool)) {
      if (!tool.done) this.finishTool(tool, id!, text, isError);
      return true;
    }
    this.push({ kind: "tool-result", toolCallId: id, toolName: str(msg.toolName), text, isError });
    return true;
  }

  private ensureTool(id: string | undefined, name: string | undefined, args: unknown): ToolEntry | undefined {
    if (!id) return undefined;
    const existing = this.tools.get(id);
    if (existing && this.list.includes(existing)) return existing;
    const entry: ToolEntry = { kind: "tool-call", toolCallId: id, toolName: name ?? "tool", args: "", output: "", done: false, isError: false };
    if (args !== undefined) entry.args = prettyJson(args);
    this.tools.set(id, entry);
    this.push(entry);
    return entry;
  }

  private onToolStart(e: Obj): boolean {
    const id = str(e.toolCallId);
    if (!id) return false;
    this.toolStarts.set(id, this.now());
    this.ensureTool(id, str(e.toolName), e.args);
    return true;
  }

  private onToolOutput(e: Obj, result: unknown, final: boolean): boolean {
    const id = str(e.toolCallId);
    if (!id) return false;
    const tool = this.ensureTool(id, str(e.toolName), e.args);
    if (!tool) return false;
    if (!this.toolStarts.has(id)) this.toolStarts.set(id, this.now());
    const text = resultText(result);
    if (final) this.finishTool(tool, id, text, e.isError === true);
    else this.setFields(tool, { output: text });
    this.evict();
    return true;
  }

  private finishTool(tool: ToolEntry, id: string, output: string, isError: boolean): void {
    this.setFields(tool, { output });
    tool.done = true;
    tool.isError = isError;
    const started = this.toolStarts.get(id);
    if (started !== undefined) tool.durationMs = Math.max(0, this.now() - started);
    this.toolStarts.delete(id);
  }

  private setText(entry: TextEntry, text: string): void {
    const before = entryBytes(entry);
    const c = clip(text, this.maxEntryBytes);
    entry.text = c.text;
    if (c.truncated) entry.truncated = true;
    this.bytes += entryBytes(entry) - before;
  }

  private setFields(entry: ToolEntry, f: { args?: string; output?: string }): void {
    const before = entryBytes(entry);
    for (const k of ["args", "output"] as const) {
      const v = f[k];
      if (v === undefined) continue;
      const c = clip(v, this.maxEntryBytes);
      entry[k] = c.text;
      if (c.truncated) entry.truncated = true;
    }
    this.bytes += entryBytes(entry) - before;
  }

  private push(entry: LogEntry): void {
    if (entry.kind === "tool-call") {
      this.clipField(entry, "args");
      this.clipField(entry, "output");
    } else {
      this.clipField(entry, "text");
    }
    this.list.push(entry);
    this.bytes += entryBytes(entry);
    this.evict();
  }

  private clipField<E extends LogEntry>(entry: E, key: "args" | "output" | "text"): void {
    const rec = entry as unknown as Record<string, unknown>;
    const v = rec[key];
    if (typeof v !== "string") return;
    const c = clip(v, this.maxEntryBytes);
    rec[key] = c.text;
    if (c.truncated) (entry as { truncated?: true }).truncated = true;
  }

  private evict(): void {
    while (this.bytes > this.maxTotalBytes && this.list.length > 1) {
      const old = this.list.shift()!;
      this.bytes -= entryBytes(old);
      this.droppedEntries++;
      if (old.kind === "tool-call") this.tools.delete(old.toolCallId);
    }
  }

  private changed(): void {
    this.version++;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // a bad subscriber must not affect others or the log
      }
    }
  }
}
