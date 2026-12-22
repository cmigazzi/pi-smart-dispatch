import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import type { ResolvedToolFilter } from "./config.ts";
import type { Timing } from "./timing.ts";
import { DEFAULT_WORKER_PROMPT, type WorkerPromptSource } from "./worker-prompt.ts";

export const DEFAULT_MAX_BYTES = 50 * 1024;
export const DEFAULT_MAX_LINES = 2000;
export const KILL_ESCALATION_MS = 5000;
export const STDERR_CAP = 8000;
// Max length of one unterminated stdout JSON line. Must exceed any legitimate
// message_end (thinking text, signatures, large answers) or the final result
// is lost; the cap only guards against unbounded memory growth.
export const PARTIAL_LINE_CAP = 8 * 1024 * 1024;
export const TRANSCRIPT_MAX_EVENTS = 200;
export const TRANSCRIPT_MAX_EVENT_BYTES = 8 * 1024;
export const TRANSCRIPT_MAX_BYTES = 96 * 1024;
export const TRANSCRIPT_ARGS_PREVIEW_BYTES = 512;
// Tool results are shown as a one-line preview; retaining more starves the total budget.
export const TRANSCRIPT_RESULT_PREVIEW_BYTES = 1024;
export const TRANSCRIPT_ID_MAX_BYTES = 128;
export const CHILD_ENV_MARKER = "SMART_DISPATCH_CHILD";
export const TOOL_FILTER_CONFIG_ENV = "SMART_DISPATCH_TOOL_FILTER_CONFIG";

/** Absolute path of the standalone child tool-filter extension, resolved from this package (never cwd). */
export function defaultToolFilterExtensionPath(): string {
  return fileURLToPath(new URL("./tool-filter-extension.ts", import.meta.url));
}
export const ACTIVITY_MAX_EVENTS = 50;
export const ACTIVITY_THROTTLE_MS = 250;
export const ACTIVITY_HEARTBEAT_MS = 1000;
export const ACTIVITY_MAX_BYTES = 64 * 1024;

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
  lastInput: number;
}

export interface TranscriptToolCall {
  name: string;
  argsPreview: string;
  /** Child tool-call id (`toolCall.id`), pairs with `TranscriptEvent.toolCallId` on the result. */
  id?: string;
}

export interface TranscriptEventUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface TranscriptEvent {
  role: "user" | "assistant" | "toolResult";
  text: string;
  truncatedChars: number;
  thinkingChars: number;
  toolCalls: TranscriptToolCall[];
  toolName?: string;
  isError?: boolean;
  size?: number;
  usage?: TranscriptEventUsage;
  /** Milliseconds since the dispatch started when the event was recorded. */
  at?: number;
  /** On toolResult events: the child's `toolCallId`. */
  toolCallId?: string;
  /** On toolResult events: the call's own execution time as measured by the child. */
  durationMs?: number;
}

export interface Transcript {
  v: 1;
  events: TranscriptEvent[];
  droppedEvents: number;
  droppedBytes: number;
}

export interface ActivitySnapshot {
  events: TranscriptEvent[];
  totalEvents: number;
  droppedEvents: number;
  droppedBytes: number;
  usage: UsageTotals;
  elapsedMs: number;
  lastText: string;
}

function copyTranscriptEvent(event: TranscriptEvent): TranscriptEvent {
  return {
    ...event,
    toolCalls: event.toolCalls.map((c) => ({ ...c })),
    usage: event.usage ? { ...event.usage } : undefined,
  } as TranscriptEvent;
}

export function buildActivitySnapshot(input: {
  events: readonly TranscriptEvent[];
  totalEvents?: number;
  droppedEvents?: number;
  droppedBytes?: number;
  usage: UsageTotals;
  elapsedMs?: number;
  startedAt?: number;
  now?: number;
  lastText: string;
}): ActivitySnapshot {
  const droppedEvents = typeof input.droppedEvents === "number" && Number.isFinite(input.droppedEvents) ? Math.max(0, Math.floor(input.droppedEvents)) : 0;
  const droppedBytes = typeof input.droppedBytes === "number" && Number.isFinite(input.droppedBytes) ? Math.max(0, Math.floor(input.droppedBytes)) : 0;
  const totalEvents =
    typeof input.totalEvents === "number" && Number.isFinite(input.totalEvents) ? Math.max(0, Math.floor(input.totalEvents)) : input.events.length + droppedEvents;
  let elapsedMs = typeof input.elapsedMs === "number" && Number.isFinite(input.elapsedMs) ? input.elapsedMs : undefined;
  if (elapsedMs === undefined && typeof input.startedAt === "number") {
    const now = typeof input.now === "number" ? input.now : Date.now();
    elapsedMs = now - input.startedAt;
  }
  elapsedMs = Math.max(0, Math.floor(elapsedMs ?? 0));
  const tail = input.events.slice(Math.max(0, input.events.length - ACTIVITY_MAX_EVENTS));
  const cappedLastText = capTranscriptText(typeof input.lastText === "string" ? input.lastText : "", TRANSCRIPT_MAX_EVENT_BYTES).text;
  return {
    events: tail.map(copyTranscriptEvent),
    totalEvents: Math.max(totalEvents, tail.length),
    droppedEvents,
    droppedBytes,
    usage: { ...input.usage },
    elapsedMs,
    lastText: cappedLastText,
  };
}

