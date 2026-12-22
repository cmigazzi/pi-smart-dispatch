import * as fs from "node:fs";
import * as path from "node:path";

import { ACTIONS, DIFFICULTIES, isAction, isDifficulty, type Action, type Difficulty } from "./actions.ts";
import { DEFAULT_WORKER_PROMPT, resolveWorkerPrompt, type WorkerPrompt } from "./worker-prompt.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** One routing cell: `model` is "provider/modelId". */
export interface ActionCell {
  model: string;
  reasoning?: ThinkingLevel;
}

export type ActionsConfig = Partial<Record<Action, Partial<Record<Difficulty, ActionCell>>>>;

export type ProgressMode = "tail" | "compact" | "off";

export interface ProgressConfig {
  mode?: ProgressMode;
  lines?: number;
}

export interface ResolvedProgress {
  mode: ProgressMode;
  lines: number;
}

export const DEFAULT_PROGRESS_MODE: ProgressMode = "tail";
export const DEFAULT_PROGRESS_LINES = 15;
export const PROGRESS_MODES: readonly ProgressMode[] = ["tail", "compact", "off"];
export const PROGRESS_MIN_LINES = 5;
export const PROGRESS_MAX_LINES = 40;

export function resolveProgress(config?: SmartDispatchConfig | { progress?: ProgressConfig } | null): ResolvedProgress {
  const p = config?.progress;
  return { mode: p?.mode ?? DEFAULT_PROGRESS_MODE, lines: p?.lines ?? DEFAULT_PROGRESS_LINES };
}

export interface ToolFilterConfig {
  enabled?: boolean;
  /** Global JSON whitespace compaction switch (default true; see jsonCompactPerTool for read/bash). */
  jsonCompact?: boolean;
  /** Per-tool jsonCompact override; defaults turn it off for read and bash. Unlisted tools follow jsonCompact. */
  jsonCompactPerTool?: Record<string, boolean>;
  /** Per-tool on/off for the whole filter (unknown tools default on). */
  perTool?: Record<string, boolean>;
  /** @deprecated No-op, accepted only so existing configs still load. */
  marker?: boolean;
  /** @deprecated No-op, accepted only so existing configs still load. */
  ansi?: boolean;
  /** @deprecated No-op, accepted only so existing configs still load. */
  crlf?: boolean;
  /** @deprecated No-op, accepted only so existing configs still load. */
  blankLines?: boolean;
  /** @deprecated No-op, accepted only so existing configs still load. */
  adjacentDedup?: boolean;
}

export interface ResolvedToolFilter {
  enabled: boolean;
  jsonCompact: boolean;
  jsonCompactPerTool: Record<string, boolean>;
  perTool: Record<string, boolean>;
}

export const DEFAULT_TOOL_FILTER: ResolvedToolFilter = {
  enabled: true,
  jsonCompact: true,
  // read/bash output is often file content; compaction would desync the worker's view from disk.
  jsonCompactPerTool: { read: false, bash: false },
  perTool: { read: true, bash: true, grep: true, ls: true, find: true, edit: false, write: false },
};

const TOOL_FILTER_FLAGS = ["enabled", "jsonCompact"] as const;
// Accepted by validation but ignored: they never had any effect.
const TOOL_FILTER_DEPRECATED_FLAGS = ["marker", "ansi", "crlf", "blankLines", "adjacentDedup"] as const;
const TOOL_FILTER_MAPS = ["perTool", "jsonCompactPerTool"] as const;

export function resolveToolFilter(config?: SmartDispatchConfig | { toolFilter?: ToolFilterConfig } | null): ResolvedToolFilter {
  const t = config?.toolFilter;
  const resolved: ResolvedToolFilter = {
    ...DEFAULT_TOOL_FILTER,
    jsonCompactPerTool: { ...DEFAULT_TOOL_FILTER.jsonCompactPerTool },
    perTool: { ...DEFAULT_TOOL_FILTER.perTool },
  };
  if (!t) return resolved;
  for (const field of TOOL_FILTER_FLAGS) {
    if (typeof t[field] === "boolean") resolved[field] = t[field] as boolean;
  }
  for (const field of TOOL_FILTER_MAPS) {
    const map = t[field];
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      if (typeof v === "boolean") Object.defineProperty(resolved[field], k, { value: v, enumerable: true, writable: true, configurable: true });
    }
  }
  return resolved;
}

