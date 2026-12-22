/**
 * Pure helpers turning a smart_dispatch child transcript into paired steps (narration, tool call + result) with
 * readable one-line tool labels. No pi imports; nothing here throws on malformed input.
 */

import type { TranscriptEvent } from "./dispatch.ts";
import { cleanChildText, nonEmptyLines } from "./summary.ts";

export interface LabelOptions {
  cwd?: string;
  home?: string;
}

export type Step =
  | { kind: "user"; text: string }
  | { kind: "narration"; text: string; thinkingChars: number; truncatedChars?: number }
  | {
      kind: "call";
      name: string;
      label: string;
      state: "pending" | "ok" | "error";
      resultLine?: string;
      resultSize?: number;
      thinkingChars: number;
      /** `at` of the issuing assistant event (ms since the dispatch started), when recorded. */
      startedAt?: number;
      /** The child's measured call time, else a sequential-batch estimate from `at`; omitted when neither is known. */
      durationMs?: number;
    };

type CallStep = Extract<Step, { kind: "call" }>;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

/** Parsed args plus the keys whose string value was cut by the end of the preview. */
interface ParsedArgs {
  args: Record<string, unknown>;
  cut: Set<string>;
}

const RECOVERED_STRING_KEYS = ["command", "path", "file_path", "pattern"];
const RECOVERED_NUMBER_KEYS = ["offset", "limit"];

function decodeJsonString(raw: string): string {
  try {
    const decoded: unknown = JSON.parse(`"${raw}"`);
    return typeof decoded === "string" ? decoded : raw;
  } catch {
    return raw;
  }
}

/** JSON args, or the known keys recovered by regex from a cut/invalid preview. */
function parseArgs(preview: string): ParsedArgs {
  try {
    const parsed: unknown = JSON.parse(preview);
    if (isRecord(parsed)) return { args: parsed, cut: new Set() };
  } catch {
    // recover below
  }
  const args: Record<string, unknown> = {};
  const cut = new Set<string>();
  for (const key of RECOVERED_STRING_KEYS) {
    const m = new RegExp(`(?<!\\\\)"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(")?`).exec(preview);
    if (!m) continue;
    if (m[2]) {
      args[key] = decodeJsonString(m[1]);
      continue;
    }
    // Unterminated: only trust it when the preview ends inside the value (a dangling `\` included).
    const rest = preview.slice(m.index + m[0].length);
    if (rest !== "" && rest !== "\\") continue;
    // A cut `\uXX` escape would make decoding fail; drop a trailing partial escape first.
    args[key] = decodeJsonString(m[1].replace(/\\u[0-9a-fA-F]{0,3}$/, ""));
    cut.add(key);
  }
  for (const key of RECOVERED_NUMBER_KEYS) {
    const m = new RegExp(`(?<!\\\\)"${key}"\\s*:\\s*(-?\\d+)(?=\\s*[,}])`).exec(preview);
    if (m) args[key] = Number(m[1]);
  }
  return { args, cut };
}

/** Cleaned single-line text: control characters removed, newlines collapsed to spaces. */
const oneLine = (s: string): string => cleanChildText(s).replace(/\s*\n\s*/g, " ").trim();