export interface DispatchResult {
  text: string;
  truncatedBytes: number;
  usage: UsageTotals;
  exitCode: number | null;
  stderr: string;
  transcript: Transcript;
  toolCallCount: number;
  stopReason?: string;
  errorMessage?: string;
  aborted: boolean;
  signal?: NodeJS.Signals;
  workerPromptSource: WorkerPromptSource;
  /** Count of overlong (> PARTIAL_LINE_CAP) stdout lines discarded unparsed; > 0 means events may be missing. */
  droppedLines: number;
}

export interface ChildMessage {
  role: string;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  durationMs?: number;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
  stopReason?: string;
  errorMessage?: string;
}

export interface SpawnOptions {
  cwd: string;
  shell: false;
  stdio: ["ignore", "pipe", "pipe"];
  detached: boolean;
  env: Record<string, string | undefined>;
}

export type SpawnImpl = (command: string, args: string[], opts: SpawnOptions) => FakeChild;

export interface FakeChild {
  pid?: number;
  stdout: { on(event: "data", cb: (d: Buffer) => void): void };
  stderr: { on(event: "data", cb: (d: Buffer) => void): void };
  on(event: "exit" | "close", cb: (code: number | null, signal?: NodeJS.Signals | null) => void): void;
  on(event: "error", cb: (e: Error) => void): void;
  kill(sig: NodeJS.Signals): boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

export type GroupKillFn = (pid: number, signal: NodeJS.Signals) => boolean;

export function killChildTree(
  proc: FakeChild,
  sig: NodeJS.Signals,
  groupKill: GroupKillFn = (pid, signal) => process.kill(pid, signal),
): boolean {
  if (proc.pid !== undefined && process.platform !== "win32") {
    try {
      return groupKill(-proc.pid, sig);
    } catch (e) {
      if (e instanceof Error && (e as NodeJS.ErrnoException).code === "ESRCH") return false;
      return proc.kill(sig);
    }
  }
  return proc.kill(sig);
}

// Children are spawned detached (own process group) so they survive the parent
// dying; track them so a parent exit/crash mid-dispatch does not leak them.
const liveChildGroups = new Map<FakeChild, GroupKillFn | undefined>();
let exitHookInstalled = false;

/** Synchronously SIGKILL every still-live child group. Installed as the process "exit" hook. */
export function killLiveChildGroups(): void {
  for (const [proc, groupKill] of liveChildGroups) {
    if (proc.exitCode !== null || proc.signalCode !== null) continue;
    try {
      if (groupKill) killChildTree(proc, "SIGKILL", groupKill);
      else killChildTree(proc, "SIGKILL");
    } catch {
      // best effort: the process is exiting
    }
  }
  liveChildGroups.clear();
}

export function registerLiveChild(proc: FakeChild, groupKill?: GroupKillFn): void {
  liveChildGroups.set(proc, groupKill);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on("exit", killLiveChildGroups);
  }
}

export function unregisterLiveChild(proc: FakeChild): void {
  liveChildGroups.delete(proc);
}

export function liveChildGroupCount(): number {
  return liveChildGroups.size;
}

export function getPiInvocation(args: string[], argv1?: string, execPath?: string, exists?: (p: string) => boolean): { command: string; args: string[] } {
  const currentScript = argv1 ?? process.argv[1];
  const exe = execPath ?? process.execPath;
  const existsFn = exists ?? fs.existsSync;
  const isBunVirtual =
    currentScript !== undefined && (currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
  if (currentScript && !isBunVirtual && existsFn(currentScript)) {
    return { command: exe, args: [currentScript, ...args] };
  }
  const execName = path.basename(exe).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: exe, args };
  return { command: "pi", args };
}