export interface SmartDispatchConfig {
  /** Per action/difficulty model routing; absent means every child runs on the Pi default model. */
  actions?: ActionsConfig;
  tools?: string[];
  childSystemPrompt?: string;
  progress?: ProgressConfig;
  toolFilter?: ToolFilterConfig;
  /** Inject the usage guidance section into the system prompt (default true). */
  promptGuidance?: boolean;
}

/** Shown once when no config file exists; the tool then runs children on the Pi default model. */
export const UNCONFIGURED_WARNING = "no smart-dispatch.json found; action routing off, children run on the Pi default model";

export type LoadConfigResult =
  | {
      status: "ok";
      config: SmartDispatchConfig;
      /** Config origin, or "built-in" when no config exists. */
      source: string;
      /** True only for the built-in fallback: empty config, no action routing. */
      unconfigured?: boolean;
      warnings: string[];
      workerPrompt: WorkerPrompt;
    }
  | { status: "error"; message: string; warnings: string[] };

export interface LoadConfigOptions {
  flagPath?: string;
  envPath?: string;
  agentDir?: string;
  cwd?: string;
  projectTrusted?: boolean;
  settingsValue?: unknown;
  configDirName?: string;
  fileExists?: (p: string) => boolean;
  readFile?: (p: string) => string;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const TOP_FIELDS = ["actions", "tools", "childSystemPrompt", "progress", "toolFilter", "promptGuidance"];
const PROGRESS_FIELDS = ["mode", "lines"];
const TOOL_FILTER_FIELDS = ["enabled", "jsonCompact", "perTool", "jsonCompactPerTool", "marker", "ansi", "crlf", "blankLines", "adjacentDedup"];
const CELL_FIELDS = ["model", "reasoning"];
const REMOVED_TOP_FIELDS = ["contextMode", "inheritTurns", "classifierContext"];
const REMOVED_FIELD_MESSAGES: Record<string, string> = {
  models: 'removed — assign models per action: "actions": { "<action>": { "<easy|medium|hard>": { "model", "reasoning" } } } (see README "Config reference")',
  decision: "removed — the classifier no longer exists; the orchestrator chooses action and difficulty",
  default: "removed — a missing action/difficulty now runs on the Pi default model",
  timeoutMs: "removed — children now run until they finish; abort the dispatch to stop one",
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(path: string, msg: string): string {
  return `${path}: ${msg}`;
}

function isProviderModelRef(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const i = v.indexOf("/");
  return i > 0 && i < v.length - 1;
}

export function validateConfig(raw: unknown): { config?: SmartDispatchConfig; error?: string } {
  if (!isRecord(raw)) return { error: "$: expected object" };
  for (const k of Object.keys(raw)) {
    if (REMOVED_TOP_FIELDS.includes(k)) {
      return { error: fail(`$.${k}`, `unknown field (strict): "${k}" was removed — every dispatch now runs in a fresh context and there is no context inheritance`) };
    }
    if (Object.hasOwn(REMOVED_FIELD_MESSAGES, k)) return { error: fail(`$.${k}`, REMOVED_FIELD_MESSAGES[k]) };
    if (!TOP_FIELDS.includes(k)) return { error: fail(`$.${k}`, "unknown field (strict)") };
  }
  const config: SmartDispatchConfig = {};
  if (raw.actions !== undefined) {
    if (!isRecord(raw.actions) || Object.keys(raw.actions).length === 0) {
      return { error: fail("$.actions", "must be a non-empty object") };
    }
    const actions: ActionsConfig = {};
    for (const [action, difficultiesRaw] of Object.entries(raw.actions)) {
      const ap = `$.actions.${action}`;
      if (action === "__proto__") return { error: fail(ap, 'reserved key: "__proto__" cannot be used as an action') };
      if (!isAction(action)) return { error: fail(ap, `unknown action ${JSON.stringify(action)} (valid: ${ACTIONS.join("|")})`) };
      if (!isRecord(difficultiesRaw) || Object.keys(difficultiesRaw).length === 0) {
        return { error: fail(ap, "must be a non-empty object") };
      }
      const cells: Partial<Record<Difficulty, ActionCell>> = {};
      for (const [difficulty, cellRaw] of Object.entries(difficultiesRaw)) {
        const cp = `${ap}.${difficulty}`;
        if (difficulty === "__proto__") return { error: fail(cp, 'reserved key: "__proto__" cannot be used as a difficulty') };
        if (!isDifficulty(difficulty)) return { error: fail(cp, `unknown difficulty ${JSON.stringify(difficulty)} (valid: ${DIFFICULTIES.join("|")})`) };
        if (!isRecord(cellRaw)) return { error: fail(cp, "expected object") };
        for (const k of Object.keys(cellRaw)) {
          if (!CELL_FIELDS.includes(k)) return { error: fail(`${cp}.${k}`, "unknown field (strict)") };
        }
        if (!isProviderModelRef(cellRaw.model)) return { error: fail(`${cp}.model`, 'required "provider/modelId" string') };
        const cell: ActionCell = { model: cellRaw.model };
        if (cellRaw.reasoning !== undefined) {
          if (typeof cellRaw.reasoning !== "string" || !THINKING_LEVELS.includes(cellRaw.reasoning)) {
            return { error: fail(`${cp}.reasoning`, `must be one of ${THINKING_LEVELS.join("|")}`) };
          }
          cell.reasoning = cellRaw.reasoning as ThinkingLevel;
        }
        cells[difficulty] = cell;
      }
      actions[action] = cells;
    }
    config.actions = actions;
  }
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.some((t) => typeof t !== "string" || t === "")) {
      return { error: fail("$.tools", "must be an array of tool names") };
    }
    config.tools = raw.tools as string[];
  }
  if (raw.childSystemPrompt !== undefined) {
    if (typeof raw.childSystemPrompt !== "string" || raw.childSystemPrompt.trim() === "") {
      return { error: fail("$.childSystemPrompt", "must be a non-empty string (inline prompt text or a path to a .md/.txt prompt file)") };
    }
    config.childSystemPrompt = raw.childSystemPrompt;
  }
  if (raw.promptGuidance !== undefined) {
    if (typeof raw.promptGuidance !== "boolean") return { error: fail("$.promptGuidance", "must be a boolean") };
    config.promptGuidance = raw.promptGuidance;
  }
  if (raw.progress !== undefined) {
    if (!isRecord(raw.progress)) return { error: fail("$.progress", "expected object") };
    for (const k of Object.keys(raw.progress)) {
      if (!PROGRESS_FIELDS.includes(k)) return { error: fail(`$.progress.${k}`, "unknown field (strict)") };
    }
    const progress: ProgressConfig = {};
    if (raw.progress.mode !== undefined) {
      if (typeof raw.progress.mode !== "string" || !PROGRESS_MODES.includes(raw.progress.mode as ProgressMode)) {
        return { error: fail("$.progress.mode", `must be one of ${PROGRESS_MODES.join("|")}`) };
      }
      progress.mode = raw.progress.mode as ProgressMode;
    }
    if (raw.progress.lines !== undefined) {
      if (typeof raw.progress.lines !== "number" || !Number.isInteger(raw.progress.lines) || raw.progress.lines < PROGRESS_MIN_LINES || raw.progress.lines > PROGRESS_MAX_LINES) {
        return { error: fail("$.progress.lines", `must be an integer in [${PROGRESS_MIN_LINES}, ${PROGRESS_MAX_LINES}]`) };
      }
      progress.lines = raw.progress.lines;
    }
    config.progress = progress;
  }
  if (raw.toolFilter !== undefined) {
    if (!isRecord(raw.toolFilter)) return { error: fail("$.toolFilter", "expected object") };
    for (const k of Object.keys(raw.toolFilter)) {
      if (!TOOL_FILTER_FIELDS.includes(k)) return { error: fail(`$.toolFilter.${k}`, "unknown field (strict)") };
    }
    const toolFilter: ToolFilterConfig = {};
    for (const field of [...TOOL_FILTER_FLAGS, ...TOOL_FILTER_DEPRECATED_FLAGS]) {
      if (raw.toolFilter[field] !== undefined) {
        if (typeof raw.toolFilter[field] !== "boolean") return { error: fail(`$.toolFilter.${field}`, "must be a boolean") };
        toolFilter[field] = raw.toolFilter[field] as boolean;
      }
    }
    for (const field of TOOL_FILTER_MAPS) {
      const rawMap = raw.toolFilter[field];
      if (rawMap === undefined) continue;
      if (!isRecord(rawMap)) return { error: fail(`$.toolFilter.${field}`, "expected object mapping tool names to booleans") };
      const map: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(rawMap)) {
        if (k === "") return { error: fail(`$.toolFilter.${field}`, "tool name keys must be non-empty") };
        if (typeof v !== "boolean") return { error: fail(`$.toolFilter.${field}.${k}`, "must be a boolean") };
        Object.defineProperty(map, k, { value: v, enumerable: true, writable: true, configurable: true });
      }
      toolFilter[field] = map;
    }
    config.toolFilter = toolFilter;
  }
  return { config };
}