function str(parsed: ParsedArgs, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const v = parsed.args[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

const isCutKey = (parsed: ParsedArgs, ...keys: string[]): boolean => {
  for (const key of keys) {
    const v = parsed.args[key];
    if (typeof v === "string" && v.trim()) return parsed.cut.has(key);
  }
  return false;
};

function num(parsed: ParsedArgs, key: string): number | undefined {
  const v = parsed.args[key];
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\s*-?\d+\s*$/.test(v)) return Number(v);
  return undefined;
}

const trimSlash = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** Path relative to `cwd` when under it, else with the `home` prefix replaced by `~`. */
function shortenPath(path: string, opts: LabelOptions): string {
  const cwd = typeof opts.cwd === "string" && opts.cwd ? trimSlash(opts.cwd) : undefined;
  const home = typeof opts.home === "string" && opts.home ? trimSlash(opts.home) : undefined;
  if (cwd && cwd !== "/") {
    if (path === cwd) return ".";
    if (path.startsWith(`${cwd}/`)) return path.slice(cwd.length + 1);
  }
  if (home && home !== "/") {
    if (path === home) return "~";
    if (path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  }
  return path;
}

function pathLabel(parsed: ParsedArgs, opts: LabelOptions): string | undefined {
  const raw = str(parsed, "path", "file_path");
  if (raw === undefined) return undefined;
  const path = shortenPath(oneLine(raw), opts);
  return isCutKey(parsed, "path", "file_path") ? `${path}\u2026` : path;
}

const CD_PREFIX = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/;

function bashLabel(parsed: ParsedArgs): string {
  const raw = str(parsed, "command");
  if (raw === undefined) return "";
  const clean = cleanChildText(raw);
  let command = clean;
  while (CD_PREFIX.test(command)) command = command.replace(CD_PREFIX, "");
  if (!command.trim()) command = clean;
  const lines = command
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" \u23ce ");
  return `$ ${lines}${parsed.cut.has("command") ? "\u2026" : ""}`;
}

function rangeLabel(parsed: ParsedArgs): string {
  const offset = num(parsed, "offset");
  const limit = num(parsed, "limit");
  if (offset !== undefined && limit !== undefined) return `:${offset}-${offset + limit - 1}`;
  if (offset !== undefined) return `:${offset}-`;
  if (limit !== undefined) return `:1-${limit}`;
  return "";
}

function patternLabel(parsed: ParsedArgs): string | undefined {
  const raw = str(parsed, "pattern");
  if (raw === undefined) return undefined;
  return `${oneLine(raw)}${parsed.cut.has("pattern") ? "\u2026" : ""}`;
}

const MAX_ARG_VALUE = 40;

function genericLabel(parsed: ParsedArgs): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(parsed.args)) {
    if (parts.length >= 2) break;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    let text = typeof value === "string" ? oneLine(value) : String(value);
    let cut = parsed.cut.has(key);
    if (text.length > MAX_ARG_VALUE) {
      text = text.slice(0, MAX_ARG_VALUE).trimEnd();
      cut = true;
    }
    parts.push(`${oneLine(key)}=${text}${cut ? "\u2026" : ""}`);
  }
  return parts.join(" ");
}

function label(name: string, argsPreview: string, opts: LabelOptions): string {
  const parsed = parseArgs(argsPreview);
  switch (name.trim().toLowerCase()) {
    case "bash":
      return bashLabel(parsed);
    case "read": {
      const path = pathLabel(parsed, opts);
      return path === undefined ? "" : `${path}${rangeLabel(parsed)}`;
    }
    case "edit": {
      const path = pathLabel(parsed, opts) ?? "";
      const edits = parsed.args.edits;
      return Array.isArray(edits) && edits.length > 1 ? `${path} (${edits.length} edits)`.trim() : path;
    }
    case "write":
      return pathLabel(parsed, opts) ?? "";
    case "grep": {
      const pattern = patternLabel(parsed);
      const path = pathLabel(parsed, opts);
      return [pattern === undefined ? undefined : `/${pattern}/`, path].filter(Boolean).join(" ");
    }
    case "find":
      return [patternLabel(parsed), pathLabel(parsed, opts)].filter(Boolean).join(" ");
    case "ls":
      return pathLabel(parsed, opts) ?? ".";
    default:
      return genericLabel(parsed);
  }
}

/**
 * One-line label for a child tool call, without the tool name (the caller shows it separately): `$ <command>` for
 * bash, the shortened path (plus range / edit count) for file tools, `/pattern/ path` for grep, and up to two scalar
 * `key=value` args for other tools. Cut or invalid JSON previews are recovered for the known keys; a value cut by the
 * end of the preview ends with `…`. Missing or empty previews give `""`.
 */
export function toolLabel(name: string, argsPreview: string | undefined, opts: LabelOptions = {}): string {
  try {
    if (typeof argsPreview !== "string" || !argsPreview.trim()) return "";
    const result = label(typeof name === "string" ? name : "", argsPreview, isRecord(opts) ? opts : {});
    return cleanChildText(result).replace(/\n/g, " ");
  } catch {
    return "";
  }
}

const thinkingOf = (event: Record<string, unknown>): number => (isCount(event.thinkingChars) ? event.thinkingChars : 0);

/** Optional transcript fields absent from sessions recorded before timing/ids were retained. */
interface TimedEvent {
  at?: unknown;
  toolCallId?: unknown;
  durationMs?: unknown;
}

const atOf = (event: TimedEvent): number | undefined => (typeof event.at === "number" && Number.isFinite(event.at) ? event.at : undefined);
const idOf = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/** Calls issued by one assistant event; `prev` is the `at` of the batch's last completing result (if any yet). */
interface Batch {
  at: number | undefined;
  prev?: { at: number | undefined };
}

interface PendingCall {
  step: CallStep;
  id: string | undefined;
  batch: Batch;
}

