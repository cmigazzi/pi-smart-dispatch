import { THINKING_LEVELS, type SmartDispatchConfig, type ThinkingLevel } from "./config.ts";
import type { Action, Difficulty } from "./actions.ts";
import { configuredModelRefs, modelNames } from "./model-names.ts";

export interface ResolvedModel {
  provider: string;
  id: string;
}

export interface ModelRegistryLike {
  find(provider: string, modelId: string): unknown;
  getAll?(): readonly { provider: string; id: string }[];
}

export interface RouteResult {
  /** "config": table cell; "override": explicit model param; "pi-default": no flags, Pi picks. */
  source: "config" | "override" | "pi-default";
  model?: ResolvedModel;
  thinking?: ThinkingLevel;
  notes: string[];
  /** Set on a loud, terminal failure. No fallback is ever attempted. */
  error?: string;
}

export function splitRef(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i >= ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

export function resolveModelRef(ref: string, registry: ModelRegistryLike): ResolvedModel | undefined {
  const parts = splitRef(ref);
  if (parts && registry.find(parts.provider, parts.id)) return parts;
  if (registry.getAll) {
    const hit = registry.getAll().find((m) => m.id === ref || `${m.provider}/${m.id}` === ref);
    if (hit) return { provider: hit.provider, id: hit.id };
  }
  return undefined;
}

export type ForcedResolution =
  | { ok: true; model: ResolvedModel; modelRef: string; matched: string; notes: string[] }
  | { ok: false; error: string; notes: string[] };

/**
 * Resolve an explicit model request against the models used in
 * `config.actions`. Exact, case-insensitive name matching only (full ref,
 * bare id, last segment); unknown, ambiguous or unresolvable is an error.
 */
export function resolveForcedModel(config: SmartDispatchConfig, registry: ModelRegistryLike, requested: string): ForcedResolution {
  const clean = requested.trim();
  const lower = clean.toLowerCase();
  const fail = (error: string): ForcedResolution => ({ ok: false, error, notes: [] });

  if (clean === "") return fail("forced model request is empty");
  const refs = configuredModelRefs(config);
  if (refs.length === 0) {
    return fail(`no models configured in actions: cannot use model ${JSON.stringify(clean)} (omit \`model\` to use the Pi default model)`);
  }

  const hits: { modelRef: string; matched: string }[] = [];
  for (const modelRef of refs) {
    const names = modelNames(modelRef);
    if (names.includes(lower)) {
      hits.push({ modelRef, matched: lower === modelRef.toLowerCase() ? "full ref" : lower === names[1] ? "bare id" : "last segment" });
    }
  }
  if (hits.length === 0) return fail(`unknown model ${JSON.stringify(clean)} (known models: ${refs.join(", ")})`);
  // An exact full-ref match beats looser (bare id / last segment) matches of other refs.
  const exact = hits.filter((h) => h.matched === "full ref");
  const candidates = exact.length === 1 ? exact : hits;
  if (candidates.length > 1) return fail(`ambiguous model ${JSON.stringify(clean)} (matches: ${candidates.map((h) => h.modelRef).join(", ")})`);

  const { modelRef, matched } = candidates[0];
  const model = resolveModelRef(modelRef, registry);
  if (!model) return fail(`model ${JSON.stringify(clean)} matched ${JSON.stringify(modelRef)} but it does not resolve in the catalog`);
  return { ok: true, model, modelRef, matched, notes: [`model ${JSON.stringify(clean)} matched ${JSON.stringify(modelRef)} via ${matched}`] };
}

/**
 * Synchronous table lookup `config.actions[action][difficulty]`.
 * An explicit `model` override wins (thinking only from `reasoning`).
 * A missing cell yields source "pi-default" (no model/thinking flags).
 * A cell whose model does not resolve is a loud error.
 */
export function resolveRoute(
  config: SmartDispatchConfig,
  registry: ModelRegistryLike,
  opts: { action: Action; difficulty: Difficulty; model?: string; reasoning?: string },
): RouteResult {
  const notes: string[] = [];
  const reasoning = opts.reasoning?.trim().toLowerCase() || undefined;

  if (opts.model !== undefined && opts.model.trim() !== "") {
    const forced = resolveForcedModel(config, registry, opts.model);
    if (!forced.ok) return { source: "override", notes: [...forced.notes, forced.error], error: forced.error };
    if (reasoning !== undefined && !THINKING_LEVELS.includes(reasoning)) {
      const error = `invalid reasoning ${JSON.stringify(reasoning)} for model ${JSON.stringify(opts.model.trim())} (valid: ${THINKING_LEVELS.join("|")})`;
      return { source: "override", notes: [error], error };
    }
    return { source: "override", model: forced.model, thinking: reasoning as ThinkingLevel | undefined, notes: forced.notes };
  }

  if (reasoning !== undefined) notes.push(`reasoning ${JSON.stringify(reasoning)} ignored: no model override (reasoning only applies with \`model\`)`);

  const cell = config.actions?.[opts.action]?.[opts.difficulty];
  if (!cell) {
    notes.push(`no config for ${opts.action}/${opts.difficulty} → Pi default model`);
    return { source: "pi-default", notes };
  }

  const model = resolveModelRef(cell.model, registry);
  if (!model) {
    const error = `actions.${opts.action}.${opts.difficulty}.model ${JSON.stringify(cell.model)} does not resolve in the model catalog`;
    return { source: "config", notes: [...notes, error], error };
  }
  return { source: "config", model, thinking: cell.reasoning, notes };
}
