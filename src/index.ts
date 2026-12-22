import { homedir } from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DEFAULT_PROGRESS_LINES, DEFAULT_PROGRESS_MODE, loadConfig, resolveProgress, resolveToolFilter, UNCONFIGURED_WARNING, type ProgressMode, type ResolvedProgress, type SmartDispatchConfig } from "./config.ts";
import { type ActivitySnapshot, buildActivitySnapshot, type DispatchResult, runDispatch, truncateOutput, type SpawnImpl, type Transcript, type TranscriptEvent } from "./dispatch.ts";
import { ACTIONS, DIFFICULTIES, isAction, isDifficulty } from "./actions.ts";
import { resolveRoute, type ModelRegistryLike } from "./router.ts";
import { safePrompt } from "./prompt.ts";
import { JobRegistry } from "./jobs.ts";
import { cleanChildText, digest, nonEmptyLines, objectiveLine, summarizeAnswer } from "./summary.ts";
import { DispatchBrowser } from "./viewer.ts";
import { buildSteps, formatBytes, formatDuration, type LabelOptions } from "./steps.ts";
import { Rows, stepRowsExpanded, stepRowsTail, tailWindow, truncatePlain, wrapClipped, wrapPlain, type ThemeLike } from "./rows.ts";
import { createTiming, type TimingPhase } from "./timing.ts";
import { ACTION_PARAM_DESCRIPTION, DIFFICULTY_PARAM_DESCRIPTION, GUIDANCE_SECTION, GUIDANCE_SECTION_NAME, TASK_PARAM_DESCRIPTION, TOOL_DESCRIPTION } from "./guidance.ts";

export interface SmartDispatchDeps {
  spawnImpl?: SpawnImpl;
  invocation?: (args: string[]) => { command: string; args: string[] };
  agentDir?: string;
  configDirName?: string;
}

const TOOL_NAME = "smart_dispatch";

export interface SmartDispatchDetails {
  action?: string;
  difficulty?: string;
  /** Undefined when the child runs on the Pi default model. */
  model?: string;
  thinkingLevel?: string;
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
  /** "config" | "override" | "pi-default" */
  source?: string;
  notes?: string[];
  configError?: string;
  /** True when a non-error run may be missing its final answer (stopReason toolUse/length or dropped stdout lines). */
  incomplete?: boolean;
  droppedLines?: number;
}

const SmartDispatchParams = Type.Object({
  task: Type.String({ description: TASK_PARAM_DESCRIPTION }),
  action: Type.Union(
    ACTIONS.map((a) => Type.Literal(a)),
    { description: ACTION_PARAM_DESCRIPTION },
  ),
  difficulty: Type.Union(
    DIFFICULTIES.map((d) => Type.Literal(d)),
    { description: DIFFICULTY_PARAM_DESCRIPTION },
  ),
  model: Type.Optional(
    Type.String({
      description:
        "Explicit model override (full ref, bare id or last segment of a model configured in `actions`, e.g. claude-opus-5). Use ONLY when the user names a model; otherwise omit and let `action` + `difficulty` route.",
    }),
  ),
  reasoning: Type.Optional(
    Type.String({
      description: "Thinking level for the overriding `model` (off|minimal|low|medium|high|xhigh|max). Only meaningful with `model`. An invalid value is a loud error when a model is given; it is ignored (with a note) otherwise.",
    }),
  ),
  cwd: Type.Optional(Type.String({ description: "Working directory for the child (resolved against the parent cwd)" })),
  tools: Type.Optional(Type.Array(Type.String(), { description: "Optional per-call tool allowlist" })),
});

const jobRegistry = new JobRegistry();
/** Registry of dispatches run by `smart_dispatch` in this process (for the viewer and tests). */
export function getJobRegistry(): JobRegistry {
  return jobRegistry;
}

function summarizeJobs(registry: JobRegistry): string {
  const jobs = registry.list();
  if (jobs.length === 0) return "No smart_dispatch runs in this session.";
  return jobs
    .map((j) => `${j.id} [${j.state}] ${j.action}/${j.difficulty} ${j.model ?? "pi default"} — ${j.task.split("\n")[0]}`)
    .join("\n");
}

let lastDetails: SmartDispatchDetails | undefined;
let lastRouting: { task: string; action: string; difficulty: string; model?: string; thinking?: string } | undefined;

/** Phases of the opt-in `SMART_DISPATCH_TIMING=1` launch summary; phases with a missing mark are skipped. */
function launchPhases(): TimingPhase[] {
  return [
    { label: "prep", from: "dispatch-start", to: "spawn" },
    { label: "boot(spawn→first stdout)", from: "spawn", to: "first-stdout" },
    { label: "boot(spawn→user msg)", from: "spawn", to: "user-msg" },
    { label: "first-update", from: "user-msg", to: "first-update" },
    { label: "first-assistant", from: "user-msg", to: "assistant-end" },
    { label: "child(spawn→close)", from: "spawn", to: "close" },
    { label: "total", from: "start", to: "end" },
  ];
}