export function buildChildArgs(opts: {
  /** Pi model id; omitted from argv when unset or empty (child uses the Pi default). */
  model?: string;
  /** Pi thinking level; omitted from argv when unset or empty. */
  thinking?: string;
  tools?: string[];
  prompt: string;
  systemPromptFile?: string;
  /** Absolute path to the tool-filter child extension; when given, appends `-e <path>` before the prompt. */
  toolFilterExtension?: string;
}): string[] {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (opts.model) args.push("--model", opts.model);
  if (opts.thinking) args.push("--thinking", opts.thinking);
  if (opts.tools !== undefined) {
    if (opts.tools.length === 0) args.push("--no-tools");
    else args.push("--tools", opts.tools.join(","));
  }
  if (opts.systemPromptFile) args.push("--system-prompt", opts.systemPromptFile);
  if (opts.toolFilterExtension) args.push("-e", opts.toolFilterExtension);
  args.push(opts.prompt);
  return args;
}

export function parseChildLine(line: string): ChildMessage | undefined {
  if (!line.trim()) return undefined;
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof event !== "object" || event === null || Array.isArray(event)) return undefined;
  const e = event as { type?: string; message?: unknown };
  if (e.type !== "message_end" || typeof e.message !== "object" || e.message === null) return undefined;
  const message = e.message as ChildMessage;
  const role = message.role;
  if (role !== "user" && role !== "assistant" && role !== "toolResult") return undefined;
  return message;
}

const EVENT_TYPE_RE = /^\s*\{\s*"type"\s*:\s*"([^"\\]{1,64})"/;

/**
 * Lightweight event-type peek for timing/progress only. Unlike
 * `parseChildLine` it accepts every event type (e.g. `message_update`) but
 * returns just the type string. Pi emits `type` first, so the common case is a
 * prefix match without parsing the (possibly large) line.
 */
export function peekChildEventType(line: string): string | undefined {
  const m = EVENT_TYPE_RE.exec(line);
  if (m) return m[1];
  try {
    const event: unknown = JSON.parse(line);
    if (typeof event !== "object" || event === null || Array.isArray(event)) return undefined;
    const type = (event as { type?: unknown }).type;
    return typeof type === "string" ? type : undefined;
  } catch {
    return undefined;
  }
}

export function accumulateUsage(messages: readonly ChildMessage[]): UsageTotals {
  const totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, lastInput: 0 };
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    totals.turns++;
    totals.lastInput = m.usage?.input ?? totals.lastInput;
    totals.input += m.usage?.input ?? 0;
    totals.output += m.usage?.output ?? 0;
    totals.cacheRead += m.usage?.cacheRead ?? 0;
    totals.cacheWrite += m.usage?.cacheWrite ?? 0;
    totals.cost += m.usage?.cost?.total ?? 0;
  }
  return totals;
}

export function finalText(messages: readonly ChildMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") return part.text;
    }
  }
  return "";
}

export function truncateOutput(text: string): { content: string; truncated: boolean; omittedBytes: number } {
  const totalBytes = Buffer.byteLength(text, "utf8");
  const lines = text.split("\n");
  if (totalBytes <= DEFAULT_MAX_BYTES && lines.length <= DEFAULT_MAX_LINES) return { content: text, truncated: false, omittedBytes: 0 };
  const reserve = 256;
  const bodyTrunc = truncateHead(text, { maxLines: DEFAULT_MAX_LINES - 2, maxBytes: DEFAULT_MAX_BYTES - reserve });
  const body = bodyTrunc.content;
  const omitted = totalBytes - Buffer.byteLength(body, "utf8");
  const notice = `[Output truncated: ${omitted} bytes omitted.]`;
  return { content: body ? `${body}\n\n${notice}` : notice, truncated: true, omittedBytes: omitted };
}

function truncateHead(text: string, opts: { maxLines: number; maxBytes: number }): { content: string; truncated: boolean } {
  const lines = text.split("\n");
  let out = "";
  let count = 0;
  for (const line of lines) {
    if (count >= opts.maxLines) break;
    const next = out === "" ? line : `${out}\n${line}`;
    const nextBytes = Buffer.byteLength(next, "utf8");
    if (nextBytes <= opts.maxBytes) {
      out = next;
      count++;
      continue;
    }
    const sep = out === "" ? 0 : 1;
    const remaining = opts.maxBytes - Buffer.byteLength(out, "utf8") - sep;
    if (remaining > 0) {
      const prefix = new StringDecoder("utf8").write(Buffer.from(line, "utf8").subarray(0, remaining));
      out = out === "" ? prefix : `${out}\n${prefix}`;
      count++;
    }
    break;
  }
  return { content: out, truncated: out !== text };
}

