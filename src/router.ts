import type { ModelEntry, SmartDispatchConfig, ThinkingLevel } from "./config.ts";

export interface FlatOption {
  optId: string;
  modelRef: string;
  entry: ModelEntry;
}

export interface ResolvedModel {
  provider: string;
  id: string;
  thinkingLevel: ThinkingLevel;
}

export interface ModelRegistryLike {
  find(provider: string, modelId: string): unknown;
  getAll?(): readonly { provider: string; id: string }[];
  findOfType?(type: string, provider: string, modelId: string): unknown;
  classify?(model: unknown, context: unknown, options?: unknown): Promise<{
    stopReason?: string;
    answers?: Record<string, { type?: string; choice?: string; probabilities?: Record<string, number>; confidence?: number }>;
    errorMessage?: string;
    usage?: unknown;
  }>;
}

export interface RouteResult {
  model: ResolvedModel | null;
  entry?: ModelEntry;
  source: "classifier" | "default" | "parent" | "none";
  classifierChoice?: string;
  probabilities?: Record<string, number>;
  confidence?: number;
  classifierUsage?: unknown;
  notes: string[];
}

export const CLASSIFIER_TIMEOUT_MS = 15000;

export function flattenModels(models: Record<string, ModelEntry[]>): FlatOption[] {
  const options: FlatOption[] = [];
  let n = 0;
  for (const [modelRef, entries] of Object.entries(models)) {
    for (const entry of entries) {
      options.push({ optId: `opt${n++}`, modelRef, entry });
    }
  }
  return options;
}

export function splitRef(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i >= ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

export function resolveModelRef(ref: string, registry: ModelRegistryLike): { provider: string; id: string } | undefined {
  const parts = splitRef(ref);
  if (parts && registry.find(parts.provider, parts.id)) return parts;
  if (registry.getAll) {
    const hit = registry.getAll().find((m) => m.id === ref || `${m.provider}/${m.id}` === ref);
    if (hit) return { provider: hit.provider, id: hit.id };
  }
  return undefined;
}

export async function routeTask(opts: {
  config: SmartDispatchConfig;
  registry: ModelRegistryLike;
  task: string;
  parentModel?: ResolvedModel;
  signal?: AbortSignal;
  classifierTimeoutMs?: number;
}): Promise<RouteResult> {
  const notes: string[] = [];
  const options = flattenModels(opts.config.models);

  const decisionParts = splitRef(opts.config.decision);
  let classifier: unknown;
  if (decisionParts && opts.registry.findOfType && opts.registry.classify) {
    classifier = opts.registry.findOfType("classifier", decisionParts.provider, decisionParts.id);
  } else if (decisionParts) {
    notes.push(`classifier ${opts.config.decision}: registry has no classifier support`);
  }
  if (decisionParts && !classifier) notes.push(`classifier ${opts.config.decision} not in catalog`);

  if (classifier && opts.registry.classify && opts.signal?.aborted) {
    notes.push("classifier skipped: already aborted");
  } else if (classifier && opts.registry.classify) {
    const criteria: Record<string, string> = {};
    for (const o of options) criteria[o.optId] = o.entry.usage.join("; ");
    const state: Record<string, unknown> = { task: opts.task };
    const timeoutMs = opts.classifierTimeoutMs ?? CLASSIFIER_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error(`classifier timed out after ${timeoutMs}ms`)), { once: true });
    });
    try {
      const classifyPromise = (async () =>
        opts.registry.classify!(
          classifier,
          {
            state,
            questions: {
              route: {
                type: "choice",
                instructions: "Which option best describes the work requested in `task`?",
                criteria,
              },
            },
          },
          { signal: controller.signal },
        ))();
      classifyPromise.catch(() => {});
      const result = await Promise.race([classifyPromise, timeoutPromise]);
      timer && clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      const answer = result?.stopReason === "stop" ? result.answers?.route : undefined;
      if (answer?.type === "choice" && answer.probabilities) {
        const winner = Object.entries(answer.probabilities).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))[0];
        const chosen = options.find((o) => o.optId === winner?.[0]);
        if (chosen) {
          const resolved = resolveModelRef(chosen.modelRef, opts.registry);
          if (resolved) {
            return {
              model: { ...resolved, thinkingLevel: chosen.entry.reasoning },
              entry: chosen.entry,
              source: "classifier",
              classifierChoice: chosen.optId,
              probabilities: answer.probabilities,
              confidence: answer.confidence,
              classifierUsage: result.usage,
              notes,
            };
          }
          notes.push(`classifier winner ${chosen.modelRef} does not resolve in catalog`);
        } else {
          notes.push(`classifier returned unknown choice ${winner?.[0] ?? "(none)"}`);
        }
      } else {
        notes.push(`classifier ${result?.stopReason ?? "no answer"} (${result?.errorMessage ?? "no detail"})`);
      }
    } catch (e) {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      notes.push(`classifier failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (opts.config.default) {
    const resolved = resolveModelRef(opts.config.default.model, opts.registry);
    if (resolved) {
      const candidates: ModelEntry[] = [];
      for (const [ref, entries] of Object.entries(opts.config.models)) {
        const r = resolveModelRef(ref, opts.registry);
        if (r && r.provider === resolved.provider && r.id === resolved.id) candidates.push(...entries);
      }
      const matching = candidates.filter((e) => e.reasoning === opts.config.default!.reasoning);
      const entry = matching.length === 1 ? matching[0] : undefined;
      if (!entry) notes.push(`default ${opts.config.default.model}/${opts.config.default.reasoning}: no unambiguous entry (found ${matching.length} matching of ${candidates.length}); no entry directive attached`);
      return {
        model: { ...resolved, thinkingLevel: opts.config.default.reasoning },
        entry,
        source: "default",
        notes,
      };
    }
    notes.push(`default ${opts.config.default.model} does not resolve in catalog`);
  }

  if (opts.parentModel) {
    return { model: opts.parentModel, source: "parent", notes };
  }
  return { model: null, source: "none", notes };
}
