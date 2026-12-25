/**
 * Shared finalize pipeline for discovery results: exclude regex,
 * first-occurrence dedup, per-entry mapping, deterministic sort by id.
 * Kind-agnostic — each kind supplies only its per-entry mapper.
 */

import type { PiModelConfig } from "./types.ts";

/** Shared finalize pipeline: exclude regex, first-occurrence dedup,
 * per-entry mapping, deterministic sort by id. Kinds supply only the
 * per-entry mapper; the pipeline itself is kind-agnostic. */
export function finalizePiModels<E extends { id: string }>(
  entries: readonly E[],
  excludePattern: string,
  mapOne: (entry: E) => PiModelConfig,
): PiModelConfig[] {
  let exclude: RegExp | undefined;
  if (excludePattern) {
    try {
      exclude = new RegExp(excludePattern, "i");
    } catch {
      exclude = undefined;
    }
  }
  const seen = new Set<string>();
  return entries
    .filter((entry) => !exclude || !exclude.test(entry.id))
    .filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    })
    .map(mapOne)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

