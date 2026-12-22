// Standalone-loadable child extension (`pi -e src/tool-filter-extension.ts`).
//
// Registers ONLY a `tool_result` handler that de-noises worker tool output
// via the pure core in ./tool-filter.ts. It deliberately does NOT register
// the parent `smart_dispatch` tool and does NOT import any heavy parent
// module (config/dispatch/router/index): the only import is the pure core,
// plus node:fs for reading the parent-written config file.
//
// Gate: the handler is registered only when SMART_DISPATCH_CHILD=1, so it
// can never fire in the parent session (the parent never loads this file;
// dispatch passes it via `-e` to the child only).
//
// Policy (soft, lossless-only — no caps, no sampling, no summarization):
// - success results: JSON syntax-whitespace compaction only, off by default
//   for read/bash (their output is often file content; see jsonCompactPerTool).
// - error results: unchanged.
// - structuredContent is returned unchanged alongside modified content;
//   otherwise the host drops it. Null structured content is skipped because
//   the agent loop treats null as absent. This is not a redaction mechanism.
// - unchanged results: return undefined (no-op, byte-identical pass-through).
//
// Config comes from the JSON file named by SMART_DISPATCH_TOOL_FILTER_CONFIG
// (written by the parent into the dispatch temp dir), merged over embedded
// defaults below when the env var is absent. Unreadable or malformed config
// disables filtering instead of ignoring the parent's tool-specific settings.
// Keep these defaults in sync with resolveToolFilter() in ./config.ts.

import * as fs from "node:fs";

import { filterToolOutput, type ToolFilterOptions } from "./tool-filter.ts";

export const TOOL_FILTER_CHILD_ENV = "SMART_DISPATCH_CHILD";
export const TOOL_FILTER_CONFIG_ENV = "SMART_DISPATCH_TOOL_FILTER_CONFIG";

export interface ToolFilterExtensionConfig {
  enabled: boolean;
  jsonCompact: boolean;
  /** Per-tool jsonCompact override (unlisted tools follow `jsonCompact`). */
  jsonCompactPerTool: Record<string, boolean>;
  perTool: Record<string, boolean>;
}

export function defaultToolFilterExtensionConfig(): ToolFilterExtensionConfig {
  return {
    enabled: true,
    jsonCompact: true,
    // read/bash output is often file content: compacting it would make the
    // worker's view differ from the bytes on disk (breaks exact-match edits).
    jsonCompactPerTool: { read: false, bash: false },
    perTool: { read: true, bash: true, grep: true, ls: true, find: true, edit: false, write: false },
  };
}

const FLAG_FIELDS = ["enabled", "jsonCompact"] as const;
const BOOLEAN_MAP_FIELDS = ["perTool", "jsonCompactPerTool"] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Merge a (possibly partial/invalid) raw config object over the embedded defaults. Never throws. */
export function parseToolFilterExtensionConfig(raw: unknown): ToolFilterExtensionConfig {
  const cfg = defaultToolFilterExtensionConfig();
  if (!isRecord(raw)) return cfg;
  for (const field of FLAG_FIELDS) {
    if (typeof raw[field] === "boolean") cfg[field] = raw[field] as boolean;
  }
  for (const field of BOOLEAN_MAP_FIELDS) {
    const map = raw[field];
    if (!isRecord(map)) continue;
    for (const [k, v] of Object.entries(map)) {
      if (k !== "" && typeof v === "boolean") Object.defineProperty(cfg[field], k, { value: v, enumerable: true, writable: true, configurable: true });
    }
  }
  return cfg;
}

export function loadToolFilterExtensionConfig(env: Record<string, string | undefined> = process.env): ToolFilterExtensionConfig {
  const file = env[TOOL_FILTER_CONFIG_ENV];
  if (!file) return defaultToolFilterExtensionConfig();
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (isRecord(raw)) return parseToolFilterExtensionConfig(raw);
  } catch {
    // Fail closed when the parent-provided config cannot be read or parsed.
  }
  return { ...defaultToolFilterExtensionConfig(), enabled: false };
}

export function isToolFilterEnabledForTool(cfg: ToolFilterExtensionConfig, toolName: string): boolean {
  if (!cfg.enabled) return false;
  return Object.hasOwn(cfg.perTool, toolName) ? cfg.perTool[toolName] : true;
}

// Minimal structural shapes (Pi 1.5.2 host types: ToolResultEvent /
// ToolResultEventResult). Kept local so this file needs no Pi import.
export interface ToolResultEventLike {
  toolName: string;
  content: unknown;
  structuredContent?: unknown;
  isError?: boolean;
}

export interface ToolResultEventResultLike {
  content: unknown[];
  structuredContent?: unknown;
}

function filterOptionsFor(cfg: ToolFilterExtensionConfig, toolName: string, isError: boolean): ToolFilterOptions {
  const perTool = Object.hasOwn(cfg.jsonCompactPerTool, toolName) ? cfg.jsonCompactPerTool[toolName] : true;
  return { jsonCompact: !isError && cfg.jsonCompact && perTool };
}

export function handleToolResult(event: ToolResultEventLike, cfg: ToolFilterExtensionConfig): ToolResultEventResultLike | undefined {
  if (!isToolFilterEnabledForTool(cfg, event.toolName)) return undefined;
  if (event.structuredContent === null) return undefined;
  if (!Array.isArray(event.content)) return undefined;
  const opts = filterOptionsFor(cfg, event.toolName, event.isError === true);
  let anyChanged = false;
  const newContent: unknown[] = event.content.map((part) => {
    if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "text" || typeof (part as { text?: unknown }).text !== "string") {
      return part; // non-text parts (e.g. images) pass through untouched
    }
    const originalText = (part as { text: string }).text;
    const filtered = filterToolOutput(originalText, opts);
    if (!filtered.changed) return part;
    anyChanged = true;
    return { ...(part as Record<string, unknown>), text: filtered.text };
  });
  if (!anyChanged) return undefined;
  return event.structuredContent === undefined
    ? { content: newContent }
    : { content: newContent, structuredContent: event.structuredContent };
}

export type ToolFilterExtensionAPI = {
  on: (event: "tool_result", handler: (event: ToolResultEventLike) => ToolResultEventResultLike | undefined) => unknown;
};

export default function toolFilterExtension(pi: ToolFilterExtensionAPI): void {
  // Never fire in the parent: only register inside a dispatch child.
  if (process.env[TOOL_FILTER_CHILD_ENV] !== "1") return;
  const cfg = loadToolFilterExtensionConfig();
  pi.on("tool_result", (event) => handleToolResult(event, cfg));
}
