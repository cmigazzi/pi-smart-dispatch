/**
 * Overlay component that browses dispatches: a list view and a scrollable detail view of one dispatch's
 * full log. Meant for `ctx.ui.custom(factory, { overlay: true })`; overlays get no height and cannot use
 * ScrollView, so scrolling is manual and the visible height is derived from `tui.terminal.rows`.
 */
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Component, KeyId } from "@earendil-works/pi-tui";
import type { UsageTotals } from "./dispatch.ts";
import type { LogEntry } from "./joblog.ts";
import type { DispatchJob, JobRegistry, JobState } from "./jobs.ts";

export interface BrowserTheme {
  fg(style: string, text: string): string;
  bold(text: string): string;
  italic?(text: string): string;
}

export interface BrowserTui {
  terminal: { rows: number; columns?: number };
  requestRender(): void;
}

export interface DispatchBrowserOptions {
  tui: BrowserTui;
  theme: BrowserTheme;
  registry: JobRegistry;
  /** Closes the overlay. */
  done: () => void;
  /** Opens this job's detail view directly (esc then goes back to the list). */
  initialJobId?: string;
  onCancel?: (jobId: string) => void;
  now?: () => number;
  /** Minimum gap between `tui.requestRender()` calls triggered by registry/log changes. Default 100. */
  renderThrottleMs?: number;
}

type View = "list" | "detail";
type Timer = ReturnType<typeof setTimeout>;
type Style = (text: string) => string;

interface Screen {
  title: string;
  body: string[];
  footer: string;
}

interface EntryMemo {
  width: number;
  settled: boolean;
  sig: readonly unknown[];
  lines: readonly string[];
}

interface LogCache {
  jobId: string;
  log: DispatchJob["log"];
  width: number;
  version: number;
  settled: boolean;
  lines: readonly string[];
}

interface DetailLayout {
  header: string[];
  lines: readonly string[];
  viewport: number;
  maxOffset: number;
}

const HEIGHT_RATIO = 0.88;
const MIN_TOTAL_HEIGHT = 8;
/** Top border, footer, bottom border. */
const FRAME_CHROME = 3;
/** Border + space on each side. */
const FRAME_SIDES = 4;
const MIN_WIDTH = 8;
const MIN_VIEWPORT = 3;
const MAX_TASK_LINES = 3;
const MIN_TASK_WIDTH = 20;
const MIN_MODEL_WIDTH = 8;
const TASK_PREVIEW_CHARS = 2000;
const TICK_MS = 1000;
const DEFAULT_COLUMNS = 80;
const DEFAULT_ROWS = 24;
const INDENT = "  ";
const ELLIPSIS = "…";
const CURSOR = "▌";

const STATE_GLYPH: Record<JobState, { glyph: string; style: string }> = {
  running: { glyph: "▶", style: "warning" },
  done: { glyph: "✓", style: "success" },
  failed: { glyph: "✗", style: "error" },
  aborted: { glyph: "■", style: "muted" },
};

