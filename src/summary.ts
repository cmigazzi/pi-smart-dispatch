/**
 * Pure helpers for the smart_dispatch collapsed view: child text sanitizing, a summary of the
 * child's final answer, a digest of the retained transcript, and the call-line objective.
 * No pi imports; nothing here throws on malformed input.
 */

export interface AnswerLine {
  label?: string;
  text: string;
}

export interface AnswerSummary {
  /** Status keyword of a `STATUS:` card line (e.g. `DONE`), when present. */
  status?: string;
  headline: string;
  lines: AnswerLine[];
  /** Substantive lines (or card entries) not shown in `headline` or `lines`. */
  more: number;
}

export interface Digest {
  counts: Record<string, number>;
  failed: number;
  touched: string[];
  notRetained: number;
  /** True when the transcript is missing, dropped events, or lacks issued tool calls, so counts and touched files may be incomplete. */
  partial: boolean;
}

// Escape sequences (CSI, OSC, two-byte) first, then any remaining C0/C1 control characters (ESC included).
const ESCAPE_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-Z\\-_]/g;
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Child-supplied text as plain display text: escapes, control characters and CR removed; tabs become two spaces; newlines kept. */
export function cleanChildText(text: unknown): string {
  if (typeof text !== "string") return "";
  return text.replace(ESCAPE_SEQUENCE, "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ").replace(CONTROL_CHARS, "");
}