function capTranscriptText(text: string, maxBytes: number): { text: string; truncatedChars: number; droppedBytes: number } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncatedChars: 0, droppedBytes: 0 };
  const capped = truncateHead(text, { maxLines: Number.MAX_SAFE_INTEGER, maxBytes }).content;
  return {
    text: capped,
    truncatedChars: Math.max(0, text.length - capped.length),
    droppedBytes: Math.max(0, Buffer.byteLength(text, "utf8") - Buffer.byteLength(capped, "utf8")),
  };
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
      parts.push((part as { text: string }).text);
    }
  }
  return parts.join("\n");
}

function cappedId(value: unknown): { id?: string; droppedBytes: number } {
  if (typeof value !== "string" || !value) return { droppedBytes: 0 };
  const capped = capTranscriptText(value, TRANSCRIPT_ID_MAX_BYTES);
  return { id: capped.text, droppedBytes: capped.droppedBytes };
}

function transcriptEventFor(msg: ChildMessage, at: number): { event: TranscriptEvent; droppedBytes: number } {
  let droppedBytes = 0;
  if (msg.role === "user") {
    const raw = textFromContent(msg.content);
    const capped = capTranscriptText(raw, TRANSCRIPT_MAX_EVENT_BYTES);
    droppedBytes += capped.droppedBytes;
    return { event: { role: "user", text: capped.text, truncatedChars: capped.truncatedChars, thinkingChars: 0, toolCalls: [], at }, droppedBytes };
  }
  if (msg.role === "toolResult") {
    const raw = textFromContent(msg.content);
    const capped = capTranscriptText(raw, TRANSCRIPT_RESULT_PREVIEW_BYTES);
    droppedBytes += capped.droppedBytes;
    const callId = cappedId(msg.toolCallId);
    droppedBytes += callId.droppedBytes;
    const event: TranscriptEvent = {
      role: "toolResult",
      text: capped.text,
      truncatedChars: capped.truncatedChars,
      thinkingChars: 0,
      toolCalls: [],
      toolName: typeof msg.toolName === "string" && msg.toolName ? msg.toolName : "unknown",
      isError: msg.isError === true,
      size: Buffer.byteLength(raw, "utf8"),
      at,
    };
    if (callId.id !== undefined) event.toolCallId = callId.id;
    if (typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs >= 0) event.durationMs = Math.floor(msg.durationMs);
    return { event, droppedBytes };
  }
  const textParts: string[] = [];
  let thinkingChars = 0;
  const toolCalls: TranscriptToolCall[] = [];
  let toolCallPreviewBytes = 0;
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const p = part as { type?: unknown; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown; id?: unknown };
      if (p.type === "text" && typeof p.text === "string") textParts.push(p.text);
      else if (p.type === "thinking" && typeof p.thinking === "string") thinkingChars += p.thinking.length;
      else if (p.type === "toolCall") {
        let preview = "";
        try {
          preview = p.arguments === undefined ? "" : (JSON.stringify(p.arguments) ?? "");
        } catch {
          preview = "";
        }
        const capped = capTranscriptText(preview, TRANSCRIPT_ARGS_PREVIEW_BYTES);
        droppedBytes += capped.droppedBytes;
        const previewBytes = Buffer.byteLength(capped.text, "utf8");
        const cappedName = capTranscriptText(typeof p.name === "string" && p.name ? p.name : "unknown", TRANSCRIPT_ARGS_PREVIEW_BYTES);
        droppedBytes += cappedName.droppedBytes;
        const nameBytes = Buffer.byteLength(cappedName.text, "utf8");
        const callId = cappedId(p.id);
        droppedBytes += callId.droppedBytes;
        const call: TranscriptToolCall = { name: cappedName.text, argsPreview: capped.text };
        if (callId.id !== undefined) call.id = callId.id;
        const callBytes = Buffer.byteLength(JSON.stringify(call), "utf8");
        if (toolCalls.length > 0 && toolCallPreviewBytes + callBytes > TRANSCRIPT_MAX_EVENT_BYTES) {
          droppedBytes += previewBytes + nameBytes + Buffer.byteLength(callId.id ?? "", "utf8");
          continue;
        }
        toolCallPreviewBytes += callBytes;
        toolCalls.push(call);
      }
    }
  } else if (typeof msg.content === "string") {
    textParts.push(msg.content);
  }
  const rawText = textParts.join("\n");
  const cappedText = capTranscriptText(rawText, TRANSCRIPT_MAX_EVENT_BYTES);
  droppedBytes += cappedText.droppedBytes;
  return {
    event: {
      role: "assistant",
      text: cappedText.text,
      truncatedChars: cappedText.truncatedChars,
      thinkingChars,
      toolCalls,
      usage: {
        input: msg.usage?.input ?? 0,
        output: msg.usage?.output ?? 0,
        cacheRead: msg.usage?.cacheRead ?? 0,
        cacheWrite: msg.usage?.cacheWrite ?? 0,
        cost: msg.usage?.cost?.total ?? 0,
      },
      at,
    },
    droppedBytes,
  };
}

