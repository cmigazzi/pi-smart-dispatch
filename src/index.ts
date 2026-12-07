import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DEFAULT_PROGRESS_LINES, DEFAULT_PROGRESS_MODE, loadConfig, resolveProgress, type ProgressMode, type ResolvedProgress, type SmartDispatchConfig } from "./config.ts";
import { type ActivitySnapshot, type DispatchResult, runDispatch, truncateOutput, type SpawnImpl, type Transcript, type TranscriptEvent } from "./dispatch.ts";
import { routeTask, type ModelRegistryLike } from "./router.ts";

export interface SmartDispatchDeps {
  spawnImpl?: SpawnImpl;
  invocation?: (args: string[]) => { command: string; args: string[] };
  agentDir?: string;
  configDirName?: string;
}

const TOOL_NAME = "smart_dispatch";

export interface SmartDispatchDetails {
  model?: string;
  thinkingLevel?: string;
  classifierChoice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  classifierUsage?: unknown;
  usage?: DispatchResult["usage"];
  exitCode?: number | null;
  stderr?: string;
  truncatedBytes?: number;
  stopReason?: string;
  errorMessage?: string;
  transcript?: Transcript;
  toolCallCount?: number;
  activity?: ActivitySnapshot;
  progress?: ResolvedProgress;
  workerPromptSource?: string;
  isError: boolean;
  source?: string;
  notes?: string[];
  configError?: string;
}

const SmartDispatchParams = Type.Object({
  task: Type.String({ description: "Self-contained task for the child agent (it receives only this string, in a fresh context)" }),
  cwd: Type.Optional(Type.String({ description: "Working directory for the child (resolved against the parent cwd)" })),
  tools: Type.Optional(Type.Array(Type.String(), { description: "Optional per-call tool allowlist" })),
  timeoutMs: Type.Optional(Type.Number({ description: "Optional per-call timeout in ms" })),
});

let lastDetails: SmartDispatchDetails | undefined;
let lastRouting: { task: string; model: string; thinking: string } | undefined;

function errResult(text: string, details: Partial<SmartDispatchDetails> = {}): { content: { type: "text"; text: string }[]; details: SmartDispatchDetails } {
  return { content: [{ type: "text", text }], details: { isError: true, ...details } };
}

const TRANSCRIPT_ROLES = ["user", "assistant", "toolResult"];

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

function sanitizeName(name: string): string {
  return name.replace(/[\u0000-\u001F\u007F]/g, " ");
}

function validEvents(events: unknown): TranscriptEvent[] | undefined {
  try {
    if (!Array.isArray(events)) return undefined;
    for (const e of events as unknown[]) {
      if (!e || typeof e !== "object" || Array.isArray(e)) return undefined;
      const ev = e as Partial<TranscriptEvent>;
      if (!TRANSCRIPT_ROLES.includes(ev.role as string)) return undefined;
      if (typeof ev.text !== "string") return undefined;
      if (!isNonNegInt(ev.truncatedChars) || !isNonNegInt(ev.thinkingChars)) return undefined;
      if (!Array.isArray(ev.toolCalls)) return undefined;
      for (const call of ev.toolCalls as unknown[]) {
        if (!call || typeof call !== "object" || typeof (call as { name?: unknown }).name !== "string") return undefined;
        if ((call as { argsPreview?: unknown }).argsPreview !== undefined && typeof (call as { argsPreview?: unknown }).argsPreview !== "string") return undefined;
      }
      if (ev.toolName !== undefined && typeof ev.toolName !== "string") return undefined;
      if (ev.isError !== undefined && typeof ev.isError !== "boolean") return undefined;
      if (ev.size !== undefined && !isNonNegInt(ev.size)) return undefined;
      if (ev.usage !== undefined && (typeof ev.usage !== "object" || ev.usage === null || Array.isArray(ev.usage))) return undefined;
    }
    return events as TranscriptEvent[];
  } catch {
    return undefined;
  }
}