/** Cleaned, trimmed, non-empty lines of child-supplied text. */
export function nonEmptyLines(text: unknown): string[] {
  return cleanChildText(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

const CARD_LABELS = ["STATUS", "Verdict", "Done", "Not done", "Partially done", "Result", "Found", "Changed", "Verified", "Checked", "Decision", "Risk", "Next", "Summary"];
const CARD_LINE = new RegExp(`^\\s*(?:[-*+]\\s+)?(?:\\*\\*|__)?(${CARD_LABELS.join("|")})(?:\\*\\*|__)?\\s*:(?:\\*\\*|__)?(.*)$`, "i");
const NOTICE_LINE = /^\s*\[(?:Output truncated|smart_dispatch warning)/;
const FENCE_LINE = /^\s*(?:```|~~~)/;
const HEADING_LINE = /^#{1,6}(?:\s|$)/;
const RULE_LINE = /^([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_SEPARATOR = /^[\s|:-]+$/;
const BLOCKQUOTE = /^\s*>+\s?/;
const LIST_MARKER = /^\s*(?:[-*+]|\d+[.)])\s+/;

/** Strip markdown emphasis/code markers and collapse whitespace. */
const plain = (s: string): string => s.replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();

const isTableSeparator = (t: string): boolean => t.includes("|") && t.includes("-") && TABLE_SEPARATOR.test(t);

/** `| a | b |` → `a · b`. */
const tableRow = (t: string): string =>
  t
    .replace(/^\|/, "")
    .replace(/\|\s*$/, "")
    .split("|")
    .map((c) => c.trim())
    .filter(Boolean)
    .join(" \u00b7 ");

interface CardEntry {
  key: string;
  label: string;
  value: string;
}

/**
 * Value of a card label. An empty inline value (`**Changed:**` followed by a bullet list) continues over the
 * following non-blank lines, joined with `; `, until a blank line, heading, fence or another card label.
 */
function cardValue(lines: string[], index: number, inline: string): string {
  if (inline) return inline;
  const parts: string[] = [];
  for (let j = index + 1; j < lines.length; j++) {
    const t = lines[j].trim();
    if (!t || CARD_LINE.test(lines[j]) || HEADING_LINE.test(t) || FENCE_LINE.test(t)) break;
    parts.push(plain(t.replace(LIST_MARKER, "")));
  }
  return parts.filter(Boolean).join("; ");
}

/** `DONE — rewrote the parser` → `DONE`; `Partially done (2 of 3)` → `Partially done`. */
function statusKeyword(value: string): string | undefined {
  const keyword = value
    .split(/\s[\u2014\u2013-]\s|[:(;,]/)[0]
    .replace(/\.$/, "")
    .trim()
    .slice(0, 40)
    .trim();
  return keyword || undefined;
}

/** Per line: true for a fence marker or a line inside a fenced block. */
function fencedMask(lines: string[]): boolean[] {
  let inFence = false;
  return lines.map((line) => {
    if (FENCE_LINE.test(line)) {
      inFence = !inFence;
      return true;
    }
    return inFence;
  });
}

/** Substantive prose lines: headings, rules, fenced code, table separators and table header rows are skipped. */
function proseLines(lines: string[]): string[] {
  const out: string[] = [];
  const fenced = fencedMask(lines);
  for (let i = 0; i < lines.length; i++) {
    if (fenced[i]) continue;
    const t = lines[i].trim();
    if (!t || HEADING_LINE.test(t) || RULE_LINE.test(t) || isTableSeparator(t)) continue;
    if (t.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1].trim())) continue;
    const s = t.replace(BLOCKQUOTE, "");
    const text = plain(s.startsWith("|") ? tableRow(s) : s.replace(LIST_MARKER, ""));
    if (text) out.push(text);
  }
  return out;
}

function summarize(text: unknown): AnswerSummary {
  const all = cleanChildText(text).split("\n");
  let end = all.length;
  while (end > 0 && (!all[end - 1].trim() || NOTICE_LINE.test(all[end - 1]))) end--;
  const lines = all.slice(0, end);
  if (lines.every((l) => !l.trim())) return { headline: "(no output)", lines: [], more: 0 };

  const entries: CardEntry[] = [];
  const fenced = fencedMask(lines);
  lines.forEach((line, index) => {
    if (fenced[index]) return;
    const m = CARD_LINE.exec(line);
    if (!m) return;
    const label = CARD_LABELS.find((l) => l.toLowerCase() === m[1].toLowerCase()) ?? m[1];
    entries.push({ key: label.toLowerCase(), label, value: plain(cardValue(lines, index, plain(m[2]))) });
  });
  if (entries.length >= 2) {
    const valued = entries.filter((e) => e.value);
    const first = (...keys: string[]): CardEntry | undefined => {
      for (const key of keys) {
        const hit = valued.find((e) => e.key === key);
        if (hit) return hit;
      }
      return undefined;
    };
    const statusEntry = first("status");
    const head = statusEntry ?? first("result", "verdict", "done", "summary") ?? first("partially done", "not done") ?? valued[0];
    if (head) {
      const shown: CardEntry[] = [];
      for (const key of ["changed", "risk", "next"]) {
        const hit = valued.find((e) => e.key === key && e !== head);
        if (hit) shown.push(hit);
      }
      const more = valued.filter((e) => e !== head && !shown.includes(e)).length;
      const status = statusEntry ? statusKeyword(statusEntry.value) : undefined;
      return {
        ...(status ? { status } : {}),
        headline: head.value,
        lines: shown.map((e) => ({ label: e.label, text: e.value })),
        more,
      };
    }
  }

  const prose = proseLines(lines);
  if (prose.length > 0) {
    return { headline: prose[0], lines: prose.slice(1, 3).map((t) => ({ text: t })), more: Math.max(0, prose.length - 3) };
  }
  // Only code (or fence markers): show the first code line rather than claiming there is no output.
  const fallback = lines.filter((l) => !FENCE_LINE.test(l)).map(plain).find(Boolean);
  return { headline: fallback ?? "(no output)", lines: [], more: 0 };
}

/**
 * Summary of the child's final answer. Card mode when at least two known labels (`STATUS:`, `Done:`, `Found:`, ...)
 * are present; otherwise prose mode. Trailing `[Output truncated...]` / `[smart_dispatch warning...]` lines are ignored.
 */
export function summarizeAnswer(text: unknown): AnswerSummary {
  try {
    return summarize(text);
  } catch {
    return { headline: "(no output)", lines: [], more: 0 };
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

const PATH_ARG = /"(?:path|file_path)"\s*:\s*"((?:[^"\\]|\\.)*)"/;

/** A complete `path`/`file_path` string from a possibly cut JSON args preview; a cut value is not matched. */
function pathFromArgs(preview: unknown): string | undefined {
  if (typeof preview !== "string") return undefined;
  const m = PATH_ARG.exec(preview);
  if (!m) return undefined;
  let decoded: unknown = m[1];
  try {
    decoded = JSON.parse(`"${m[1]}"`);
  } catch {
    // keep the raw capture
  }
  const path = typeof decoded === "string" ? cleanChildText(decoded).trim() : "";
  return path || undefined;
}

function computeDigest(details: unknown): Digest {
  const d: Record<string, unknown> = isRecord(details) ? details : {};
  const transcript = isRecord(d.transcript) ? d.transcript : undefined;
  const events = transcript && Array.isArray(transcript.events) ? (transcript.events as unknown[]) : undefined;
  const droppedEvents = transcript?.droppedEvents;
  const droppedBytes = transcript?.droppedBytes;
  // Cut bytes alone (long args or text) do not make the transcript partial: every call is still retained.
  const malformed = !events || !isCount(droppedEvents) || !isCount(droppedBytes);

  const counts = new Map<string, number>();
  const touched: string[] = [];
  let failed = 0;
  let retained = 0;
  for (const ev of events ?? []) {
    if (!isRecord(ev)) continue;
    if (ev.role === "toolResult") {
      if (ev.isError === true) failed++;
      continue;
    }
    if (ev.role !== "assistant" || !Array.isArray(ev.toolCalls)) continue;
    for (const call of ev.toolCalls as unknown[]) {
      if (!isRecord(call)) continue;
      retained++;
      const name = cleanChildText(typeof call.name === "string" ? call.name : "").trim() || "unknown";
      counts.set(name, (counts.get(name) ?? 0) + 1);
      if (name === "edit" || name === "write") {
        const path = pathFromArgs(call.argsPreview);
        if (path && !touched.includes(path)) touched.push(path);
      }
    }
  }
  const reported = d.toolCallCount;
  const notRetained = typeof reported === "number" && Number.isFinite(reported) ? Math.max(0, Math.floor(reported) - retained) : 0;
  const partial = malformed || (droppedEvents as number) > 0 || notRetained > 0;
  return { counts: Object.fromEntries(counts), failed, touched, notRetained, partial };
}

/**
 * Digest of the retained transcript: tool-call counts by name, failed tool results, edited/written paths and how many
 * issued calls were not retained. Tolerant of missing, malformed or cut data; `partial` marks incomplete transcripts.
 */
export function digest(details: unknown): Digest {
  try {
    return computeDigest(details);
  } catch {
    return { counts: {}, failed: 0, touched: [], notRetained: 0, partial: true };
  }
}

/** The task's objective: leading `OBJECTIVE:` removed, then its first non-empty line (not truncated). */
export function objectiveLine(task: unknown): string {
  try {
    const body = cleanChildText(task).replace(/^\s*(?:\*\*)?objective:(?:\*\*)?/i, "");
    return nonEmptyLines(body)[0] ?? "";
  } catch {
    return "";
  }
}
