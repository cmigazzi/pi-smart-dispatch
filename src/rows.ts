/**
 * Width-aware row rendering for the smart_dispatch result views: a `Rows` component that never returns a line wider
 * than the render width, and the step rows (tool calls, narration, brief) built on `buildSteps`.
 */

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatBytes, formatDuration, type Step } from "./steps.ts";

export type ThemeLike = { fg: (style: string, text: string) => string; bold: (text: string) => string; italic: (text: string) => string };

// truncateToWidth emits \x1b[0m (full SGR reset) around the ellipsis, which kills the host Box background mid-line (from "…" onward renders on the terminal default bg). Inputs here are plain text, so no intentional resets are lost by stripping them.
export const truncatePlain = (text: string, width: number) => truncateToWidth(text, width, "\u2026").replaceAll("\x1b[0m", "");

/** Component whose lines are built for the render width; every returned line fits that width. Cached per width. */
export class Rows {
  private readonly build: (width: number) => string[];
  private cache: { width: number; lines: string[] } | undefined;

  constructor(build: (width: number) => string[]) {
    this.build = build;
  }

  render(width: number): string[] {
    const w = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
    if (this.cache?.width === w) return this.cache.lines;
    let lines: string[];
    try {
      lines = this.build(w)
        .flatMap((line) => line.split("\n"))
        .map((line) => (visibleWidth(line) > w ? truncatePlain(line, w) : line));
    } catch {
      lines = [truncatePlain("(render error)", w)];
    }
    this.cache = { width: w, lines };
    return lines;
  }

  invalidate(): void {
    this.cache = undefined;
  }
}

type CallStep = Extract<Step, { kind: "call" }>;
type NarrationStep = Extract<Step, { kind: "narration" }>;

/**
 * Live views mark a call without a result as running (`running 4s` when `nowMs`, the ms since the dispatch started,
 * and the call's `startedAt` are known); the done view as never answered.
 */
export interface StepRowOptions {
  live: boolean;
  nowMs?: number;
}

const NAME_WIDTH = 6;
/** Narrowest label kept next to the meta before the meta is dropped. */
const MIN_LABEL = 12;
const LABEL_MAX_ROWS = 3;
const NARRATION_MAX_ROWS = 6;
const ERROR_INDENT = "        ";
const THOUGHT = " \u00b7 thought";

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (text: string): string[] => Array.from(segmenter.segment(text), (s) => s.segment);
const width = (text: string): number => visibleWidth(text);

/**
 * Wraps plain text into rows of at most `first` columns, then `rest` columns, preferring to break at a space. Stops after `maxRows` rows; `remaining` counts the graphemes left out.
 */
export function wrapPlain(text: string, first: number, rest: number, maxRows: number): { rows: string[]; remaining: number } {
  const chars = graphemes(text);
  const rows: string[] = [];
  let start = 0;
  while (start < chars.length && rows.length < maxRows) {
    const limit = Math.max(1, rows.length === 0 ? first : rest);
    let end = start;
    let used = 0;
    while (end < chars.length && used + width(chars[end]) <= limit) used += width(chars[end++]);
    if (end === start) end++;
    if (end >= chars.length) {
      rows.push(chars.slice(start).join(""));
      start = chars.length;
      break;
    }
    // Break at the last space unless that would leave the row less than half full.
    const space = chars.lastIndexOf(" ", end);
    const atSpace = space > start && space - start >= (end - start) / 2;
    rows.push(chars.slice(start, atSpace ? space : end).join("").trimEnd());
    start = atSpace ? space + 1 : end;
  }
  return { rows: rows.length ? rows : [""], remaining: chars.length - start };
}

/** `wrapPlain` capped at `maxRows` rows whose last row is cut with `…` when text is left over. */
export function wrapClipped(text: string, first: number, rest: number, maxRows: number): string[] {
  if (maxRows <= 1) return [truncatePlain(text, Math.max(1, first))];
  const head = wrapPlain(text, first, rest, maxRows - 1);
  if (head.remaining === 0) return head.rows;
  const chars = graphemes(text);
  return [...head.rows, truncatePlain(chars.slice(chars.length - head.remaining).join(""), Math.max(1, rest))];
}