function validTranscript(d: SmartDispatchDetails | undefined): Transcript | undefined {
  try {
    const t = d?.transcript as unknown;
    if (!t || typeof t !== "object" || Array.isArray(t)) return undefined;
    const transcript = t as Partial<Transcript>;
    if (transcript.v !== 1 || !Array.isArray(transcript.events)) return undefined;
    if (!isNonNegInt(transcript.droppedEvents) || !isNonNegInt(transcript.droppedBytes)) return undefined;
    if (!validEvents(transcript.events)) return undefined;
    return transcript as Transcript;
  } catch {
    return undefined;
  }
}

function validActivity(d: SmartDispatchDetails | undefined): ActivitySnapshot | undefined {
  try {
    const a = d?.activity as unknown;
    if (!a || typeof a !== "object" || Array.isArray(a)) return undefined;
    const snap = a as Partial<ActivitySnapshot>;
    if (!validEvents(snap.events)) return undefined;
    if (!isNonNegInt(snap.totalEvents)) return undefined;
    if (!isNonNegInt(snap.droppedEvents) || !isNonNegInt(snap.droppedBytes)) return undefined;
    if (!isNonNegInt(snap.elapsedMs)) return undefined;
    if (typeof snap.lastText !== "string") return undefined;
    const u = snap.usage as unknown;
    if (!u || typeof u !== "object" || Array.isArray(u)) return undefined;
    const usage = u as Record<string, unknown>;
    // lastInput is deliberately NOT required here: snapshots/details persisted
    // before it existed (or with a missing/NaN value) must still render, with
    // formatTokens turning the missing/non-finite value into "?" (ctx ?)
    // rather than invalidating the whole activity snapshot.
    for (const k of ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"]) {
      if (typeof usage[k] !== "number" || !Number.isFinite(usage[k] as number)) return undefined;
    }
    return snap as ActivitySnapshot;
  } catch {
    return undefined;
  }
}

function validProgress(d: SmartDispatchDetails | undefined): ResolvedProgress {
  try {
    const p = d?.progress as unknown;
    if (!p || typeof p !== "object" || Array.isArray(p)) return { mode: DEFAULT_PROGRESS_MODE, lines: DEFAULT_PROGRESS_LINES };
    const mode = (p as Partial<ResolvedProgress>).mode;
    const lines = (p as Partial<ResolvedProgress>).lines;
    const validMode: ProgressMode = mode === "tail" || mode === "compact" || mode === "off" ? mode : DEFAULT_PROGRESS_MODE;
    const validLines = typeof lines === "number" && Number.isInteger(lines) && lines >= 5 && lines <= 40 ? lines : DEFAULT_PROGRESS_LINES;
    return { mode: validMode, lines: validLines };
  } catch {
    return { mode: DEFAULT_PROGRESS_MODE, lines: DEFAULT_PROGRESS_LINES };
  }
}

function formatTokens(n: unknown): string {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "?";
  const v = Math.floor(n);
  if (v < 1000) return String(v);
  const trim = (s: string) => (s.endsWith(".0") ? s.slice(0, -2) : s);
  if (v < 1_000_000) {
    const k = (v / 1000).toFixed(1);
    return k === "1000.0" ? "1M" : `${trim(k)}k`; // 999950+ rounds up to 1000k; promote to M
  }
  return `${trim((v / 1_000_000).toFixed(1))}M`;
}