/**
 * Index of the transcript event to evict next: the oldest that is neither the
 * final answer nor the task brief; the brief only when it is the sole
 * remaining candidate. -1 when nothing but the final answer is left.
 */
export function evictionIndex(events: readonly TranscriptEvent[], final: TranscriptEvent | undefined, brief: TranscriptEvent | undefined): number {
  const idx = events.findIndex((e) => e !== final && e !== brief);
  return idx !== -1 ? idx : events.findIndex((e) => e !== final);
}

function transcriptEventSize(event: TranscriptEvent): number {
  try {
    return Buffer.byteLength(JSON.stringify(event), "utf8");
  } catch {
    return Buffer.byteLength(event.text, "utf8") + 64;
  }
}

export async function runDispatch(opts: {
  model?: string;
  thinking?: string;
  tools?: string[];
  prompt: string;
  cwd: string;
  signal?: AbortSignal;
  onUpdate?: (text: string) => void;
  onActivity?: (snapshot: ActivitySnapshot) => void;
  /** Receives every parsed child stdout JSON object, in order. Errors thrown by it are swallowed. */
  onChildEvent?: (event: unknown) => void;
  /** Fires once, on the first `message_update` (or first assistant `message_end`) from the child, with the current activity snapshot. */
  onFirstAssistantEvent?: (snapshot: ActivitySnapshot) => void;
  /** Opt-in launch timing; marks: dispatch-start, spawn, first-stdout, user-msg, first-update, assistant-end, close. */
  timing?: Timing;
  activityThrottleMs?: number;
  activityHeartbeatMs?: number;
  now?: () => number;
  spawnImpl?: SpawnImpl;
  invocation?: (args: string[]) => { command: string; args: string[] };
  groupKill?: GroupKillFn;
  env?: Record<string, string | undefined>;
  systemPrompt?: string;
  workerPromptSource?: WorkerPromptSource;
  /**
   * Resolved tool-filter config. Opt-in at this layer: when provided and
   * `enabled`, the tool-filter config JSON is written into the same temp
   * dir as the worker prompt, `SMART_DISPATCH_TOOL_FILTER_CONFIG` is set
   * in the spawn env, and the child is loaded with `-e <extension>`.
   * When absent or `enabled: false`, no `-e` arg, no config file, and no
   * env var are added — the child passes through byte-identical (and pays
   * nothing for the filter). The parent extension always passes
   * `resolveToolFilter(config)`, so the product default (`enabled: true`)
   * flows through the parent; direct runDispatch callers that pass
   * nothing get the legacy no-filter behavior.
   */
  toolFilter?: ResolvedToolFilter;
  /** Override for the tool-filter extension path (tests); default is the packaged extension next to this file. */
  toolFilterExtensionPath?: string;
}): Promise<DispatchResult> {
  const usage: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, lastInput: 0 };
  let stderr = "";
  let buffer = "";
  let bufferOverflow = false;
  let droppedLines = 0;
  let aborted = false;
  let lastText = "";
  let lastStopReason: string | undefined;
  let lastErrorMessage: string | undefined;
  const transcriptEvents: TranscriptEvent[] = [];
  let transcriptBytes = 0;
  let transcriptDroppedEvents = 0;
  let transcriptDroppedBytes = 0;
  let transcriptTotalCapHit = false;
  let finalTranscriptEvent: TranscriptEvent | undefined;
  let briefTranscriptEvent: TranscriptEvent | undefined;
  let transcriptTotalEvents = 0;
  let toolCallCount = 0;
  const activityEvents: TranscriptEvent[] = [];
  let activityBytes = 0;
  const startedAt = opts.now ? opts.now() : Date.now();
  const nowFn = opts.now ?? (() => Date.now());
  const activityThrottleMs = opts.activityThrottleMs ?? ACTIVITY_THROTTLE_MS;
  const activityHeartbeatMs = opts.activityHeartbeatMs ?? ACTIVITY_HEARTBEAT_MS;
  let dispatchSettled = false;
  let lastActivityEmitAt: number | undefined = undefined;
  let activityThrottleTimer: ReturnType<typeof setTimeout> | undefined;
  let activityHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const clearActivityTimers = () => {
    if (activityThrottleTimer !== undefined) {
      clearTimeout(activityThrottleTimer);
      activityThrottleTimer = undefined;
    }
    if (activityHeartbeatTimer !== undefined) {
      clearInterval(activityHeartbeatTimer);
      activityHeartbeatTimer = undefined;
    }
  };
  const currentSnapshot = (now: number) =>
    buildActivitySnapshot({
      events: activityEvents,
      totalEvents: transcriptTotalEvents,
      droppedEvents: transcriptDroppedEvents,
      droppedBytes: transcriptDroppedBytes,
      usage,
      startedAt,
      now,
      lastText: lastText || "(running…)",
    });
  const emitActivitySnapshot = (force = false) => {
    if (!opts.onActivity || dispatchSettled) return;
    const now = nowFn();
    if (!force && lastActivityEmitAt !== undefined && now - lastActivityEmitAt < activityThrottleMs) {
      if (activityThrottleTimer === undefined) {
        const wait = Math.max(0, activityThrottleMs - (now - lastActivityEmitAt));
        activityThrottleTimer = setTimeout(() => {
          activityThrottleTimer = undefined;
          emitActivitySnapshot(true);
        }, wait);
        const t = activityThrottleTimer as unknown as { unref?: () => void };
        if (typeof t.unref === "function") t.unref();
      }
      return;
    }
    if (activityThrottleTimer !== undefined) {
      clearTimeout(activityThrottleTimer);
      activityThrottleTimer = undefined;
    }
    lastActivityEmitAt = now;
    try {
      opts.onActivity(currentSnapshot(now));
    } catch {
      // activity snapshot delivery must never break dispatch
    }
  };

  const evictOldestNonFinal = (): boolean => {
    const idx = evictionIndex(transcriptEvents, finalTranscriptEvent, briefTranscriptEvent);
    if (idx === -1) return false;
    const [removed] = transcriptEvents.splice(idx, 1);
    const removedSize = transcriptEventSize(removed);
    transcriptBytes = Math.max(0, transcriptBytes - removedSize);
    transcriptDroppedEvents++;
    transcriptDroppedBytes += removedSize;
    return true;
  };

  const appendActivity = (event: TranscriptEvent) => {
    const size = transcriptEventSize(event);
    while (activityEvents.length > 0 && (activityEvents.length >= ACTIVITY_MAX_EVENTS || activityBytes + size > ACTIVITY_MAX_BYTES)) {
      const removed = activityEvents.shift()!;
      activityBytes = Math.max(0, activityBytes - transcriptEventSize(removed));
    }
    activityEvents.push(event);
    activityBytes += size;
  };

  const appendTranscript = (event: TranscriptEvent, droppedBytes: number) => {
    transcriptTotalEvents++;
    appendActivity(event);
    transcriptDroppedBytes += droppedBytes;
    if (event.role === "assistant" && event.text) finalTranscriptEvent = event;
    if (event.role === "user" && briefTranscriptEvent === undefined) briefTranscriptEvent = event;
    const size = transcriptEventSize(event);
    if (transcriptTotalCapHit || transcriptBytes + size > TRANSCRIPT_MAX_BYTES) {
      transcriptTotalCapHit = true;
      transcriptDroppedEvents++;
      transcriptDroppedBytes += size;
      return;
    }
    while (transcriptEvents.length >= TRANSCRIPT_MAX_EVENTS) {
      if (!evictOldestNonFinal()) break;
    }
    if (transcriptEvents.length >= TRANSCRIPT_MAX_EVENTS) {
      transcriptDroppedEvents++;
      transcriptDroppedBytes += size;
      return;
    }
    transcriptEvents.push(event);
    transcriptBytes += size;
  };

  const buildTranscript = (): Transcript => {
    if (finalTranscriptEvent && !transcriptEvents.includes(finalTranscriptEvent)) {
      const size = transcriptEventSize(finalTranscriptEvent);
      while ((transcriptEvents.length >= TRANSCRIPT_MAX_EVENTS || transcriptBytes + size > TRANSCRIPT_MAX_BYTES) && evictOldestNonFinal()) {
        // evict oldest non-final (brief last) to make room for the final answer
      }
      // A non-retained final answer was counted as dropped on append; un-count it now that it is retained.
      transcriptDroppedEvents = Math.max(0, transcriptDroppedEvents - 1);
      transcriptDroppedBytes = Math.max(0, transcriptDroppedBytes - size);
      transcriptEvents.push(finalTranscriptEvent);
      transcriptBytes += size;
    }
    return { v: 1, events: [...transcriptEvents], droppedEvents: transcriptDroppedEvents, droppedBytes: transcriptDroppedBytes };
  };

  const appendStderr = (s: string) => {
    stderr = (stderr + s).slice(-STDERR_CAP);
  };

  const timing = opts.timing;
  timing?.mark("dispatch-start");
  let firstAssistantEventSeen = false;
  const noteAssistantEvent = () => {
    if (firstAssistantEventSeen) return;
    firstAssistantEventSeen = true;
    timing?.mark("first-update");
    try {
      opts.onFirstAssistantEvent?.(currentSnapshot(nowFn()));
    } catch {
      // progress delivery must never break dispatch
    }
  };

  const emitChildEvent = (line: string) => {
    if (!line.trim()) return;
    try {
      const event: unknown = JSON.parse(line);
      if (typeof event === "object" && event !== null && !Array.isArray(event)) opts.onChildEvent!(event);
    } catch {
      // raw-event delivery must never break dispatch
    }
  };

  const processLine = (line: string) => {
    if (opts.onChildEvent) emitChildEvent(line);
    if (!firstAssistantEventSeen && (timing || opts.onFirstAssistantEvent) && peekChildEventType(line) === "message_update") noteAssistantEvent();
    const msg = parseChildLine(line);
    if (!msg) return;
    if (msg.role === "user") timing?.mark("user-msg");
    else if (msg.role === "assistant") {
      noteAssistantEvent();
      timing?.mark("assistant-end");
    }
    const { event, droppedBytes } = transcriptEventFor(msg, Math.max(0, Math.floor(nowFn() - startedAt)));
    appendTranscript(event, droppedBytes);
    if (msg.role === "assistant") {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall") toolCallCount++;
        }
      }
      usage.turns++;
      usage.lastInput = msg.usage?.input ?? usage.lastInput;
      usage.input += msg.usage?.input ?? 0;
      usage.output += msg.usage?.output ?? 0;
      usage.cacheRead += msg.usage?.cacheRead ?? 0;
      usage.cacheWrite += msg.usage?.cacheWrite ?? 0;
      usage.cost += msg.usage?.cost?.total ?? 0;
      lastStopReason = msg.stopReason;
      lastErrorMessage = msg.errorMessage;
      const text = finalText([msg]);
      if (text) lastText = text;
    }
    opts.onUpdate?.(lastText || "(running…)");
    emitActivitySnapshot(false);
  };

  const spawnFn: SpawnImpl =
    opts.spawnImpl ??
    ((command, args, spawnOpts) =>
      spawn(command, args, spawnOpts) as unknown as FakeChild);
  const workerPromptSource: WorkerPromptSource = opts.workerPromptSource ?? "default";
  const toolFilterActive = opts.toolFilter?.enabled === true;
  let promptDir: string | undefined;
  let promptFile: string | undefined;
  let toolFilterConfigFile: string | undefined;
  const cleanupPrompt = () => {
    if (!promptDir) return;
    const dir = promptDir;
    promptDir = undefined;
    promptFile = undefined;
    toolFilterConfigFile = undefined;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort: temp dir under os.tmpdir() is reclaimed by the OS eventually
    }
  };
  try {
    promptDir = fs.mkdtempSync(path.join(os.tmpdir(), "smart-dispatch-worker-"));
    promptFile = path.join(promptDir, "prompt.md");
    fs.writeFileSync(promptFile, opts.systemPrompt ?? DEFAULT_WORKER_PROMPT, "utf8");
    if (toolFilterActive) {
      toolFilterConfigFile = path.join(promptDir, "tool-filter.json");
      fs.writeFileSync(toolFilterConfigFile, JSON.stringify(opts.toolFilter), "utf8");
    }
  } catch (e) {
    cleanupPrompt();
    return {
      text: "",
      truncatedBytes: 0,
      usage,
      exitCode: null,
      stderr: `worker prompt write failed: ${e instanceof Error ? e.message : String(e)}`,
      transcript: { v: 1, events: [], droppedEvents: 0, droppedBytes: 0 },
      toolCallCount: 0,
      aborted: false,
      workerPromptSource,
    };
  }
  let inv: { command: string; args: string[] };
  try {
    inv = (opts.invocation ?? ((a: string[]) => getPiInvocation(a)))(
      buildChildArgs({
        ...opts,
        systemPromptFile: promptFile,
        toolFilterExtension: toolFilterActive ? (opts.toolFilterExtensionPath ?? defaultToolFilterExtensionPath()) : undefined,
      }),
    );
  } catch (e) {
    cleanupPrompt();
    return {
      text: "",
      truncatedBytes: 0,
      usage,
      exitCode: null,
      stderr: e instanceof Error ? e.message : String(e),
      transcript: { v: 1, events: [], droppedEvents: 0, droppedBytes: 0 },
      toolCallCount: 0,
      aborted: false,
      workerPromptSource,
      droppedLines: 0,
    };
  }
  const groupKill = opts.groupKill;

  return new Promise<DispatchResult>((resolve) => {
    let proc: FakeChild;
    let settled = false;
    let exited = false;
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    const kill = () => {
      if (closed || exited || proc.exitCode !== null || proc.signalCode !== null) return;
      const killed = groupKill ? killChildTree(proc, "SIGTERM", groupKill) : killChildTree(proc, "SIGTERM");
      if (!killed) return;
      killTimer = setTimeout(() => {
        if (closed || exited || settled) return;
        const killed2 = groupKill ? killChildTree(proc, "SIGKILL", groupKill) : killChildTree(proc, "SIGKILL");
        void killed2;
        forceTimer = setTimeout(() => finish(null), 2000);
      }, KILL_ESCALATION_MS);
    };
    const finish = (exitCode: number | null, signal?: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      dispatchSettled = true;
      closed = true;
      timing?.mark("close");
      clearActivityTimers();
      if (killTimer) clearTimeout(killTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
      if (bufferOverflow) stdoutDecoder.end();
      else buffer += stdoutDecoder.end();
      appendStderr(stderrDecoder.end());
      if (buffer.trim()) processLine(buffer);
      if (proc) unregisterLiveChild(proc);
      cleanupPrompt();
      resolve({
        text: lastText,
        truncatedBytes: lastText ? truncateOutput(lastText).omittedBytes : 0,
        usage,
        exitCode,
        stderr,
        stopReason: lastStopReason,
        errorMessage: lastErrorMessage,
        transcript: buildTranscript(),
        toolCallCount,
        aborted,
        signal: signal ?? undefined,
        workerPromptSource,
        droppedLines,
      });
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };

    try {
      const childEnv: Record<string, string | undefined> = { ...process.env, ...(opts.env ?? {}), [CHILD_ENV_MARKER]: "1" };
      if (toolFilterConfigFile) childEnv[TOOL_FILTER_CONFIG_ENV] = toolFilterConfigFile;
      else delete childEnv[TOOL_FILTER_CONFIG_ENV];
      proc = spawnFn(inv.command, inv.args, {
        cwd: opts.cwd,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: childEnv,
      });
    } catch (e) {
      appendStderr(e instanceof Error ? e.message : String(e));
      finish(null);
      return;
    }

    timing?.mark("spawn");
    registerLiveChild(proc, groupKill);

    proc.stdout.on("data", (d) => {
      timing?.mark("first-stdout");
      let chunk = stdoutDecoder.write(d);
      if (bufferOverflow) {
        const nl = chunk.indexOf("\n");
        if (nl === -1) {
          transcriptDroppedBytes += Buffer.byteLength(chunk, "utf8");
          return;
        }
        transcriptDroppedBytes += Buffer.byteLength(chunk.slice(0, nl + 1), "utf8");
        chunk = chunk.slice(nl + 1);
        bufferOverflow = false;
        if (!chunk) return;
      }
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line);
      if (buffer.length > PARTIAL_LINE_CAP) {
        transcriptDroppedBytes += Buffer.byteLength(buffer, "utf8");
        buffer = "";
        bufferOverflow = true;
        droppedLines++;
      }
    });
    proc.stderr.on("data", (d) => {
      appendStderr(stderrDecoder.write(d));
    });
    proc.on("exit", () => {
      exited = true;
    });
    proc.on("close", (code, sig) => finish(code, sig));
    proc.on("error", (e) => {
      appendStderr(e.message);
      finish(null);
    });

    if (opts.onActivity && activityHeartbeatMs > 0) {
      activityHeartbeatTimer = setInterval(() => emitActivitySnapshot(true), activityHeartbeatMs);
      const ht = activityHeartbeatTimer as unknown as { unref?: () => void };
      if (typeof ht.unref === "function") ht.unref();
    }

    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}