// Keeps SGR colour codes (wrapTextWithAnsi preserves them); every other escape sequence or control character
// in child output could move the cursor or corrupt the host screen.
// eslint-disable-next-line no-control-regex
const NON_SGR_CONTROL = /(\x1b\[[0-9;]*m)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;
// eslint-disable-next-line no-control-regex
const SGR = /\x1b\[[0-9;]*m/g;

const sanitize = (text: string): string =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    .replace(NON_SGR_CONTROL, (_m, sgr: string | undefined) => sgr ?? "");

const uncolored = (text: string): string => sanitize(text).replace(SGR, "");

/** Single-line plain text (no colours, no newlines) for labels. */
const plain = (text: string): string => uncolored(text).replace(/\n/g, " ");

/** First non-blank line, without scanning a potentially huge task. */
const firstLine = (text: string): string =>
  uncolored(text.slice(0, 600))
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean) ?? "";

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const fit = (text: string, width: number): string => truncateToWidth(text, width, ELLIPSIS, true);
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function formatTokens(n: number): string {
  const v = Math.max(0, Math.floor(n));
  if (v < 1000) return String(v);
  const trim = (s: string) => (s.endsWith(".0") ? s.slice(0, -2) : s);
  if (v < 999_950) return `${trim((v / 1000).toFixed(1))}k`;
  return `${trim((v / 1_000_000).toFixed(1))}M`;
}

function formatElapsedMs(ms: number): string {
  const totalSeconds = Math.floor(Math.max(0, Number.isFinite(ms) ? ms : 0) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) return `${Math.floor(totalSeconds / 60)}m${String(totalSeconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(totalSeconds / 3600)}h${String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, "0")}m`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return ms < 10_000 ? `${(ms / 1000).toFixed(1)}s` : formatElapsedMs(ms);
}

function usageOf(job: DispatchJob): Partial<UsageTotals> | undefined {
  for (const u of [job.details?.usage, job.activity?.usage, job.details?.activity?.usage]) {
    if (u && typeof u === "object") return u;
  }
  return undefined;
}

const num = (v: unknown): number | undefined => (finite(v) ? v : undefined);

function costText(u: Partial<UsageTotals> | undefined): string | undefined {
  const cost = num(u?.cost);
  return cost === undefined ? undefined : `$${cost.toFixed(4)}`;
}

/** Fields that determine an entry's rendering; compared with `===` so in-place mutation is detected. */
function signature(e: LogEntry): readonly unknown[] {
  switch (e.kind) {
    case "tool-call":
      return [e.kind, e.toolName, e.args, e.output, e.done, e.isError, e.durationMs, e.truncated];
    case "tool-result":
      return [e.kind, e.toolName, e.text, e.isError, e.truncated];
    case "assistant":
    case "thinking":
      return [e.kind, e.text, e.live, e.truncated];
    default:
      return [e.kind, e.text, e.truncated];
  }
}

const sameSignature = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

export class DispatchBrowser implements Component {
  private readonly tui: BrowserTui;
  private readonly theme: BrowserTheme;
  private readonly registry: JobRegistry;
  private readonly done: () => void;
  private readonly onCancel?: (jobId: string) => void;
  private readonly now: () => number;
  private readonly throttleMs: number;
  private readonly unsubscribe: () => void;

  private view: View = "list";
  private selectedId?: string;
  private selectedHint = 0;
  private listTop = 0;
  private detailId?: string;
  private scroll = 0;
  private follow = false;
  private width: number;

  private disposed = false;
  private renderTimer?: Timer;
  private tickTimer?: Timer;

  private logCache?: LogCache;
  private memo = new WeakMap<object, EntryMemo>();
  private layoutCount = 0;
  private entryWrapCount = 0;

  constructor(opts: DispatchBrowserOptions) {
    this.tui = opts.tui;
    this.theme = opts.theme;
    this.registry = opts.registry;
    this.done = opts.done;
    this.onCancel = opts.onCancel;
    this.now = opts.now ?? Date.now;
    this.throttleMs = Math.max(0, opts.renderThrottleMs ?? 100);
    this.width = opts.tui.terminal.columns ?? DEFAULT_COLUMNS;
    this.unsubscribe = opts.registry.subscribe(() => this.onRegistryChange());
    const initial = opts.initialJobId ? this.findJob(opts.initialJobId) : undefined;
    if (initial) this.openDetail(initial);
    this.ensureTick();
  }

  /** Work counters (diagnostics/tests): full log layouts, and entries (re)wrapped. */
  get stats(): Readonly<{ layouts: number; entryWraps: number }> {
    return { layouts: this.layoutCount, entryWraps: this.entryWrapCount };
  }

  render(width: number): string[] {
    try {
      return this.renderFrame(Math.floor(width));
    } catch {
      return width >= 1 ? [truncateToWidth("Dispatch viewer unavailable (esc to close)", Math.floor(width), ELLIPSIS)] : [];
    }
  }

  handleInput(data: string): void {
    if (this.disposed) return;
    try {
      if (matchesKey(data, Key.ctrl("c"))) this.done();
      else if (this.view === "detail") this.detailInput(data);
      else this.listInput(data);
    } catch {
      // input must never throw into the TUI loop
    }
  }

  invalidate(): void {
    this.logCache = undefined;
    this.memo = new WeakMap();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.tickTimer) clearTimeout(this.tickTimer);
    this.renderTimer = undefined;
    this.tickTimer = undefined;
  }

  // ---- scheduling -------------------------------------------------------------------------------------------

  private onRegistryChange(): void {
    this.scheduleRender();
    this.ensureTick();
  }

  private scheduleRender(): void {
    if (this.disposed || this.renderTimer) return;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (this.disposed) return;
      try {
        this.tui.requestRender();
      } catch {
        // a failing host render must not crash the timer callback
      }
    }, this.throttleMs);
    this.renderTimer.unref?.();
  }

  /** Live elapsed times only change with the clock, so tick while any dispatch is running. */
  private ensureTick(): void {
    if (this.disposed || this.tickTimer || !this.jobs().some((j) => j.state === "running")) return;
    this.tickTimer = setTimeout(() => {
      this.tickTimer = undefined;
      if (this.disposed) return;
      this.scheduleRender();
      this.ensureTick();
    }, TICK_MS);
    this.tickTimer.unref?.();
  }

  // ---- registry access --------------------------------------------------------------------------------------

  private jobs(): DispatchJob[] {
    try {
      return this.registry.list();
    } catch {
      return [];
    }
  }

  private findJob(id: string): DispatchJob | undefined {
    try {
      return this.registry.get(id);
    } catch {
      return undefined;
    }
  }

  private elapsedMs(job: DispatchJob): number {
    return (job.state === "running" ? this.now() : (job.endedAt ?? this.now())) - job.startedAt;
  }

  // ---- input ------------------------------------------------------------------------------------------------

  private is(data: string, ...keys: KeyId[]): boolean {
    return keys.some((k) => matchesKey(data, k));
  }

  private cancel(job: DispatchJob | undefined): void {
    if (!job || job.state !== "running" || !this.onCancel) return;
    try {
      this.onCancel(job.id);
    } catch {
      // cancel is best effort
    }
  }

  private listInput(data: string): void {
    if (this.is(data, Key.escape, "q")) {
      this.done();
      return;
    }
    const jobs = this.jobs();
    if (jobs.length === 0) return;
    const idx = this.selectionIndex(jobs);
    const page = Math.max(1, this.heights().body - 1);
    let next = idx;
    if (this.is(data, Key.up, "k")) next = idx - 1;
    else if (this.is(data, Key.down, "j")) next = idx + 1;
    else if (this.is(data, Key.pageUp)) next = idx - page;
    else if (this.is(data, Key.pageDown)) next = idx + page;
    else if (this.is(data, Key.home, "g")) next = 0;
    else if (this.is(data, Key.end, "shift+g")) next = jobs.length - 1;
    else if (this.is(data, Key.enter)) this.openDetail(jobs[idx]);
    else if (this.is(data, "x")) this.cancel(jobs[idx]);
    if (next !== idx) {
      const job = jobs[clamp(next, 0, jobs.length - 1)];
      this.selectedId = job.id;
      this.selectedHint = jobs.indexOf(job);
    }
  }

  private detailInput(data: string): void {
    if (this.is(data, Key.escape, "q")) {
      this.backToList();
      return;
    }
    const job = this.detailId ? this.findJob(this.detailId) : undefined;
    if (!job) return;
    if (this.is(data, "x")) {
      this.cancel(job);
      return;
    }
    const layout = this.detailLayout(job);
    const current = this.follow ? layout.maxOffset : clamp(this.scroll, 0, layout.maxOffset);
    const page = Math.max(1, layout.viewport - 1);
    let next = current;
    if (this.is(data, Key.up, "k")) next = current - 1;
    else if (this.is(data, Key.down, "j")) next = current + 1;
    else if (this.is(data, Key.pageUp)) next = current - page;
    else if (this.is(data, Key.pageDown)) next = current + page;
    else if (this.is(data, Key.home, "g")) next = 0;
    else if (this.is(data, Key.end, "shift+g")) {
      this.scroll = layout.maxOffset;
      this.follow = job.state === "running";
      return;
    } else if (this.is(data, "f")) {
      this.follow = !this.follow;
      this.scroll = this.follow ? layout.maxOffset : current;
      return;
    } else return;
    next = clamp(next, 0, layout.maxOffset);
    if (next < current) this.follow = false;
    this.scroll = next;
  }

  private openDetail(job: DispatchJob): void {
    this.view = "detail";
    this.detailId = job.id;
    this.selectedId = job.id;
    this.scroll = 0;
    this.follow = job.state === "running";
  }

  private backToList(): void {
    this.view = "list";
    if (this.detailId && this.findJob(this.detailId)) this.selectedId = this.detailId;
  }

  /** Resolves the selected job by id; if it vanished, keeps the same row position. */
  private selectionIndex(jobs: readonly DispatchJob[]): number {
    if (jobs.length === 0) return -1;
    let idx = this.selectedId ? jobs.findIndex((j) => j.id === this.selectedId) : -1;
    if (idx < 0) idx = clamp(this.selectedHint, 0, jobs.length - 1);
    this.selectedId = jobs[idx].id;
    this.selectedHint = idx;
    return idx;
  }

  // ---- layout -----------------------------------------------------------------------------------------------

  private heights(): { total: number; body: number } {
    const rows = this.tui.terminal.rows;
    const total = Math.max(MIN_TOTAL_HEIGHT, Math.floor((finite(rows) ? rows : DEFAULT_ROWS) * HEIGHT_RATIO));
    return { total, body: total - FRAME_CHROME };
  }

  private renderFrame(width: number): string[] {
    if (!(width >= MIN_WIDTH)) return [];
    this.width = width;
    const { body } = this.heights();
    const contentW = width - FRAME_SIDES;
    const screen = this.view === "detail" ? this.detailScreen(contentW, body) : this.listScreen(contentW, body);
    return this.frame(screen, width, body);
  }

  private frame(screen: Screen, width: number, bodyH: number): string[] {
    const t = this.theme;
    const border = (s: string) => t.fg("border", s);
    const contentW = width - FRAME_SIDES;
    const row = (line: string) => `${border("│")} ${fit(line, contentW)} ${border("│")}`;
    const title = truncateToWidth(screen.title, width - 5, ELLIPSIS);
    const top = `${border("╭─ ")}${t.fg("accent", t.bold(title))}${border(` ${"─".repeat(Math.max(0, width - visibleWidth(title) - 5))}╮`)}`;
    const body = screen.body.slice(0, bodyH);
    while (body.length < bodyH) body.push("");
    return [top, ...body.map(row), row(screen.footer), border(`╰${"─".repeat(width - 2)}╯`)];
  }

  private hints(...parts: string[]): string {
    return this.theme.fg("dim", parts.join(" · "));
  }

  // ---- list view --------------------------------------------------------------------------------------------

  private listScreen(contentW: number, bodyH: number): Screen {
    const t = this.theme;
    const jobs = this.jobs();
    if (jobs.length === 0) {
      return { title: "Dispatches", body: ["", t.fg("muted", "No dispatches yet.")], footer: this.hints("esc close") };
    }
    const idx = this.selectionIndex(jobs);
    const running = jobs.filter((j) => j.state === "running").length;
    const title = `Dispatches (${jobs.length}${running > 0 ? `, ${running} running` : ""})`;
    const top = clamp(this.listTop, Math.max(0, idx - bodyH + 1), Math.min(idx, Math.max(0, jobs.length - bodyH)));
    this.listTop = top;
    const body = this.listRows(jobs, contentW).slice(top, top + bodyH);
    const cancellable = this.onCancel && jobs[idx].state === "running";
    const footer = `${t.fg("muted", `${idx + 1}/${jobs.length}`)}  ${this.hints("↑↓ select", "enter open", "esc close", ...(cancellable ? ["x cancel"] : []))}`;
    return { title, body, footer };
  }

  /** One column-aligned row per job; the model column shrinks so the task keeps some room. */
  private listRows(jobs: readonly DispatchJob[], contentW: number): string[] {
    const t = this.theme;
    const cols = jobs.map((j) => {
      const u = usageOf(j);
      const turns = num(u?.turns);
      return {
        id: plain(j.id),
        ad: `${plain(j.action)}/${plain(j.difficulty)}`,
        model: j.model ? plain(j.model) : "default",
        time: formatElapsedMs(this.elapsedMs(j)),
        usage: [costText(u), turns === undefined ? undefined : `${turns}t`].filter(Boolean).join(" "),
      };
    });
    const widest = (pick: (c: (typeof cols)[number]) => string, cap: number) => Math.min(cap, Math.max(0, ...cols.map((c) => visibleWidth(pick(c)))));
    const w = { id: widest((c) => c.id, 12), ad: widest((c) => c.ad, 18), model: widest((c) => c.model, 28), time: widest((c) => c.time, 8), usage: widest((c) => c.usage, 16) };
    const columns = w.usage > 0 ? 8 : 7;
    const others = 2 + w.id + w.ad + w.time + w.usage + (columns - 1);
    w.model = clamp(contentW - others - MIN_TASK_WIDTH, Math.min(w.model, MIN_MODEL_WIDTH), w.model);
    return jobs.map((job, i) => {
      const c = cols[i];
      const g = STATE_GLYPH[job.state];
      const selected = job.id === this.selectedId;
      return [
        selected ? t.fg("accent", "›") : " ",
        t.fg(g.style, g.glyph),
        selected ? t.bold(fit(c.id, w.id)) : fit(c.id, w.id),
        fit(c.ad, w.ad),
        t.fg("muted", fit(c.model, w.model)),
        t.fg("muted", fit(c.time, w.time)),
        ...(w.usage > 0 ? [t.fg("muted", fit(c.usage, w.usage))] : []),
        firstLine(job.task),
      ].join(" ");
    });
  }

  // ---- detail view ------------------------------------------------------------------------------------------

  private detailScreen(contentW: number, bodyH: number): Screen {
    const t = this.theme;
    const id = this.detailId ?? "";
    const job = id ? this.findJob(id) : undefined;
    if (!job) {
      return { title: `Dispatch ${plain(id)}`, body: ["", t.fg("muted", "Dispatch no longer available")], footer: this.hints("esc back") };
    }
    const layout = this.detailLayout(job, contentW, bodyH);
    this.scroll = this.follow ? layout.maxOffset : clamp(this.scroll, 0, layout.maxOffset);
    const total = layout.lines.length;
    const last = Math.min(total, this.scroll + layout.viewport);
    const position = total === 0 ? "0 / 0" : `${this.scroll + 1}-${last} / ${total}`;
    const badge = this.follow ? ` ${t.fg("accent", t.bold("follow"))}` : "";
    return {
      title: `Dispatch ${plain(job.id)}`,
      body: [...layout.header, t.fg("border", "─".repeat(contentW)), ...layout.lines.slice(this.scroll, last)],
      footer: `${t.fg("muted", position)}${badge}  ${this.hints("↑↓ scroll", "esc back", "PgUp/PgDn page", "g/G top/end", "f tail", ...(this.onCancel && job.state === "running" ? ["x cancel"] : []))}`,
    };
  }

  private detailLayout(job: DispatchJob, contentW = Math.max(1, this.width - FRAME_SIDES), bodyH = this.heights().body): DetailLayout {
    const header = this.detailHeader(job, contentW, bodyH);
    const viewport = Math.max(1, bodyH - header.length - 1);
    const lines = this.logLines(job, contentW);
    return { header, lines, viewport, maxOffset: Math.max(0, lines.length - viewport) };
  }

  private detailHeader(job: DispatchJob, contentW: number, bodyH: number): string[] {
    const t = this.theme;
    const g = STATE_GLYPH[job.state];
    const thinking = job.thinking ? ` · thinking ${plain(job.thinking)}` : "";
    const u = usageOf(job);
    const [input, output, turns] = [num(u?.input), num(u?.output), num(u?.turns)];
    const [cacheRead, cacheWrite] = [num(u?.cacheRead), num(u?.cacheWrite)];
    const tokens =
      input !== undefined && output !== undefined
        ? [
            `in ${formatTokens(input)}`,
            cacheRead === undefined ? undefined : `cr ${formatTokens(cacheRead)}`,
            cacheWrite === undefined ? undefined : `cw ${formatTokens(cacheWrite)}`,
            `out ${formatTokens(output)}`,
          ]
            .filter(Boolean)
            .join(" ")
        : undefined;
    const usage = [
      tokens,
      turns === undefined ? undefined : `${turns} turn${turns === 1 ? "" : "s"}`,
      costText(u),
    ].filter((part): part is string => part !== undefined);
    const identity = `${t.fg(g.style, g.glyph)} ${t.bold(plain(job.id))}  ${plain(job.action)}/${plain(job.difficulty)}  ${t.fg("muted", (job.model ? plain(job.model) : "default model") + thinking)}`;
    const stats = [t.fg(g.style, job.state), formatElapsedMs(this.elapsedMs(job)), ...usage].join(t.fg("muted", " · "));

    const label = "task ";
    const preview = uncolored(job.task.slice(0, TASK_PREVIEW_CHARS)).trim();
    const wrapped = preview === "" ? [] : wrapTextWithAnsi(preview, Math.max(1, contentW - label.length));
    const task = wrapped.slice(0, MAX_TASK_LINES);
    if (wrapped.length > MAX_TASK_LINES || job.task.length > TASK_PREVIEW_CHARS) task[task.length - 1] = truncateToWidth(`${task[task.length - 1]}${ELLIPSIS}`, contentW - label.length, ELLIPSIS);
    const taskLines = task.map((l, i) => (i === 0 ? t.fg("muted", label) : " ".repeat(label.length)) + l);

    return [identity, stats, ...taskLines].slice(0, Math.max(1, bodyH - 1 - MIN_VIEWPORT));
  }

  // ---- log rendering ----------------------------------------------------------------------------------------

  /** Wrapped log lines, cached by (job, width, log version); unchanged entries are reused across versions. */
  private logLines(job: DispatchJob, width: number): readonly string[] {
    const log = job.log;
    const version = log.version;
    const settled = job.state !== "running";
    const c = this.logCache;
    if (c && c.jobId === job.id && c.log === log && c.width === width && c.version === version && c.settled === settled) return c.lines;

    this.layoutCount++;
    const lines: string[] = [];
    const dropped = log.droppedEntries;
    if (dropped > 0) lines.push(this.theme.fg("muted", `${dropped} earlier ${dropped === 1 ? "entry" : "entries"} dropped`));
    for (const entry of log.entries()) {
      if (lines.length > 0) lines.push("");
      for (const line of this.entryLines(entry, width, settled)) lines.push(line);
    }
    if (lines.length === 0) lines.push(this.theme.fg("muted", settled ? "No log recorded." : "No output yet."));
    this.logCache = { jobId: job.id, log, width, version, settled, lines };
    return lines;
  }

  private entryLines(entry: LogEntry, width: number, settled: boolean): readonly string[] {
    const sig = signature(entry);
    const memo = this.memo.get(entry);
    if (memo && memo.width === width && memo.settled === settled && sameSignature(memo.sig, sig)) return memo.lines;
    this.entryWrapCount++;
    const lines = this.formatEntry(entry, width, settled);
    this.memo.set(entry, { width, settled, sig, lines });
    return lines;
  }

  private italic: Style = (s) => this.theme.italic?.(s) ?? s;

  /** Indented, wrapped body; wrapping happens before styling so a style never spans a line break. */
  private body(text: string, width: number, style: Style, cursor = false): string[] {
    const clean = sanitize(text).replace(/\n+$/, "");
    const wrapped = clean === "" ? [] : wrapTextWithAnsi(clean, Math.max(1, width - INDENT.length));
    const out = wrapped.map((l) => (l === "" ? "" : INDENT + style(l)));
    if (cursor) {
      const mark = this.theme.fg("accent", CURSOR);
      const last = wrapped.at(-1);
      if (last && INDENT.length + visibleWidth(last) < width) out[out.length - 1] += mark;
      else out.push(INDENT + mark);
    }
    return out;
  }

  private formatEntry(e: LogEntry, width: number, settled: boolean): string[] {
    const t = this.theme;
    const same: Style = (s) => s;
    const lines: string[] = [];
    switch (e.kind) {
      case "user":
        lines.push(t.fg("accent", t.bold("USER")), ...this.body(e.text, width, same));
        break;
      case "assistant":
        lines.push(t.fg("toolTitle", t.bold("ASSISTANT")), ...this.body(e.text, width, same, e.live === true && !settled));
        break;
      case "thinking":
        lines.push(t.fg("thinkingText", this.italic("THINKING")), ...this.body(e.text, width, (s) => t.fg("thinkingText", this.italic(s)), e.live === true && !settled));
        break;
      case "tool-call": {
        const glyph = e.done ? (e.isError ? t.fg("error", "✗") : t.fg("success", "✓")) : settled ? t.fg("muted", "■") : t.fg("warning", "▶");
        const duration = e.done && e.durationMs !== undefined ? t.fg("muted", ` ${formatDuration(e.durationMs)}`) : "";
        lines.push(`${glyph} ${t.fg("toolTitle", t.bold("TOOL"))} ${t.fg("accent", plain(e.toolName))}${duration}`);
        const hasArgs = e.args.trim() !== "";
        if (hasArgs) lines.push(...this.body(e.args, width, (s) => t.fg("muted", s)));
        if (e.output !== "") {
          if (hasArgs) lines.push(INDENT + t.fg("muted", "↳ output"));
          lines.push(...this.body(e.output, width, (s) => t.fg(e.isError ? "error" : "toolOutput", s)));
        }
        break;
      }
      case "tool-result": {
        const glyph = e.isError ? t.fg("error", "✗") : t.fg("success", "✓");
        lines.push(`${glyph} ${t.fg("toolTitle", t.bold("TOOL RESULT"))}${e.toolName ? ` ${t.fg("accent", plain(e.toolName))}` : ""}`, ...this.body(e.text, width, (s) => t.fg(e.isError ? "error" : "toolOutput", s)));
        break;
      }
      case "error":
        lines.push(t.fg("error", t.bold("ERROR")), ...this.body(e.text, width, (s) => t.fg("error", s)));
        break;
      case "stderr":
        lines.push(t.fg("warning", t.bold("STDERR")), ...this.body(e.text, width, (s) => t.fg("muted", s)));
        break;
    }
    if (e.truncated) lines.push(INDENT + t.fg("muted", "[truncated] entry exceeded the log size limit"));
    return lines;
  }
}
