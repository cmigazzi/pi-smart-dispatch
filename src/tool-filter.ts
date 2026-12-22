// Pure worker-side tool-output filter. No caps, sampling, or summaries.
// Only insignificant JSON whitespace is removed. Terminal-looking bytes,
// carriage returns, blank lines, and repeated lines can be literal source or
// data, so they are never removed (the old ansi/crlf/blankLines/adjacentDedup
// options were no-ops and no longer exist here).

export interface ToolFilterOptions {
  jsonCompact?: boolean;
}

export interface ToolFilterResult {
  text: string;
  changed: boolean;
  /** Bytes saved before any caller-added marker. */
  savedBytes: number;
}

export interface ResolvedToolFilterOptions {
  jsonCompact: boolean;
}

export const DEFAULT_TOOL_FILTER_OPTIONS: ResolvedToolFilterOptions = {
  jsonCompact: true,
};

export function resolveToolFilterOptions(opts?: ToolFilterOptions | null): ResolvedToolFilterOptions {
  return { jsonCompact: opts?.jsonCompact ?? DEFAULT_TOOL_FILTER_OPTIONS.jsonCompact };
}

const encoder = new TextEncoder();

export function byteLength(text: string): number {
  return encoder.encode(text).length;
}

// Validate the whole document, but retain its original tokens rather than
// serializing parsed JS values: stringify can round numbers, collapse
// duplicate keys, reorder keys, or rewrite escape sequences.
function compactJson(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
  try {
    JSON.parse(text);
  } catch {
    return undefined;
  }
  let inString = false;
  let escaped = false;
  let compact = "";
  for (const char of trimmed) {
    if (inString) {
      compact += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      compact += char;
      inString = true;
    } else if (char !== " " && char !== "\t" && char !== "\r" && char !== "\n") {
      compact += char;
    }
  }
  if (byteLength(compact) >= byteLength(trimmed)) return undefined;
  return text.endsWith("\n") ? `${compact}\n` : compact;
}

export function filterToolOutput(text: string, opts?: ToolFilterOptions | null): ToolFilterResult {
  const o = resolveToolFilterOptions(opts);
  let out = text;
  if (o.jsonCompact) out = compactJson(out) ?? out;
  if (out === text) return { text, changed: false, savedBytes: 0 };
  return { text: out, changed: true, savedBytes: Math.max(0, byteLength(text) - byteLength(out)) };
}