function glyph(step: CallStep, opts: StepRowOptions, theme: ThemeLike): { plain: string; styled: string } {
  const [plain, style] =
    step.state === "ok" ? ["\u2713", "success"] : step.state === "error" ? ["\u2717", "error"] : opts.live ? ["\u25b6", "warning"] : ["?", "muted"];
  return { plain, styled: theme.fg(style, plain) };
}

type Seg = { plain: string; styled: string };

const joinSegs = (segs: Seg[]): Seg | undefined =>
  segs.length ? { plain: segs.map((s) => s.plain).join("  "), styled: segs.map((s) => s.styled).join("  ") } : undefined;

/** Whole seconds under 10 s (the live view refreshes once a second), else `formatDuration`. */
function runningFor(step: CallStep, nowMs: number | undefined): string | undefined {
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs) || step.startedAt === undefined) return undefined;
  const ms = Math.max(0, nowMs - step.startedAt);
  return ms < 10_000 ? `${Math.floor(ms / 1000)}s` : formatDuration(ms);
}

function meta(step: CallStep, opts: StepRowOptions, theme: ThemeLike): Seg | undefined {
  const muted = (plain: string): Seg => ({ plain, styled: theme.fg("muted", plain) });
  if (step.state === "pending") {
    if (!opts.live) return muted("no result retained");
    const running = runningFor(step, opts.nowMs);
    return muted(running ? `running ${running}` : "running");
  }
  const segs: Seg[] = [];
  if (step.state === "error") segs.push({ plain: "error", styled: theme.fg("error", "error") });
  else if (step.resultSize !== undefined) segs.push(muted(formatBytes(step.resultSize)));
  if (step.durationMs !== undefined) segs.push(muted(formatDuration(step.durationMs)));
  return joinSegs(segs);
}

/**
 * `<glyph> <name> <label>` with the meta (`<size>  <duration>`, `error  <duration>`, `running 4s`) right-aligned on the first row. One row when `wrap` is off (label cut to
 * fit), else the label wraps under itself for up to LABEL_MAX_ROWS rows, then `… +N chars`. A failed call adds
 * `↳ <first result line>`. The meta is dropped before the label is cut below MIN_LABEL columns.
 */
export function callRows(step: CallStep, w: number, theme: ThemeLike, opts: StepRowOptions & { wrap: boolean }): string[] {
  const g = glyph(step, opts, theme);
  const name = step.name + " ".repeat(Math.max(0, NAME_WIDTH - width(step.name)));
  const prefix = `${g.styled} ${theme.fg("accent", name)} `;
  const indent = width(`${g.plain} ${name} `);
  const room = w - indent;
  const m = meta(step, opts, theme);
  const metaCols = m ? width(m.plain) + 1 : 0;
  const labelCols = width(step.label);
  const keepMeta = m !== undefined && (labelCols + metaCols <= room || room - metaCols >= MIN_LABEL);
  const firstRoom = keepMeta ? room - metaCols : room;

  const labelRows = opts.wrap ? wrapPlain(step.label, firstRoom, room, LABEL_MAX_ROWS) : { rows: [labelCols <= firstRoom ? step.label : truncatePlain(step.label, Math.max(0, firstRoom))], remaining: 0 };
  const firstLabel = labelRows.rows[0];
  const thought = step.thinkingChars > 0 && width(firstLabel) + width(THOUGHT) <= firstRoom ? THOUGHT : "";
  let first = prefix + theme.fg("toolOutput", firstLabel) + (thought ? theme.fg("muted", thought) : "");
  if (keepMeta && m) first += " ".repeat(Math.max(1, firstRoom - width(firstLabel) - width(thought) + 1)) + m.styled;

  const pad = " ".repeat(indent);
  const rows = [first, ...labelRows.rows.slice(1).map((r) => pad + theme.fg("toolOutput", r))];
  if (labelRows.remaining > 0) rows.push(pad + theme.fg("muted", `\u2026 +${labelRows.remaining} chars`));
  if (step.state === "error" && step.resultLine) rows.push(theme.fg("muted", truncatePlain(`${ERROR_INDENT}\u21b3 ${step.resultLine}`, w)));
  return rows;
}

