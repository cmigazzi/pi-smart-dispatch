/**
 * Opt-in launch timing. Enabled only by `SMART_DISPATCH_TIMING=1`; disabled
 * instances are no-ops, so default behaviour and output are unchanged.
 * Marks use a monotonic clock (`performance.now()`), never `Date`.
 */

export const TIMING_ENV = "SMART_DISPATCH_TIMING";

export interface TimingPhase {
  label: string;
  from: string;
  to: string;
  /** Appended after the duration, e.g. `(cached)`. */
  note?: string;
}

export interface Timing {
  readonly enabled: boolean;
  /** Record `name` once; later marks of the same name are ignored. */
  mark(name: string): void;
  has(name: string): boolean;
  /** Milliseconds between two marks, or undefined if either is missing. */
  between(from: string, to: string): number | undefined;
  /** `Timing: label=1.2s ... ` for phases whose marks both exist; "" when disabled or nothing measured. */
  summary(phases: readonly TimingPhase[]): string;
}

export function timingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[TIMING_ENV] === "1";
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}

const NOOP_TIMING: Timing = {
  enabled: false,
  mark() {},
  has: () => false,
  between: () => undefined,
  summary: () => "",
};

export function createTiming(opts: { enabled?: boolean; now?: () => number } = {}): Timing {
  if (!(opts.enabled ?? timingEnabled())) return NOOP_TIMING;
  const now = opts.now ?? (() => performance.now());
  const marks = new Map<string, number>();
  const between = (from: string, to: string) => {
    const a = marks.get(from);
    const b = marks.get(to);
    return a === undefined || b === undefined ? undefined : b - a;
  };
  return {
    enabled: true,
    mark(name) {
      if (!marks.has(name)) marks.set(name, now());
    },
    has: (name) => marks.has(name),
    between,
    summary(phases) {
      const parts: string[] = [];
      for (const p of phases) {
        const ms = between(p.from, p.to);
        if (ms !== undefined) parts.push(`${p.label}=${formatDuration(ms)}${p.note ? ` ${p.note}` : ""}`);
      }
      return parts.length > 0 ? `Timing: ${parts.join(" ")}` : "";
    },
  };
}
