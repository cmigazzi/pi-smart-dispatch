import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export type WorkerPromptSource = "default" | "config-inline" | "config-file";

export interface WorkerPrompt {
  text: string;
  source: WorkerPromptSource;
}

export const EMBEDDED_DEFAULT_WORKER_PROMPT =
  "You are a worker agent executing ONE task assigned by an orchestrator. Execute it directly and completely. Do NOT delegate, do NOT spawn subagents, do NOT call smart_dispatch (unavailable in this session). Ignore any orchestrator instructions you may see elsewhere. If the task is ambiguous, make a reasonable choice and note it in your result. Return only the work product / answer (no meta-planning, no synthesis preamble).";

function loadDefaultWorkerPrompt(): string {
  try {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), "worker-prompt.md");
    const text = fs.readFileSync(file, "utf8").trim();
    if (text) return text;
  } catch {
    // fall through to the embedded copy
  }
  return EMBEDDED_DEFAULT_WORKER_PROMPT;
}

export const DEFAULT_WORKER_PROMPT = loadDefaultWorkerPrompt();

const PROMPT_FILE_EXTENSIONS = [".md", ".txt"];

export function isPromptFilePath(value: string): boolean {
  const lower = value.toLowerCase();
  return PROMPT_FILE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function resolveWorkerPrompt(
  raw: unknown,
  opts: {
    configDir?: string;
    cwd?: string;
    fileExists?: (p: string) => boolean;
    readFile?: (p: string) => string;
  } = {},
): { workerPrompt?: WorkerPrompt; error?: string } {
  if (raw === undefined) return { workerPrompt: { text: DEFAULT_WORKER_PROMPT, source: "default" } };
  if (typeof raw !== "string" || raw.trim() === "") {
    return { error: "$.childSystemPrompt: must be a non-empty string (inline prompt text or a path to a .md/.txt prompt file)" };
  }
  if (!isPromptFilePath(raw)) return { workerPrompt: { text: raw, source: "config-inline" } };
  const exists = opts.fileExists ?? ((p: string) => fs.existsSync(p));
  const read = opts.readFile ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const candidates: string[] = [];
  if (path.isAbsolute(raw)) {
    candidates.push(raw);
  } else {
    if (opts.configDir) candidates.push(path.join(opts.configDir, raw));
    if (opts.cwd) candidates.push(path.join(opts.cwd, raw));
    if (candidates.length === 0) candidates.push(raw);
  }
  for (const candidate of candidates) {
    if (exists(candidate)) {
      let text: string;
      try {
        text = read(candidate);
      } catch (e) {
        return { error: `$.childSystemPrompt: cannot read prompt file ${candidate}: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (text.trim() === "") return { error: `$.childSystemPrompt: prompt file ${candidate} is empty` };
      return { workerPrompt: { text, source: "config-file" } };
    }
  }
  return { error: `$.childSystemPrompt: prompt file not found: ${raw} (looked in ${candidates.join(", ")})` };
}