/**
 * Muted italic `“text”`: the first line cut to width, or (wrap) every line wrapped, at most `maxRows` (default
 * NARRATION_MAX_ROWS) rows then `…`, followed by `… N chars not retained` when the transcript cut the text.
 */
export function narrationRows(step: NarrationStep, w: number, theme: ThemeLike, opts: { wrap: boolean; maxRows?: number }): string[] {
  const style = (text: string) => theme.fg("muted", theme.italic(text));
  const lines = step.text.split("\n").map((l) => l.trim()).filter(Boolean);
  const room = Math.max(1, w - 4);
  const thought = step.thinkingChars > 0 ? THOUGHT : "";
  if (!opts.wrap) {
    const line = lines[0] ?? "";
    const body = width(line) <= room ? line : truncatePlain(line, room);
    const fitsThought = thought && width(body) + width(thought) <= room;
    return [style(`  \u201c${body}\u201d`) + (fitsThought ? theme.fg("muted", thought) : "")];
  }
  const maxRows = opts.maxRows ?? NARRATION_MAX_ROWS;
  const rows: string[] = [];
  let cut = false;
  for (const line of lines) {
    const left = maxRows - rows.length;
    if (left <= 0) {
      cut = true;
      break;
    }
    const wrapped = wrapPlain(line, room, room, left);
    rows.push(...wrapped.rows);
    if (wrapped.remaining > 0) cut = true;
  }
  const out = rows.map((r, i) => `${i === 0 ? "  \u201c" : "   "}${r}${!cut && i === rows.length - 1 ? "\u201d" : ""}`);
  const styled = out.map(style);
  if (thought && width(out[0]) + width(thought) <= w) styled[0] += theme.fg("muted", thought);
  if (cut) styled.push(style("   \u2026"));
  if (step.truncatedChars) styled.push(theme.fg("muted", `   \u2026 ${step.truncatedChars} chars not retained`));
  return styled;
}

/** Done-expanded brief row: `  brief: <first line> (N lines)`, muted. */
export function briefRow(text: string, w: number, theme: ThemeLike): string {
  const lines = text.trim().split("\n");
  const suffix = ` (${lines.length} ${lines.length === 1 ? "line" : "lines"})`;
  const head = "  brief: ";
  const first = lines[0].trim();
  const room = Math.max(1, w - width(head) - width(suffix));
  return theme.fg("muted", head + (width(first) <= room ? first : truncatePlain(first, room)) + suffix);
}

/** Rows of one step in the live tail / compact views (single-row labels); `user` steps have none. */
export function stepRowsTail(step: Step, w: number, theme: ThemeLike, opts: { nowMs?: number } = {}): string[] {
  if (step.kind === "call") return callRows(step, w, theme, { live: true, wrap: false, nowMs: opts.nowMs });
  if (step.kind === "narration") return narrationRows(step, w, theme, { wrap: false });
  return [];
}

/**
 * Rows of one step in an expanded view: wrapped labels and narration (`narrationMaxRows` overrides the narration row
 * cap); the brief only in the done view.
 */
export function stepRowsExpanded(step: Step, w: number, theme: ThemeLike, opts: StepRowOptions & { narrationMaxRows?: number }): string[] {
  if (step.kind === "call") return callRows(step, w, theme, { ...opts, wrap: true });
  if (step.kind === "narration") return narrationRows(step, w, theme, { wrap: true, maxRows: opts.narrationMaxRows });
  return opts.live || !step.text.trim() ? [] : [briefRow(step.text, w, theme)];
}

/**
 * Newest step rows fitting `budget` rows (newest at the bottom), whole steps only except when the newest step alone
 * is taller than the budget. `hidden` counts the shown-eligible steps left out.
 */
export function tailWindow(steps: readonly Step[], budget: number, w: number, theme: ThemeLike, opts: { nowMs?: number } = {}): { rows: string[]; hidden: number } {
  const blocks = steps.map((s) => stepRowsTail(s, w, theme, opts)).filter((b) => b.length > 0);
  const shown: string[][] = [];
  let used = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i];
    if (used + block.length <= budget) {
      shown.unshift(block);
      used += block.length;
      continue;
    }
    if (shown.length === 0 && budget > 0) shown.unshift(block.slice(0, budget));
    break;
  }
  return { rows: shown.flat(), hidden: blocks.length - shown.length };
}
