import type { SmartDispatchConfig } from "./config.ts";

/**
 * Matchable names of a model key (all lowercase, in this order): the full
 * ref, the bare id (after the first `/`), the last `/`-segment. Duplicates
 * are collapsed, so `names[1]` is the bare id whenever the ref contains a `/`.
 */
export function modelNames(modelRef: string): string[] {
  const names = new Set<string>([modelRef.toLowerCase()]);
  const first = modelRef.indexOf("/");
  const last = modelRef.lastIndexOf("/");
  if (first >= 0) names.add(modelRef.slice(first + 1).toLowerCase());
  if (last >= 0) names.add(modelRef.slice(last + 1).toLowerCase());
  return [...names];
}

/** Unique model refs used by `config.actions` cells, in config order. */
export function configuredModelRefs(config: Pick<SmartDispatchConfig, "actions">): string[] {
  const refs = new Set<string>();
  for (const cells of Object.values(config.actions ?? {})) {
    for (const cell of Object.values(cells ?? {})) {
      if (cell?.model) refs.add(cell.model);
    }
  }
  return [...refs];
}