function errResult(text: string, details: Partial<SmartDispatchDetails> = {}): { content: { type: "text"; text: string }[]; details: SmartDispatchDetails } {
  return { content: [{ type: "text", text }], details: { isError: true, ...details } };
}

const TRANSCRIPT_ROLES = ["user", "assistant", "toolResult"];

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}

/**
 * Transcript events with the required shape. The optional timing/pairing fields (`at`, `toolCalls[].id`,
 * `toolCallId`, `durationMs`) are deliberately not checked: absent in older sessions, and a malformed value is ignored
 * by `buildSteps` rather than rejecting the whole transcript.
 */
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
    // before it existed (or with a missing/NaN value) must still render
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

/** `in X cr Y cw Z out W`; cache parts are omitted when absent (details persisted before they were tracked). */
function formatUsageTokens(u: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown }): string {
  const present = (v: unknown) => typeof v === "number" && Number.isFinite(v);
  return [
    `in ${formatTokens(u.input)}`,
    present(u.cacheRead) ? `cr ${formatTokens(u.cacheRead)}` : undefined,
    present(u.cacheWrite) ? `cw ${formatTokens(u.cacheWrite)}` : undefined,
    `out ${formatTokens(u.output)}`,
  ]
    .filter(Boolean)
    .join(" ");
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

/** Collapsed done view: maximum rows (header, headline, detail rows, expand hint). */
const COLLAPSED_MAX_ROWS = 8;
/** Collapsed done view: rows the headline may wrap to. */
const HEADLINE_MAX_ROWS = 3;
/** Call line: narrowest objective room kept before the objective is dropped (a shorter objective that fits is kept). */
const MIN_OBJECTIVE = 10;
/** Expanded call brief: rows shown before the `… N more lines` marker. */
const BRIEF_MAX_ROWS = 25;

/** Routing label for a call: the job started by this tool call, else the last routing with the same task; undefined when unknown. */
function routeTarget(toolCallId: string | undefined, task: string): string | undefined {
  const job = toolCallId !== undefined ? jobRegistry.getByToolCall(toolCallId) : undefined;
  const route = job ?? (lastRouting?.task === task ? lastRouting : undefined);
  if (!route) return undefined;
  return route.model ? [route.model, route.thinking].filter(Boolean).join(" ") : "pi default";
}

/** Full brief under the call line when expanded: sanitized, muted gutter, one row per line cut to `w` columns, capped at BRIEF_MAX_ROWS rows. */
function briefRows(task: string, w: number, theme: ThemeLike): string[] {
  const text = cleanChildText(task).trim();
  if (!text) return [];
  const lines = text.split("\n");
  const gutter = theme.fg("muted", "\u2502 ");
  const rows = lines.slice(0, BRIEF_MAX_ROWS).map((line) => gutter + theme.fg("text", truncatePlain(line, w - 2)));
  const rest = lines.slice(BRIEF_MAX_ROWS);
  if (rest.length > 0) {
    const size = formatBytes(Buffer.byteLength(rest.join("\n"), "utf8"));
    rows.push(theme.fg("muted", truncatePlain(`\u2502 \u2026 ${rest.length} more ${rest.length === 1 ? "line" : "lines"} (${size})`, w)));
  }
  return rows;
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

  let browserOpen = false;
  const openDispatchBrowser = (ctx: ExtensionContext, jobId?: string): void => {
    try {
      const registry = getJobRegistry();
      if (ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") {
        ctx.ui?.notify?.(summarizeJobs(registry), "info");
        return;
      }
      if (browserOpen) return;
      browserOpen = true;
      const notifyError = (err: unknown) => {
        try {
          ctx.ui.notify(`dispatch viewer failed: ${err instanceof Error ? err.message : String(err)}`, "error");
        } catch {
          // best-effort
        }
      };
      // Not awaited: done() may never fire (e.g. after a reload).
      void Promise.resolve(
        ctx.ui.custom<undefined>(
          (tui, theme, _kb, done) =>
            new DispatchBrowser({ tui, theme, registry, done: () => done(undefined), initialJobId: jobId, onCancel: (id) => registry.cancel(id) }),
          { overlay: true, overlayOptions: { anchor: "center", width: "92%", maxHeight: "90%", margin: 1 } },
        ),
      )
        .catch(notifyError)
        .finally(() => {
          browserOpen = false;
        });
    } catch {
      browserOpen = false;
    }
  };

  pi.registerCommand("dispatches", {
    description: "Browse smart_dispatch runs in a floating pane",
    getArgumentCompletions: (prefix) => {
      const items = getJobRegistry().list().filter((j) => j.id.startsWith(prefix)).map((j) => ({ value: j.id, label: j.id, description: `${j.state} ${j.action}/${j.difficulty}` }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const id = args.trim();
      openDispatchBrowser(ctx, id && getJobRegistry().get(id) ? id : undefined);
    },
  });
  if (typeof pi.registerShortcut === "function") {
    pi.registerShortcut("ctrl+alt+d", { description: "Browse smart_dispatch runs in a floating pane", handler: (ctx) => openDispatchBrowser(ctx) });
  }

  pi.registerCommand("smart-dispatch", {
    description: "Show resolved smart-dispatch config summary and last dispatch details",
    handler: async (_args, ctx) => {
      const loaded = loadConfig(loadOptions(ctx));
      const lines: string[] = ["smart-dispatch config"];
      if (loaded.status === "error") {
        lines.push(`ERROR: ${loaded.message}`);
      } else {
        const c = loaded.config;
        if (loaded.unconfigured) {
          lines.push("source: built-in (unconfigured)");
          lines.push("routing: Pi default model (no actions configured)");
        } else {
          lines.push(`source: ${loaded.source}`);
          const configured = ACTIONS.flatMap((a) => {
            const levels = DIFFICULTIES.filter((d) => c.actions?.[a]?.[d]);
            return levels.length ? [`${a}: ${levels.join(",")}`] : [];
          });
          lines.push(`actions: ${configured.length ? configured.join("; ") : "(none, children run on the Pi default model)"}`);
        }
        lines.push(`childSystemPrompt: ${loaded.workerPrompt.source}`);
        const tf = resolveToolFilter(c);
        const tfOff = Object.entries(tf.perTool).filter(([, on]) => !on).map(([tool]) => tool);
        lines.push(`toolFilter: ${tf.enabled ? "enabled" : "disabled"}${tf.enabled && tfOff.length ? ` (off for: ${tfOff.join(", ")})` : ""}`);
        lines.push(`promptGuidance: ${c.promptGuidance === false ? "off" : "on"}`);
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

  // Usage guidance goes in as a named prompt section (not a full systemPrompt
  // replacement), so it survives a custom SYSTEM.md and pi patches only this
  // section. Assigning the same static text each turn is idempotent.
  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    const active = options.selectedTools?.includes(TOOL_NAME) ?? false;
    // An invalid config keeps the guidance on: the tool itself reports the config error.
    const loaded = active ? loadConfig(loadOptions(ctx)) : undefined;
    const enabled = loaded !== undefined && (loaded.status === "error" || loaded.config.promptGuidance !== false);
    options.sections ??= {};
    if (enabled) options.sections[GUIDANCE_SECTION_NAME] = GUIDANCE_SECTION;
    else delete options.sections[GUIDANCE_SECTION_NAME];
  });

  let warnedUnconfigured = false;
  pi.registerTool({
    name: TOOL_NAME,
    label: "Smart dispatch",
    description: TOOL_DESCRIPTION,
    promptSnippet: "Delegate a self-contained task to a cold one-shot child agent, routed by the action and difficulty you pick",
    parameters: SmartDispatchParams,

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const timing = createTiming();
      timing.mark("start");
      if (!ctx.modelRegistry || typeof ctx.modelRegistry.find !== "function") {
        return errResult("smart_dispatch unavailable: ctx.modelRegistry missing in this Pi runtime (needs Pi >= 1.5.2). Tool disabled, session unaffected.");
      }
      const loaded = loadConfig(loadOptions(ctx));
      for (const w of loaded.warnings) {
        if (w === UNCONFIGURED_WARNING) {
          if (warnedUnconfigured) continue;
          warnedUnconfigured = true;
        }
        ctx.ui.notify(w, "warning");
      }
      if (loaded.status === "error") {
        const d = errResult(loaded.message, { isError: true, configError: loaded.message });
        lastDetails = d.details;
        return d;
      }
      const config: SmartDispatchConfig = loaded.config;

      const action: unknown = params.action;
      const difficulty: unknown = params.difficulty;
      if (!isAction(action)) {
        const d = errResult(`${action === undefined ? "missing action" : `unknown action ${JSON.stringify(action)}`} (valid: ${ACTIONS.join("|")})`);
        lastDetails = d.details;
        return d;
      }
      if (!isDifficulty(difficulty)) {
        const d = errResult(`${difficulty === undefined ? "missing difficulty" : `unknown difficulty ${JSON.stringify(difficulty)}`} (valid: ${DIFFICULTIES.join("|")})`, { action });
        lastDetails = d.details;
        return d;
      }

      /**
       * Override params. `model` is the channel for "the user named model X":
       * it is resolved deterministically and never falls back silently. Blank
       * `model` / `reasoning` count as absent; the router normalizes
       * `reasoning` and validates it only when an override is attempted.
       */
      const forcedModel = typeof params.model === "string" && params.model.trim() !== "" ? params.model : undefined;
      const forcedReasoning = typeof params.reasoning === "string" ? params.reasoning : undefined;

      const progress = resolveProgress(config);
      const startedAt = performance.now();
      // Status partials keep the tail-mode invariant that every partial carries `activity`.
      const status = (text: string, extra: Partial<SmartDispatchDetails> = {}, activity?: ActivitySnapshot) =>
        onUpdate?.({
          content: [{ type: "text", text }],
          details: {
            isError: false,
            ...extra,
            progress,
            ...(progress.mode !== "off"
              ? {
                  activity:
                    activity ??
                    buildActivitySnapshot({ events: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, lastInput: 0 }, elapsedMs: performance.now() - startedAt, lastText: text }),
                }
              : {}),
          },
        });
      let timingTail = "";
      const withTiming = <R extends { content: { type: "text"; text: string }[] }>(result: R): R => {
        timing.mark("end");
        const summary = timing.summary(launchPhases());
        if (!summary) return result;
        return { ...result, content: [{ ...result.content[0], text: `${result.content[0].text}\n\n${summary}${timingTail}` }, ...result.content.slice(1)] } as R;
      };
      const routed = resolveRoute(config, toModelRegistryLike(ctx.modelRegistry), { action, difficulty, model: forcedModel, reasoning: forcedReasoning });
      if (timing.enabled) {
        const routedModel = routed.model ? `${routed.model.provider}/${routed.model.id} thinking=${routed.thinking ?? "default"}` : "pi-default";
        timingTail = ` source=${routed.source} model=${routedModel}${routed.notes.length ? ` notes=${JSON.stringify(routed.notes.join("; ").slice(0, 300))}` : ""}`;
      }
      const noteLevel = routed.error ? "error" : routed.source === "config" ? "warning" : "info";
      for (const n of routed.notes) ctx.ui.notify(`smart_dispatch: ${n}`, noteLevel);
      if (routed.error) {
        const d = errResult(routed.error, { action, difficulty, notes: routed.notes, source: routed.source });
        lastDetails = d.details;
        return withTiming(d);
      }

      // The prompt never starts with `@` or `-`, which pi would read as a file/option.
      const prompt = safePrompt(params.task);
      const model = routed.model ? `${routed.model.provider}/${routed.model.id}` : undefined;
      const thinking = routed.thinking;
      const childCwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
      lastRouting = { task: params.task, action, difficulty, model, thinking };
      const routedTag = { action, difficulty, source: routed.source, model, thinkingLevel: thinking };
      status(`starting ${action}/${difficulty} on ${model ?? "pi default"}/${thinking ?? "pi default"}…`, routedTag);

      let job: ReturnType<JobRegistry["start"]> | undefined;
      try {
        job = jobRegistry.start({ toolCallId: _toolCallId, action, difficulty, model, thinking, task: params.task, cwd: childCwd });
      } catch {
        // the registry must never break the tool
      }
      const jobId = job?.id;
      const finishJob = (result: Parameters<JobRegistry["finish"]>[1]) => {
        try {
          if (jobId) jobRegistry.finish(jobId, result);
        } catch {
          // best-effort
        }
      };
      const localController = new AbortController();
      const onToolAbort = () => localController.abort();
      if (signal?.aborted) localController.abort();
      else signal?.addEventListener("abort", onToolAbort, { once: true });
      try {
        if (jobId) jobRegistry.update(jobId, { cancel: () => localController.abort() });
      } catch {
        // best-effort
      }
      let child: DispatchResult;
      try {
        child = await runDispatch({
          model,
          thinking,
          tools: params.tools ?? config.tools,
          prompt,
          cwd: childCwd,
          spawnImpl: deps.spawnImpl,
          invocation: deps.invocation,
          systemPrompt: loaded.workerPrompt.text,
          workerPromptSource: loaded.workerPrompt.source,
          toolFilter: resolveToolFilter(config),
          signal: localController.signal,
          timing,
          onFirstAssistantEvent: (snapshot) => status("thinking…", routedTag, snapshot),
          onUpdate: onUpdate && progress.mode === "off"
            ? (text) => onUpdate({ content: [{ type: "text", text }], details: { isError: false, ...routedTag, progress } })
            : undefined,
          onChildEvent: (e) => {
            try {
              job?.log.ingest(e);
            } catch {
              // viewer log is best-effort
            }
          },
          onActivity: (onUpdate && progress.mode !== "off") || jobId
            ? (snapshot) => {
                try {
                  if (jobId) jobRegistry.update(jobId, { activity: snapshot });
                } catch {
                  // best-effort
                }
                if (onUpdate && progress.mode !== "off") onUpdate({ content: [{ type: "text", text: snapshot.lastText || "(running…)" }], details: { isError: false, ...routedTag, activity: snapshot, progress } });
              }
            : undefined,
        });
      } catch (err) {
        finishJob({ state: localController.signal.aborted ? "aborted" : "failed", finalText: err instanceof Error ? err.message : String(err), isError: true });
        throw err;
      } finally {
        signal?.removeEventListener("abort", onToolAbort);
      }
      const failed = child.aborted || child.exitCode !== 0 || child.stopReason === "error" || child.stopReason === "aborted";
      const details: SmartDispatchDetails = {
        action,
        difficulty,
        model,
        thinkingLevel: thinking,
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
        ...(child.droppedLines > 0 ? { droppedLines: child.droppedLines } : {}),
      };
      lastDetails = details;
      try {
        if (child.stderr) job?.log.addStderr(child.stderr);
      } catch {
        // best-effort
      }
      finishJob({ state: child.aborted || child.stopReason === "aborted" ? "aborted" : failed ? "failed" : "done", finalText: child.text, details, isError: failed });

      const displayText = truncateOutput(child.text).content;
      if (failed) {
        const evidence = [
          child.aborted ? "aborted" : `child ${child.stopReason ?? "failed"} (exit ${child.exitCode})`,
          child.errorMessage,
          child.stderr.slice(-2000).trim(),
          displayText,
        ]
          .filter(Boolean)
          .join("\n\n");
        return withTiming({ content: [{ type: "text", text: evidence || "(no output)" }], details });
      }
      // A clean exit does not prove the final answer arrived: stopReason
      // toolUse/length means the last assistant turn was cut off, and dropped
      // overlong stdout lines may have carried the final message.
      const warnings: string[] = [];
      if (child.stopReason === "toolUse" || child.stopReason === "length") {
        warnings.push(`worker's last turn ended with stopReason "${child.stopReason}", so the text above may be an intermediate message, not a final answer`);
      }
      if (child.droppedLines > 0) {
        warnings.push(`${child.droppedLines} oversized worker output line(s) were discarded, so the final message may be missing`);
      }
      if (warnings.length > 0) {
        details.incomplete = true;
        details.notes = [...(details.notes ?? []), ...warnings.map((w) => `INCOMPLETE: ${w}`)];
        const warningText = warnings.map((w) => `[smart_dispatch warning: ${w}]`).join("\n");
        return withTiming({ content: [{ type: "text", text: `${displayText || "(no output)"}\n\n${warningText}` }], details });
      }
      return withTiming({ content: [{ type: "text", text: displayText || "(no output)" }], details });
    },

    renderCall(args, theme, context) {
      try {
        const task = typeof args?.task === "string" ? args.task : "";
        const action = typeof args?.action === "string" ? args.action : "?";
        const difficulty = typeof args?.difficulty === "string" ? args.difficulty : "?";
        const target = routeTarget(typeof context?.toolCallId === "string" ? context.toolCallId : undefined, task);
        const objective = objectiveLine(task);
        const expanded = context?.expanded === true;
        const head = `${TOOL_NAME} ${action}/${difficulty}`;
        // The objective is cut first, then dropped; then the target is cut, then dropped.
        return new Rows((w) => {
          const targetRoom = w - visibleWidth(head) - 3;
          const shownTarget = target && targetRoom >= 1 ? truncatePlain(target, targetRoom) : "";
          const objectiveRoom = targetRoom - (shownTarget ? visibleWidth(shownTarget) + 3 : 0);
          const showObjective = objective !== "" && objectiveRoom >= Math.min(visibleWidth(objective), MIN_OBJECTIVE);
          const callLine =
            theme.fg("toolTitle", theme.bold(`${TOOL_NAME} `)) +
            theme.fg("accent", `${action}/${difficulty}`) +
            (shownTarget ? theme.fg("muted", ` \u00b7 ${shownTarget}`) : "") +
            (showObjective ? theme.fg("muted", ` \u2014 ${truncatePlain(objective, objectiveRoom)}`) : "");
          return [callLine, ...(expanded ? briefRows(task, w, theme) : [])];
        });
      } catch {
        return new Text(theme.fg("toolTitle", TOOL_NAME), 0, 0);
      }
    },

    renderResult(result, { expanded, isPartial }, theme, context) {
      const d = result.details as SmartDispatchDetails | undefined;
      const first = Array.isArray(result?.content) ? result.content[0] : undefined;
      const text = first?.type === "text" ? first.text : "";
      if (!d) return new Text(theme.fg("toolOutput", text.split("\n")[0] ?? ""), 0, 0);
      const [statusPlain, statusStyle] = isPartial ? ["\u2026 running", "muted"] : d.isError ? ["\u2717 failed", "error"] : ["\u2713 ok", "success"];
      const status = theme.fg(statusStyle, statusPlain);
      const cost = typeof d.usage?.cost === "number" && Number.isFinite(d.usage.cost) ? d.usage.cost.toFixed(4) : "?";
      const u = d.usage ? `${formatUsageTokens(d.usage)} turns ${d.usage.turns} $${cost}` : "";
      const target = d.model ? [d.model, d.thinkingLevel].filter((s) => Boolean(s)).join(" ") : d.source === "pi-default" ? "pi default" : "";
      const route = d.action && d.difficulty ? `${d.action}/${d.difficulty}` : "";
      const modelTag = [route, target].filter(Boolean).join(" ");
      const headBase =
        `${status} ${theme.fg("toolTitle", theme.bold(TOOL_NAME))}` +
        (modelTag ? ` ${theme.fg("accent", modelTag)}` : "");
      const head = headBase + (u ? ` ${theme.fg("muted", u)}` : "");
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
      type Seg = { plain: string; styled: string } | undefined;
      /**
       * One header row of at most `w` columns: usage is dropped first, then the model, then the `extra` segments
       * (the done view's tool-call count); status, name, route and elapsed are kept.
       */
      const headerRow = (w: number, elapsed?: string, extra: Seg[] = []): string => {
        const statusSeg = { plain: statusPlain, styled: status };
        const nameSeg = { plain: TOOL_NAME, styled: theme.fg("toolTitle", theme.bold(TOOL_NAME)) };
        const routeSeg: Seg = route ? { plain: route, styled: theme.fg("accent", route) } : undefined;
        const targetSeg: Seg = target ? { plain: target, styled: theme.fg("accent", target) } : undefined;
        const usageSeg: Seg = u ? { plain: u, styled: theme.fg("muted", u) } : undefined;
        const timeSeg: Seg = elapsed ? { plain: elapsed, styled: theme.fg("muted", elapsed) } : undefined;
        const present = (segs: Seg[]) => segs.filter((s): s is NonNullable<Seg> => s !== undefined);
        const cols = (segs: NonNullable<Seg>[]) => segs.reduce((n, s) => n + visibleWidth(s.plain), 0) + segs.length - 1;
        const join = (segs: NonNullable<Seg>[]) => segs.map((s) => s.styled).join(" ");
        for (const segs of [
          [statusSeg, nameSeg, routeSeg, targetSeg, usageSeg, ...extra, timeSeg],
          [statusSeg, nameSeg, routeSeg, targetSeg, ...extra, timeSeg],
          [statusSeg, nameSeg, routeSeg, ...extra, timeSeg],
          [statusSeg, nameSeg, routeSeg, timeSeg],
        ]) {
          const kept = present(segs);
          if (cols(kept) <= w) return join(kept);
        }
        const ends = present([statusSeg, timeSeg]);
        const middleRoom = w - cols(ends) - 1;
        if (middleRoom < 1) return truncatePlain(join(ends), w);
        return [status, truncatePlain(join(present([nameSeg, routeSeg])), middleRoom), timeSeg?.styled].filter(Boolean).join(" ");
      };
      const divider = (w: number) => theme.fg("borderMuted", "\u2500".repeat(w));
      const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
      const labelOptions = (): LabelOptions => ({ cwd: typeof context?.cwd === "string" ? context.cwd : undefined, home: homedir() });
      if (isPartial) {
        try {
          const activity = validActivity(d);
          const progressCfg = validProgress(d);
          if (activity && progressCfg.mode !== "off") {
            const steps = buildSteps(activity.events, labelOptions()).filter((s) => s.kind !== "user");
            const elapsed = formatElapsedMs(activity.elapsedMs);
            const aCost = Number.isFinite(activity.usage.cost) ? activity.usage.cost.toFixed(4) : "?";
            const footer = (w: number, description: string) => {
              const hint = expandHint(description);
              const stats = `turn ${activity.usage.turns} \u00b7 ${formatUsageTokens(activity.usage)} \u00b7 $${aCost} \u00b7 ${elapsed}`;
              return theme.fg("muted", truncatePlain(hint ? `${stats} \u00b7 ${hint}` : stats, w));
            };
            const snapshotEarlier = Math.max(0, activity.totalEvents - activity.events.length);
            const waiting = theme.fg("muted", activity.events.some((e) => e.role === "assistant") ? "\u2026 thinking" : "\u2026 starting \u00b7 waiting for first response");
            if (expanded) {
              return new Rows((w) => [
                headerRow(w, elapsed),
                divider(w),
                ...(snapshotEarlier > 0 ? [theme.fg("muted", `\u2026 ${plural(snapshotEarlier, "earlier event")} not in the live window`)] : []),
                ...(steps.length ? steps.flatMap((s) => stepRowsExpanded(s, w, theme, { live: true, nowMs: activity.elapsedMs })) : [waiting]),
                footer(w, "to collapse"),
              ]);
            }
            if (progressCfg.mode === "compact") {
              const current = [...steps].reverse().find((s) => s.kind === "call" && s.state === "pending") ?? steps.at(-1);
              return new Rows((w) => [headerRow(w, elapsed), divider(w), current ? stepRowsTail(current, w, theme, { nowMs: activity.elapsedMs })[0] : waiting, footer(w, "to expand")]);
            }
            return new Rows((w) => {
              const budget = progressCfg.lines - 3;
              const nowMs = { nowMs: activity.elapsedMs };
              let window = tailWindow(steps, budget, w, theme, nowMs);
              if (window.hidden > 0 || snapshotEarlier > 0) window = tailWindow(steps, budget - 1, w, theme, nowMs);
              const earlier = [window.hidden > 0 ? plural(window.hidden, "earlier step") : "", snapshotEarlier > 0 ? `${plural(snapshotEarlier, "earlier event")} before the live window` : ""].filter(Boolean);
              return [
                headerRow(w, elapsed),
                divider(w),
                ...(earlier.length ? [theme.fg("muted", `\u2191 ${earlier.join(" \u00b7 ")}`)] : []),
                ...(steps.length ? window.rows : [waiting]),
                footer(w, "to expand"),
              ];
            });
          }
        } catch {
          // fall through to legacy partial rendering on malformed activity
        }
        if (!expanded) return new Text(`${head}\n${previewLine()}`, 0, 0);
        return new Text(`${head}\n${styledEvidence(text)}`, 0, 0);
      }
      // Collapsed done view, at most COLLAPSED_MAX_ROWS rows of at most the render width: header, headline (STATUS /
      // summary, wrapped up to HEADLINE_MAX_ROWS rows), failure details, up to 3 detail rows, digest, warnings, expand
      // hint. Child text is sanitized by summary.ts. Throws on malformed details before any row is built.
      const collapsedDone = (): Rows => {
        const dg = digest(d);
        // A failed run's text starts with its evidence header ("child error (exit N)"); card labels in the rest are not its status.
        const summary = summarizeAnswer(d.isError ? (text.split(/\n\s*\n/)[0] ?? "") : text);
        const toolCallId = typeof context?.toolCallId === "string" ? context.toolCallId : undefined;
        const job = toolCallId !== undefined ? getJobRegistry().getByToolCall(toolCallId) : undefined;
        let count: number | undefined;
        if (isNonNegInt(d.toolCallCount)) count = d.toolCallCount;
        else {
          const tr = validTranscript(d);
          if (tr) count = tr.events.filter((e) => e.role === "toolResult").length;
        }
        const countText = count === undefined ? undefined : `\u00b7 ${plural(count, "tool call")}`;
        const countSegs: Seg[] = countText === undefined ? [] : [{ plain: countText, styled: theme.fg("muted", countText) }];
        if (dg.failed > 0) countSegs.push({ plain: `(${dg.failed} failed)`, styled: theme.fg("error", `(${dg.failed} failed)`) });

        const headlineStyle = d.isError ? "error" : "toolOutput";
        const [headlinePrefix, headlinePrefixStyle] = summary.status && !d.isError ? ["  STATUS ", "accent"] : ["  ", undefined];
        const errorLine = d.isError ? nonEmptyLines(d.errorMessage)[0] : undefined;
        const stderrLine = d.isError ? nonEmptyLines(d.stderr).at(-1) : undefined;

        const names = Object.entries(dg.counts).sort(([an, a], [bn, b]) => b - a || an.localeCompare(bn));
        let digestBody = "";
        if (names.length > 0) {
          digestBody = names.map(([n, c]) => `${n}\u00d7${c}`).join(" ");
          if (!dg.partial && dg.touched.length > 0) {
            const extra = dg.touched.length - 4;
            digestBody += ` \u00b7 touched: ${dg.touched.slice(0, 4).join(" ")}${extra > 0 ? ` +${extra}` : ""}`;
          }
          if (dg.notRetained > 0) digestBody += ` (+${dg.notRetained} not retained)`;
          else if (dg.partial) digestBody += " (partial transcript)";
        }

        const warnings: string[] = [];
        if (d.incomplete === true) {
          const note = Array.isArray(d.notes) ? d.notes.find((n) => typeof n === "string" && n.startsWith("INCOMPLETE:")) : undefined;
          const reason = note ? cleanChildText(note.slice("INCOMPLETE:".length)).trim() : "";
          warnings.push(`\u26a0 incomplete${reason ? ` \u2014 ${reason}` : ""}`);
        }
        if (typeof d.truncatedBytes === "number" && d.truncatedBytes > 0) warnings.push(`\u26a0 output truncated (${d.truncatedBytes} bytes omitted)`);
        if (typeof d.droppedLines === "number" && d.droppedLines > 0) warnings.push(`\u26a0 ${d.droppedLines} output line(s) dropped`);

        const hint = expandHint("to expand");
        const dispatchSeg = job ? `/dispatches ${job.id} for the full log` : "";
        const hintRow = [hint, dispatchSeg].filter(Boolean).join(" \u00b7 ");

        return new Rows((w) => {
          const styledRow = (prefix: string, prefixStyle: string | undefined, body: string, style: string) =>
            (prefixStyle ? theme.fg(prefixStyle, prefix) : prefix) + theme.fg(style, truncatePlain(body, w - visibleWidth(prefix)));
          const mutedRow = (body: string) => theme.fg("muted", truncatePlain(body, w));

          const failureRows: string[] = [];
          if (errorLine) failureRows.push(styledRow("  ", undefined, errorLine, "error"));
          if (stderrLine) failureRows.push(styledRow("  ", undefined, `stderr: ${stderrLine}`, "muted"));

          const detailRows: string[] = d.isError ? [] : summary.lines.slice(0, 3).map((l) => (l.label ? styledRow(`  ${l.label.padEnd(8)}`, "muted", l.text, "text") : styledRow("  ", undefined, l.text, "text")));
          if (!d.isError && summary.more > 0) detailRows.push(mutedRow(`  \u2026 ${summary.more} more ${summary.more === 1 ? "line" : "lines"}`));

          // Digest and warnings outrank detail rows, and detail rows outrank extra headline rows, when the height budget is tight.
          const tailRows: string[] = [];
          if (digestBody) tailRows.push(mutedRow(`  ${digestBody}`));
          if (warnings.length > 0) tailRows.push(theme.fg(d.incomplete === true ? "warning" : "muted", truncatePlain(`  ${warnings.join(" \u00b7 ")}`, w)));

          const room = Math.max(0, COLLAPSED_MAX_ROWS - 3 - failureRows.length - tailRows.length);
          const shownDetails = detailRows.slice(0, room);
          const headlineRoom = w - visibleWidth(headlinePrefix);
          const headline = wrapClipped(summary.headline, headlineRoom, headlineRoom, 1 + Math.min(HEADLINE_MAX_ROWS - 1, room - shownDetails.length)).map(
            (r, i) => (i === 0 ? styledRow(headlinePrefix, headlinePrefixStyle, r, headlineStyle) : " ".repeat(visibleWidth(headlinePrefix)) + theme.fg(headlineStyle, r)),
          );
          return [headerRow(w, undefined, countSegs), ...headline, ...failureRows, ...shownDetails, ...tailRows, ...(hintRow ? [mutedRow(hintRow)] : [])];
        });
      };
      if (!expanded) {
        try {
          return collapsedDone();
        } catch {
          // malformed details: fall back to the previous header + preview + hint summary
          const hint = expandHint("to expand");
          return new Text([head, previewLine(), ...(hint ? [theme.fg("muted", hint)] : [])].join("\n"), 0, 0);
        }
      }
      try {
        const transcript = validTranscript(d);
        if (!transcript) return new Text(`${head}\n${styledEvidence(text)}\n${theme.fg("muted", "transcript unavailable (recorded before transcript retention)")}`, 0, 0);
        const steps = buildSteps(transcript.events, labelOptions());
        const exitLine = theme.fg("muted", [`exit ${d.exitCode ?? "?"}`, d.stopReason ? `stop ${cleanChildText(d.stopReason).replace(/\s+/g, " ").trim()}` : "", `events ${transcript.events.length}`].filter(Boolean).join(" "));
        const dropped = transcript.droppedEvents > 0 || transcript.droppedBytes > 0;
        const contextMs: unknown = (context as { durationMs?: unknown } | undefined)?.durationMs;
        const total = typeof contextMs === "number" && Number.isFinite(contextMs) && contextMs >= 0 ? `\u00b7 ${formatDuration(contextMs)}` : undefined;
        const calls = steps.flatMap((s) => (s.kind === "call" ? [s] : []));
        const timed = calls.filter((s) => s.durationMs !== undefined);
        const toolTime = timed.length
          ? `${plural(calls.length, "call")} \u00b7 ${formatDuration(timed.reduce((sum, s) => sum + (s.durationMs ?? 0), 0))} in tools${transcript.droppedEvents > 0 ? " (partial)" : ""}`
          : undefined;
        const footerText = `Parent model received only the final-text prefix; this is the retained transcript (intermediate narration capped at 6 rows). Dropped ${transcript.droppedEvents} events, ${transcript.droppedBytes} bytes.`;
        const finalNarration = steps.findLastIndex((s) => s.kind === "narration");
        return new Rows((w) => {
          const warn = dropped ? "\u26a0 " : "";
          const footer = wrapPlain(footerText, w - warn.length, w, Number.POSITIVE_INFINITY).rows.map((r, i) => (i === 0 && warn ? theme.fg("warning", warn) : "") + theme.fg("muted", r));
          return [
            headerRow(w, total),
            exitLine,
            divider(w),
            ...(toolTime ? [theme.fg("muted", truncatePlain(toolTime, w))] : []),
            ...(transcript.droppedEvents > 0 ? [theme.fg("muted", `\u2026 ${plural(transcript.droppedEvents, "event")} not retained (transcript cap)`)] : []),
            ...steps.flatMap((s, i) => stepRowsExpanded(s, w, theme, { live: false, narrationMaxRows: i === finalNarration ? Number.POSITIVE_INFINITY : undefined })),
            ...footer,
          ];
        });
      } catch {
        return new Text(`${head}\n${styledEvidence(text)}\n${theme.fg("muted", "transcript unavailable (recorded before transcript retention)")}`, 0, 0);
      }
    },
  });
}