function formatElapsedMs(ms: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(ms) ? ms : 0));
  const totalSeconds = Math.floor(safe / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  if (totalSeconds < 3600) {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}m${String(s).padStart(2, "0")}s`;
  }
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  return `${h}h${String(m).padStart(2, "0")}m`;
}

const RENDER_WIDTH = 160;

// truncateToWidth emits \x1b[0m (full SGR reset) around the ellipsis, which kills the host Box background mid-line (from "…" onward renders on the terminal default bg). Inputs here are plain text, so no intentional resets are lost by stripping them.
const truncatePlain = (text: string, width: number) => truncateToWidth(text, width, "…").replaceAll("\x1b[0m", "");

type ThemeLike = { fg: (style: string, text: string) => string; bold: (text: string) => string; italic: (text: string) => string };

interface PendingToolCall {
  eventIndex: number;
  callIndex: number;
  call: TranscriptEvent["toolCalls"][number];
}

export function pendingToolCalls(events: readonly TranscriptEvent[]): PendingToolCall[] {
  try {
    const queue: PendingToolCall[] = [];
    events.forEach((event, eventIndex) => {
      if (event.role === "toolResult") {
        if (queue.length > 0) queue.shift();
        return;
      }
      if (event.role === "assistant" && Array.isArray(event.toolCalls)) {
        event.toolCalls.forEach((call, callIndex) => queue.push({ eventIndex, callIndex, call }));
      }
    });
    return queue;
  } catch {
    return [];
  }
}

interface EventRow {
  line: string;
  eventIndex: number;
}

function eventRows(events: readonly TranscriptEvent[], theme: ThemeLike, opts: { markCurrent?: boolean } = {}): EventRow[] {
  const rows: EventRow[] = [];
  const pending = opts.markCurrent ? new Set(pendingToolCalls(events).map((p) => `${p.eventIndex}:${p.callIndex}`)) : new Set<string>();
  events.forEach((event, eventIndex) => {
    const marker = event.truncatedChars > 0 ? ` \u2026 [truncated ${event.truncatedChars} chars]` : "";
    const styledMarker = marker ? theme.fg("muted", marker) : "";
    const add = (raw: string, styledTag: string, bodyStyle = "text") => {
      const truncated = truncatePlain(raw, RENDER_WIDTH);
      rows.push({ line: styledTag + theme.fg(bodyStyle, truncated) + styledMarker, eventIndex });
    };
    if (event.role === "toolResult") {
      const firstLine = (event.text.split("\n")[0] ?? "").trim();
      const size = typeof event.size === "number" ? ` (${event.size} bytes)` : "";
      const body = firstLine ? `${firstLine}${size}` : `${event.size ?? 0} bytes`;
      const glyph = opts.markCurrent ? (event.isError ? theme.fg("error", "\u2717 ") : theme.fg("success", "\u2713 ")) : "";
      const tag = glyph + theme.fg("toolTitle", theme.bold("TOOL ")) + theme.fg("accent", sanitizeName(event.toolName ?? "unknown")) + theme.fg("muted", " \u2192 ");
      rows.push({ line: tag + theme.fg("toolOutput", truncatePlain(body, RENDER_WIDTH)) + (event.isError ? theme.fg("error", " (error)") : "") + styledMarker, eventIndex });
      return;
    }
    const tag = event.role === "user" ? theme.fg("accent", theme.bold("USER ")) : theme.fg("toolTitle", theme.bold("ASSISTANT "));
    if (event.role === "assistant" && event.thinkingChars > 0) {
      rows.push({ line: theme.fg("thinkingText", theme.italic("THINKING ")) + theme.fg("muted", `(${event.thinkingChars} chars, not retained)`), eventIndex });
    }
    if (event.role === "assistant" && event.toolCalls.length > 0) {
      event.toolCalls.forEach((call, callIndex) => {
        const isPending = pending.has(`${eventIndex}:${callIndex}`);
        const glyph = opts.markCurrent ? (isPending ? theme.fg("warning", "\u25b6 ") : theme.fg("success", "\u2713 ")) : "";
        const safeName = sanitizeName(call.name);
        add(call.argsPreview ? `${safeName} ${sanitizeName(call.argsPreview)}` : safeName, glyph + theme.fg("warning", "TOOL-CALL "), "toolOutput");
      });
    }
    const textLines = event.text ? event.text.split("\n") : [""];
    textLines.forEach((textLine, i) => {
      add(textLine, i === 0 ? tag : theme.fg("text", "  "));
    });
  });
  return rows;
}

function eventLines(events: readonly TranscriptEvent[], theme: ThemeLike, opts: { markCurrent?: boolean } = {}): string[] {
  return eventRows(events, theme, opts).map((r) => r.line);
}

function transcriptLines(transcript: Transcript, theme: ThemeLike): string[] {
  return eventLines(transcript.events, theme);
}

function toModelRegistryLike(reg: unknown): ModelRegistryLike {
  const r = reg as Partial<ModelRegistryLike> | null | undefined;
  if (!r || typeof r.find !== "function") throw new Error("ctx.modelRegistry missing find()");
  return r as ModelRegistryLike;
}

export default function (pi: ExtensionAPI, deps: SmartDispatchDeps = {}) {
  const agentDir = deps.agentDir ?? getAgentDir();
  const configDirName = deps.configDirName ?? CONFIG_DIR_NAME;
  const loadOptions = (ctx: { cwd: string; isProjectTrusted(): boolean }) => ({
    flagPath: (pi.getFlag("smart-dispatch-config") as string | undefined) ?? process.env.SMART_DISPATCH_CONFIG,
    agentDir,
    cwd: ctx.cwd,
    projectTrusted: ctx.isProjectTrusted(),
    settingsValue: (pi.getSettings() as unknown as Record<string, unknown> | undefined)?.["smart-dispatch"],
    configDirName,
  });
  pi.registerFlag("smart-dispatch-config", {
    type: "string",
    description: "Path to a smart-dispatch.json config file (dev override; highest precedence)",
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== TOOL_NAME) return;
    const details = event.details as SmartDispatchDetails | undefined;
    if (details?.isError) return { isError: true };
  });

  pi.registerCommand("smart-dispatch", {
    description: "Show resolved smart-dispatch config summary and last dispatch details",
    handler: async (_args, ctx) => {
      const loaded = loadConfig(loadOptions(ctx));
      const lines: string[] = ["smart-dispatch config"];
      if (loaded.status === "error") {
        lines.push(`ERROR: ${loaded.message}`);
      } else {
        const c = loaded.config;
        lines.push(`source: ${loaded.source}`);
        lines.push(`decision: ${c.decision}`);
        lines.push(`models: ${Object.keys(c.models).map((m) => `${m} (${c.models[m].length})`).join(", ")}`);
        lines.push(`default: ${c.default ? `${c.default.model}/${c.default.reasoning}` : "(none)"}`);
        lines.push(`childSystemPrompt: ${loaded.workerPrompt.source}`);
      }
      for (const w of loaded.warnings) lines.push(`warning: ${w}`);
      if (lastDetails) {
        const displayDetails: SmartDispatchDetails = lastDetails.transcript
          ? {
              ...lastDetails,
              transcript: {
                ...lastDetails.transcript,
                events: lastDetails.transcript.events.map((e) => ({ ...e, text: [...(e.text ?? "")].slice(0, 200).join("") })),
              },
            }
          : lastDetails;
        lines.push(`last dispatch: ${JSON.stringify(displayDetails, null, 2)}`);
      } else lines.push("last dispatch: (none)");
      ctx.ui.notify(lines.join("\n"), loaded.status === "error" ? "error" : "info");
    },
  });

  if (process.env.SMART_DISPATCH_CHILD === "1") return;
  pi.registerTool({
    name: TOOL_NAME,
    label: "Smart dispatch",
    description: "Delegate a well-scoped implementation, refactoring, review, or lookup task to a cold child pi process. The classifier picks the (model, reasoning) pair from configured usage criteria and the child runs on that chosen model in a fresh context, receiving only the task string. One dispatch per call.",
    parameters: SmartDispatchParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!ctx.modelRegistry || typeof ctx.modelRegistry.find !== "function") {
        return errResult("smart_dispatch unavailable: ctx.modelRegistry missing in this Pi runtime (needs Pi >= 1.5.2). Tool disabled, session unaffected.");
      }
      const loaded = loadConfig(loadOptions(ctx));
      for (const w of loaded.warnings) ctx.ui.notify(w, "warning");
      if (loaded.status === "error") {
        const d = errResult(loaded.message, { isError: true, configError: loaded.message });
        lastDetails = d.details;
        return d;
      }
      const config: SmartDispatchConfig = loaded.config;

      if (!config.models || Object.keys(config.models).length === 0) {
        const d = errResult("Invalid smart-dispatch config: $.models must be a non-empty object", { isError: true });
        lastDetails = d.details;
        return d;
      }

      const parentModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, thinkingLevel: ctx.thinkingLevel } : undefined;
      const routed = await routeTask({
        config,
        registry: toModelRegistryLike(ctx.modelRegistry),
        task: params.task,
        parentModel,
        signal,
      });
      for (const n of routed.notes) ctx.ui.notify(`smart_dispatch: ${n}`, "warning");
      if (!routed.model) {
        const d = errResult(`No usable model: ${routed.notes.join("; ") || "all models failed to resolve in catalog"}`, { isError: true, notes: routed.notes });
        lastDetails = d.details;
        return d;
      }

      const progress = resolveProgress(config);
      const prompt = params.task;
      const model = `${routed.model.provider}/${routed.model.id}`;
      const childCwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
      lastRouting = { task: params.task, model, thinking: routed.model.thinkingLevel };

      const child = await runDispatch({
        model,
        thinking: routed.model.thinkingLevel,
        tools: params.tools ?? config.tools,
        prompt,
        cwd: childCwd,
        timeoutMs: params.timeoutMs ?? config.timeoutMs ?? 300000,
        spawnImpl: deps.spawnImpl,
        invocation: deps.invocation,
        systemPrompt: loaded.workerPrompt.text,
        workerPromptSource: loaded.workerPrompt.source,
        signal,
        onUpdate: onUpdate && progress.mode === "off"
          ? (text) => onUpdate({ content: [{ type: "text", text }], details: { isError: false, model, thinkingLevel: routed.model?.thinkingLevel, progress } })
          : undefined,
        onActivity: onUpdate && progress.mode !== "off"
          ? (snapshot) => onUpdate({ content: [{ type: "text", text: snapshot.lastText || "(running…)" }], details: { isError: false, model, thinkingLevel: routed.model?.thinkingLevel, activity: snapshot, progress } })
          : undefined,
      });

      const failed = child.timedOut || child.aborted || child.exitCode !== 0 || child.stopReason === "error" || child.stopReason === "aborted";
      const details: SmartDispatchDetails = {
        model,
        thinkingLevel: routed.model.thinkingLevel,
        classifierChoice: routed.classifierChoice,
        probabilities: routed.probabilities,
        confidence: routed.confidence,
        classifierUsage: routed.classifierUsage,
        usage: child.usage,
        exitCode: child.exitCode,
        stderr: child.stderr.slice(-2000),
        truncatedBytes: child.truncatedBytes,
        stopReason: child.stopReason,
        errorMessage: child.errorMessage,
        transcript: child.transcript,
        toolCallCount: child.toolCallCount,
        workerPromptSource: child.workerPromptSource,
        source: routed.source,
        notes: routed.notes,
        isError: failed,
      };
      lastDetails = details;

      const displayText = truncateOutput(child.text).content;
      if (failed) {
        const evidence = [
          child.timedOut ? "timed out" : child.aborted ? "aborted" : `child ${child.stopReason ?? "failed"} (exit ${child.exitCode})`,
          child.errorMessage,
          child.stderr.slice(-2000).trim(),
          displayText,
        ]
          .filter(Boolean)
          .join("\n\n");
        return { content: [{ type: "text", text: evidence || "(no output)" }], details };
      }
      return { content: [{ type: "text", text: displayText || "(no output)" }], details };
    },

    renderCall(args, theme, _context) {
      const task = typeof args.task === "string" ? args.task : "";
      const preview = task.length > 100 ? `${task.slice(0, 100)}…` : task;
      const known = lastRouting && lastRouting.task === task ? lastRouting : undefined;
      const model = known?.model ?? "…";
      const thinking = known?.thinking ?? "…";
      return new Text(
        theme.fg("toolTitle", theme.bold(`${TOOL_NAME} `)) +
          theme.fg("accent", `${model} ${thinking}`) +
          theme.fg("muted", ` — ${preview}`),
        0,
        0,
      );
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const d = result.details as SmartDispatchDetails | undefined;
      const text = result.content[0]?.type === "text" ? result.content[0].text : "";
      if (!d) return new Text(theme.fg("toolOutput", text.split("\n")[0] ?? ""), 0, 0);
      const status = isPartial
        ? theme.fg("muted", "\u2026 running")
        : d.isError
          ? theme.fg("error", "\u2717 failed")
          : theme.fg("success", "\u2713 ok");
      const cost = typeof d.usage?.cost === "number" && Number.isFinite(d.usage.cost) ? d.usage.cost.toFixed(4) : "?";
      const u = d.usage ? `in ${formatTokens(d.usage.input)} out ${formatTokens(d.usage.output)} turns ${d.usage.turns} $${cost} ctx ${formatTokens(d.usage.lastInput)}` : "";
      const modelTag = [d.model, d.thinkingLevel].filter((s) => Boolean(s)).join(" ");
      const head =
        `${status} ${theme.fg("toolTitle", theme.bold(TOOL_NAME))}` +
        (modelTag ? ` ${theme.fg("accent", modelTag)}` : "") +
        (u ? ` ${theme.fg("muted", u)}` : "");
      const styledEvidence = (body: string) => {
        if (!d.isError) return theme.fg("text", body);
        const lines = body.split("\n");
        if (lines.length === 0) return body;
        const first = theme.fg("error", lines[0]);
        return lines.length > 1 ? `${first}\n${theme.fg("muted", lines.slice(1).join("\n"))}` : first;
      };
      const previewLine = () => {
        const first = text.split("\n").find((l) => l.trim()) ?? "";
        const preview = first.length > 100 ? `${first.slice(0, 100)}…` : first;
        return d.isError ? theme.fg("error", preview) : theme.fg("toolOutput", preview);
      };
      const expandHint = (description: string) => {
        try {
          if (context && typeof context.keyHint === "function") return context.keyHint("app.tools.expand", description) as string;
        } catch {
          return "";
        }
        return "";
      };
      const dividerLine = theme.fg("borderMuted", truncatePlain("\u2500".repeat(RENDER_WIDTH), RENDER_WIDTH));
      if (isPartial) {
        try {
          const activity = validActivity(d);
          const progressCfg = validProgress(d);
          if (activity && progressCfg.mode !== "off") {
            const rowsTagged = eventRows(activity.events, theme, { markCurrent: true });
            const displayRows = rowsTagged.length ? rowsTagged.map((r) => r.line) : [previewLine()];
            const elapsed = formatElapsedMs(activity.elapsedMs);
            const aCost = Number.isFinite(activity.usage.cost) ? activity.usage.cost.toFixed(4) : "?";
            const headActivity = `${head} ${theme.fg("muted", elapsed)}`;
            const makeFooter = (description: string) => {
              const hint = expandHint(description);
              const stats = `turn ${activity.usage.turns} \u00b7 in ${formatTokens(activity.usage.input)} out ${formatTokens(activity.usage.output)} \u00b7 $${aCost} \u00b7 ${elapsed} \u00b7 ctx ${formatTokens(activity.usage.lastInput)}`;
              const body = hint ? `${stats} \u00b7 ${hint}` : stats;
              return theme.fg("muted", truncatePlain(body, RENDER_WIDTH));
            };
            if (expanded) {
              const snapshotEarlier = Math.max(0, activity.totalEvents - activity.events.length);
              const markerLines = snapshotEarlier > 0 ? [theme.fg("muted", `\u2191 ${snapshotEarlier} earlier events`)] : [];
              return new Text([headActivity, dividerLine, ...markerLines, ...displayRows, makeFooter("to collapse")].join("\n"), 0, 0);
            }
            if (progressCfg.mode === "compact") {
              const pending = pendingToolCalls(activity.events);
              const current = pending.length ? pending[pending.length - 1] : undefined;
              let currentLine: string;
              if (current) {
                const safeName = sanitizeName(current.call.name);
                const label = current.call.argsPreview ? `${safeName} ${sanitizeName(current.call.argsPreview)}` : safeName;
                currentLine = theme.fg("warning", "\u25b6 ") + theme.fg("warning", "TOOL-CALL ") + theme.fg("toolOutput", truncatePlain(label, RENDER_WIDTH));
              } else {
                currentLine = displayRows[displayRows.length - 1] ?? previewLine();
              }
              return new Text([headActivity, dividerLine, currentLine, makeFooter("to expand")].join("\n"), 0, 0);
            }
            const total = progressCfg.lines;
            const snapshotEarlier = Math.max(0, activity.totalEvents - activity.events.length);
            const tagged: EventRow[] = rowsTagged.length ? rowsTagged : [{ line: previewLine(), eventIndex: -1 }];
            let shownTagged = tagged;
            let earlier = snapshotEarlier;
            if (snapshotEarlier === 0 && tagged.length <= Math.max(0, total - 3)) {
              earlier = 0;
            } else if (snapshotEarlier === 0) {
              const keep = Math.max(0, total - 4);
              const candidate = tagged.slice(tagged.length - keep);
              const shownIndices = new Set(candidate.map((r) => r.eventIndex));
              const allIndices = new Set(tagged.map((r) => r.eventIndex));
              let omittedEvents = 0;
              for (const idx of allIndices) if (!shownIndices.has(idx)) omittedEvents++;
              if (omittedEvents === 0) {
                const keep2 = Math.max(0, total - 3);
                shownTagged = tagged.slice(tagged.length - keep2);
                earlier = 0;
              } else {
                shownTagged = candidate;
                earlier = omittedEvents;
              }
            } else {
              const keep = Math.max(0, total - 4);
              const candidate = tagged.slice(tagged.length - keep);
              const shownIndices = new Set(candidate.map((r) => r.eventIndex));
              const allIndices = new Set(tagged.map((r) => r.eventIndex));
              let omittedEvents = 0;
              for (const idx of allIndices) if (!shownIndices.has(idx)) omittedEvents++;
              shownTagged = candidate;
              earlier = snapshotEarlier + omittedEvents;
            }
            const shown = shownTagged.map((r) => r.line);
            const tailLines: string[] = [headActivity, dividerLine];
            if (earlier > 0) tailLines.push(theme.fg("muted", `\u2191 ${earlier} earlier events`));
            tailLines.push(...shown, makeFooter("to expand"));
            return new Text(tailLines.join("\n"), 0, 0);
          }
        } catch {
          // fall through to legacy partial rendering on malformed activity
        }
        if (!expanded) return new Text(`${head}\n${previewLine()}`, 0, 0);
        return new Text(`${head}\n${styledEvidence(text)}`, 0, 0);
      }
      if (!expanded) {
        const hint = expandHint("to expand");
        let headCollapsed = head;
        try {
          const tr = validTranscript(d);
          let count: number | undefined;
          if (isNonNegInt(d.toolCallCount)) count = d.toolCallCount;
          else if (tr) count = tr.events.filter((e) => e.role === "toolResult").length;
          if (count !== undefined) headCollapsed = `${head} ${theme.fg("muted", `\u00b7 ${count} tool calls`)}`;
        } catch {
          headCollapsed = head;
        }
        return new Text(`${headCollapsed}\n${previewLine()}${hint ? `\n${theme.fg("muted", hint)}` : ""}`, 0, 0);
      }
      try {
        const transcript = validTranscript(d);
        if (!transcript) return new Text(`${head}\n${styledEvidence(text)}\n${theme.fg("muted", "transcript unavailable (recorded before transcript retention)")}`, 0, 0);
        const exitLine = theme.fg("muted", [`exit ${d.exitCode ?? "?"}`, d.stopReason ? `stop ${d.stopReason}` : "", `events ${transcript.events.length}`].filter(Boolean).join(" "));
        const divider = theme.fg("borderMuted", truncatePlain("\u2500".repeat(RENDER_WIDTH), RENDER_WIDTH));
        const rows = transcriptLines(transcript, theme);
        const dropped = transcript.droppedEvents > 0 || transcript.droppedBytes > 0;
        const footer =
          (dropped ? theme.fg("warning", "\u26a0 ") : "") +
          theme.fg("muted", `Parent model received only the final-text prefix; this is the full retained transcript. Dropped ${transcript.droppedEvents} events, ${transcript.droppedBytes} bytes.`);
        return new Text([head, exitLine, divider, ...rows, footer].join("\n"), 0, 0);
      } catch {
        return new Text(`${head}\n${styledEvidence(text)}\n${theme.fg("muted", "transcript unavailable (recorded before transcript retention)")}`, 0, 0);
      }
    },
  });
}