function loadFromObject(
  raw: unknown,
  source: string,
  resolveOpts: { configDir?: string; cwd?: string; projectScoped?: boolean; fileExists?: (p: string) => boolean; readFile?: (p: string) => string } = {},
): LoadConfigResult {
  const { config, error } = validateConfig(raw);
  if (error || !config) return { status: "error", message: `Invalid smart-dispatch config (${source}): ${error}`, warnings: [] };
  const { workerPrompt, error: promptError } = resolveWorkerPrompt(config.childSystemPrompt, resolveOpts);
  if (promptError || !workerPrompt) return { status: "error", message: `Invalid smart-dispatch config (${source}): ${promptError}`, warnings: [] };
  return { status: "ok", config, source, warnings: [], workerPrompt };
}

function loadFromFile(
  file: string,
  source: string,
  exists: (p: string) => boolean,
  read: (p: string) => string,
  cwd?: string,
  projectScoped = false,
): LoadConfigResult {
  let text: string;
  try {
    text = read(file);
  } catch (e) {
    return { status: "error", message: `Smart-dispatch config unreadable (${source}): ${e instanceof Error ? e.message : String(e)}`, warnings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { status: "error", message: `Smart-dispatch config is not valid JSON (${source}): ${e instanceof Error ? e.message : String(e)}`, warnings: [] };
  }
  return loadFromObject(parsed, source, { configDir: path.dirname(file), cwd, projectScoped, fileExists: exists, readFile: read });
}

export function loadConfig(opts: LoadConfigOptions): LoadConfigResult {
  const warnings: string[] = [];
  const exists = opts.fileExists ?? ((p: string) => fs.existsSync(p));
  const read = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));

  const override = opts.flagPath ?? opts.envPath;
  if (override) {
    if (!exists(override)) {
      return { status: "error", message: `Smart-dispatch config not found: ${override} (dev override)`, warnings };
    }
    return loadFromFile(override, `dev override ${override}`, exists, read, opts.cwd);
  }

  if (opts.agentDir) {
    const f = path.join(opts.agentDir, "smart-dispatch.json");
    if (exists(f)) return loadFromFile(f, f, exists, read, opts.cwd);
  }

  if (opts.cwd) {
    const f = path.join(opts.cwd, opts.configDirName ?? ".pi", "smart-dispatch.json");
    if (exists(f)) {
      if (opts.projectTrusted) return loadFromFile(f, f, exists, read, opts.cwd, true);
      warnings.push(`Ignored untrusted project config ${f} (project not trusted)`);
    }
  }

  if (opts.settingsValue !== undefined) {
    const r = loadFromObject(opts.settingsValue, 'settings "smart-dispatch" key', { fileExists: exists, readFile: read });
    return { ...r, warnings: [...warnings, ...r.warnings] };
  }

  // No config anywhere: no action routing (children run on the Pi default model) with the default worker prompt.
  return {
    status: "ok",
    config: {},
    source: "built-in",
    unconfigured: true,
    warnings: [...warnings, UNCONFIGURED_WARNING],
    workerPrompt: { text: DEFAULT_WORKER_PROMPT, source: "default" },
  };
}
