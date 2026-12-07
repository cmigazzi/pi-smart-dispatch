import * as fs from "node:fs";
import * as path from "node:path";

import { resolveWorkerPrompt, type WorkerPrompt } from "./worker-prompt.ts";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ModelEntry {
  reasoning: ThinkingLevel;
  usage: string[];
}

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

export interface SmartDispatchConfig {
  decision: string;
  models: Record<string, ModelEntry[]>;
  default?: { model: string; reasoning: ThinkingLevel };
  timeoutMs?: number;
  tools?: string[];
  childSystemPrompt?: string;
  progress?: ProgressConfig;
}

export type LoadConfigResult =
  | { status: "ok"; config: SmartDispatchConfig; source: string; warnings: string[]; workerPrompt: WorkerPrompt }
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

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const TOP_FIELDS = ["decision", "models", "default", "timeoutMs", "tools", "childSystemPrompt", "progress"];
const PROGRESS_FIELDS = ["mode", "lines"];
const ENTRY_FIELDS = ["reasoning", "usage"];
const REMOVED_TOP_FIELDS = ["contextMode", "inheritTurns", "classifierContext"];
const REMOVED_ENTRY_FIELDS = ["context"];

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
    if (!TOP_FIELDS.includes(k)) return { error: fail(`$.${k}`, "unknown field (strict)") };
  }
  if (!isProviderModelRef(raw.decision)) {
    return { error: fail("$.decision", 'required, must be a "provider/modelId" string') };
  }
  if (!isRecord(raw.models) || Object.keys(raw.models).length === 0) {
    return { error: fail("$.models", "required, must be a non-empty object") };
  }
  const models: Record<string, ModelEntry[]> = {};
  for (const [modelRef, entriesRaw] of Object.entries(raw.models)) {
    if (modelRef.trim() === "" || modelRef.startsWith("/") || modelRef.endsWith("/")) {
      return { error: fail(`$.models[${JSON.stringify(modelRef)}]`, 'must be a "provider/modelId" ref or a bare model id') };
    }
    if (!Array.isArray(entriesRaw) || entriesRaw.length === 0) {
      return { error: fail(`$.models[${JSON.stringify(modelRef)}]`, "must be a non-empty array") };
    }
    const entries: ModelEntry[] = [];
    for (let i = 0; i < entriesRaw.length; i++) {
      const jp = `$.models[${JSON.stringify(modelRef)}][${i}]`;
      const e = entriesRaw[i];
      if (!isRecord(e)) return { error: fail(jp, "expected object") };
      for (const k of Object.keys(e)) {
        if (REMOVED_ENTRY_FIELDS.includes(k)) {
          return { error: fail(`${jp}.${k}`, `unknown field (strict): "${k}" was removed — every dispatch now runs in a fresh context and there is no per-entry context field`) };
        }
        if (!ENTRY_FIELDS.includes(k)) return { error: fail(`${jp}.${k}`, "unknown field (strict)") };
      }
      if (typeof e.reasoning !== "string" || !THINKING_LEVELS.includes(e.reasoning)) {
        return { error: fail(`${jp}.reasoning`, `required, one of ${THINKING_LEVELS.join("|")}`) };
      }
      if (!Array.isArray(e.usage) || e.usage.length === 0 || e.usage.some((u) => typeof u !== "string" || u.trim() === "")) {
        return { error: fail(`${jp}.usage`, "required, non-empty array of non-empty strings") };
      }
      entries.push({ reasoning: e.reasoning as ThinkingLevel, usage: e.usage as string[] });
    }
    models[modelRef] = entries;
  }
  const config: SmartDispatchConfig = { decision: raw.decision, models };
  if (raw.default !== undefined) {
    if (!isRecord(raw.default)) return { error: fail("$.default", "expected object") };
    for (const k of Object.keys(raw.default)) {
      if (!["model", "reasoning"].includes(k)) return { error: fail(`$.default.${k}`, "unknown field (strict)") };
    }
    if (!isProviderModelRef(raw.default.model)) {
      return { error: fail("$.default.model", 'required "provider/modelId" string') };
    }
    if (typeof raw.default.reasoning !== "string" || !THINKING_LEVELS.includes(raw.default.reasoning)) {
      return { error: fail("$.default.reasoning", `required, one of ${THINKING_LEVELS.join("|")}`) };
    }
    config.default = { model: raw.default.model, reasoning: raw.default.reasoning as ThinkingLevel };
  }
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isInteger(raw.timeoutMs) || raw.timeoutMs <= 0) {
      return { error: fail("$.timeoutMs", "must be a positive integer") };
    }
    config.timeoutMs = raw.timeoutMs;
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
  return { config };
}

function loadFromObject(
  raw: unknown,
  source: string,
  resolveOpts: { configDir?: string; cwd?: string; fileExists?: (p: string) => boolean; readFile?: (p: string) => string } = {},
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
  return loadFromObject(parsed, source, { configDir: path.dirname(file), cwd, fileExists: exists, readFile: read });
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
      if (opts.projectTrusted) return loadFromFile(f, f, exists, read, opts.cwd);
      warnings.push(`Ignored untrusted project config ${f} (project not trusted)`);
    }
  }

  if (opts.settingsValue !== undefined) {
    const r = loadFromObject(opts.settingsValue, 'settings "smart-dispatch" key', { cwd: opts.cwd, fileExists: exists, readFile: read });
    return { ...r, warnings: [...warnings, ...r.warnings] };
  }

  return {
    status: "error",
    message: "No smart-dispatch config found. Pass --smart-dispatch-config <path> (or SMART_DISPATCH_CONFIG), or place smart-dispatch.json in the agent dir (or a trusted project .pi/ dir).",
    warnings,
  };
}