/** Pending entry a result completes: the call with its `toolCallId` when still pending, else the oldest (FIFO). */
export function takePending<T extends { id: string | undefined }>(pending: T[], toolCallId: unknown): T | undefined {
  const id = idOf(toolCallId);
  const i = id === undefined ? -1 : pending.findIndex((p) => p.id === id);
  return pending.splice(Math.max(0, i), 1)[0];
}

function durationOf(batch: Batch, resultAt: number | undefined): number | undefined {
  if (resultAt === undefined || batch.at === undefined) return undefined;
  if (batch.prev && batch.prev.at === undefined) return undefined;
  const start = batch.prev ? Math.max(batch.at, batch.prev.at as number) : batch.at;
  return Math.max(0, resultAt - start);
}

function stepsOf(events: readonly unknown[], opts: LabelOptions): Step[] {
  const steps: Step[] = [];
  const pending: PendingCall[] = [];
  for (const event of events) {
    if (!isRecord(event)) continue;
    if (event.role === "user") {
      steps.push({ kind: "user", text: cleanChildText(event.text) });
      continue;
    }
    if (event.role === "toolResult") {
      const entry = takePending(pending, (event as TimedEvent).toolCallId);
      if (!entry) continue;
      const call = entry.step;
      call.state = event.isError === true ? "error" : "ok";
      const line = nonEmptyLines(event.text)[0];
      if (line) call.resultLine = line;
      if (isCount(event.size)) call.resultSize = event.size;
      const resultAt = atOf(event);
      const own = (event as TimedEvent).durationMs;
      const duration = isCount(own) ? own : durationOf(entry.batch, resultAt);
      if (duration !== undefined) call.durationMs = duration;
      entry.batch.prev = { at: resultAt };
      continue;
    }
    if (event.role !== "assistant") continue;
    let thinkingChars = thinkingOf(event);
    const text = cleanChildText(event.text).trim();
    if (text) {
      const step: Extract<Step, { kind: "narration" }> = { kind: "narration", text, thinkingChars };
      if (isCount(event.truncatedChars) && event.truncatedChars > 0) step.truncatedChars = event.truncatedChars;
      steps.push(step);
      thinkingChars = 0;
    }
    const batch: Batch = { at: atOf(event) };
    const calls: unknown[] = Array.isArray(event.toolCalls) ? event.toolCalls : [];
    for (const raw of calls) {
      const call = isRecord(raw) ? raw : {};
      const name = (typeof call.name === "string" ? oneLine(call.name) : "") || "unknown";
      const argsPreview = typeof call.argsPreview === "string" ? call.argsPreview : undefined;
      const step: CallStep = { kind: "call", name, label: toolLabel(name, argsPreview, opts), state: "pending", thinkingChars };
      if (batch.at !== undefined) step.startedAt = batch.at;
      thinkingChars = 0;
      steps.push(step);
      pending.push({ step, id: idOf(call.id), batch });
    }
  }
  return steps;
}

/**
 * Transcript events as steps: user messages, assistant narration (before the calls it announces) and tool calls paired
 * with their results. A tool result carrying a `toolCallId` completes the pending call with that `id`; otherwise (no
 * id, or no pending call with it) it completes the oldest pending call (FIFO over the whole list). Orphan results are
 * ignored and calls without a result stay `pending`. An event's `thinkingChars` goes on its first emitted step.
 * With per-event `at`, a call gets `startedAt`. Once answered, its `durationMs` is the child's own measured duration
 * carried by the result (`durationMs`, valid even when calls of one message run in parallel). For results without it
 * (older sessions / older pi), a sequential-batch estimate from timestamps is used: the result's `at` minus the later
 * of its assistant event's `at` and the previous result completing a call of the same event; no `at`, no duration.
 * A narration keeps its event's `truncatedChars` (characters not retained) when > 0.
 */
export function buildSteps(events: readonly TranscriptEvent[], opts: LabelOptions = {}): Step[] {
  try {
    if (!Array.isArray(events)) return [];
    return stepsOf(events, isRecord(opts) ? opts : {});
  } catch {
    return [];
  }
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Human byte size: `512 B`, `4.8 KB`, `1.2 MB`; `?` for anything but a finite non-negative number. */
export function formatBytes(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "?";
  if (n < 1024) return `${Math.round(n)} B`;
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  if (value.toFixed(1) === "1024.0" && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(1)} ${UNITS[unit]}`;
}

/** Short duration: `0.0s`, `4.2s` (< 10 s), `42s` (< 1 min), `1m05s` (< 1 h), `1h02m`; `?` for anything but a finite non-negative number. */
export function formatDuration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "?";
  if (ms < 10_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)}s`;
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m${String(totalSeconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(totalSeconds / 3600)}h${String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0")}m`;
}
