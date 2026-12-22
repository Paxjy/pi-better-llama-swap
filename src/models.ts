/**
 * Raw llama-swap entry → pi-ai `Model` definition.
 *
 * Pure function. This is the only place that knows how pi-ai Model fields are
 * populated from llama-swap metadata:
 *  - id:        `entry.id`
 *  - name:      `entry.id` (keep searchable; no invented display names)
 *  - contextWindow: `context_length ?? context_window ?? meta.n_ctx ?? fallback`
 *  - input:     `architecture.input_modalities` filtered to "text" | "image",
 *               default `["text"]`
 *  - cost:      all zeros (local inference)
 *  - reasoning / thinkingLevelMap: via `src/efforts.ts`
 *  - maxTokens: configured fallback (server reports no output limit)
 *  - compat:    only after live verification (see AGENTS.md); none by default.
 *
 * Deterministic: callers sort by `id` so `/model` does not reshuffle.
 */

import { buildThinkingLevelMap, extractEfforts } from "./efforts.ts";
import type { LlamaSwapModelEntry, PiThinkingLevel } from "./types.ts";

/**
 * Structural mirror of pi's `ProviderChatModelConfig` (the element type
 * `refreshModels` returns). Pi fills `api`, `provider`, and `baseUrl` from
 * the registration, so they are deliberately absent here. See AGENTS.md
 * "Pi API decisions".
 */
export interface PiModelConfig {
  id: string;
  name: string;
  input: Array<"text" | "image">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<PiThinkingLevel, string | null>>;
  contextWindow: number;
  maxTokens: number;
}

export interface ToPiModelOptions {
  contextWindowFallback: number;
  maxTokensFallback: number;
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  return undefined;
}

function contextWindowFor(entry: LlamaSwapModelEntry, options: ToPiModelOptions): number {
  const meta = isRecord(entry.meta) ? entry.meta : null;
  return (
    positiveNumber(entry.context_length) ??
    positiveNumber(entry.context_window) ??
    positiveNumber(meta?.n_ctx) ??
    positiveNumber(options.contextWindowFallback) ??
    128_000
  );
}

function inputFor(entry: LlamaSwapModelEntry): Array<"text" | "image"> {
  const architecture = isRecord(entry.architecture) ? entry.architecture : null;
  const modalities = architecture?.input_modalities;
  if (!Array.isArray(modalities)) return ["text"];
  const input = modalities.filter(
    (modality): modality is "text" | "image" => modality === "text" || modality === "image",
  );
  const unique = [...new Set(input)];
  return unique.length > 0 ? unique : ["text"];
}

function thinkingSupported(entry: LlamaSwapModelEntry): boolean {
  const capabilities = isRecord(entry.capabilities) ? entry.capabilities : null;
  const thinking = capabilities && isRecord(capabilities.thinking) ? capabilities.thinking : null;
  return thinking?.supported === true;
}

/**
 * Whether llama-swap has reported usable context or reasoning metadata
 * for an entry: a positive context size, usable effort data, or explicit
 * thinking support. Empty objects/arrays and zero context values do not
 * count — they carry no information the extension can use.
 *
 * Purely shape-based and engine-independent: a never-loaded model reports
 * only `id`, `meta.llamaswap.type`, and `status`; an enriched one carries
 * at least one of the fields below. Upstreams that never autodetect
 * (e.g. Strata) stay bare even after loading — callers use this to tell
 * "loaded but still no data" apart from "loaded and enriched" without
 * guessing which engine is behind the model.
 */
export function isEnrichedEntry(entry: LlamaSwapModelEntry): boolean {
  const meta = isRecord(entry.meta) ? entry.meta : null;
  return (
    positiveNumber(entry.context_length) !== undefined ||
    positiveNumber(entry.context_window) !== undefined ||
    positiveNumber(meta?.n_ctx) !== undefined ||
    extractEfforts(entry) !== null ||
    thinkingSupported(entry)
  );
}

/**
 * Convert one validated llama-swap entry into a pi-ai Model.
 */
export function toPiModel(
  entry: LlamaSwapModelEntry,
  options: ToPiModelOptions,
): PiModelConfig {
  const efforts = extractEfforts(entry);
  const thinkingLevelMap = efforts ? buildThinkingLevelMap(efforts) : undefined;
  return {
    id: entry.id,
    name: entry.id,
    input: inputFor(entry),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Reasoning only when there is something to offer: a built map (at
    // least one pi level) or explicit thinking support. Effort data with
    // no pi levels (e.g. only "auto") must not turn reasoning on with
    // no thinkingLevelMap for /thinking to use.
    reasoning: thinkingLevelMap !== undefined || thinkingSupported(entry),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    contextWindow: contextWindowFor(entry, options),
    maxTokens: positiveNumber(options.maxTokensFallback) ?? 32_768,
  };
}

/**
 * Convert a whole discovery result, applying the exclude regex and sorting
 * deterministically by `id`.
 */
export function toPiModels(
  entries: LlamaSwapModelEntry[],
  options: ToPiModelOptions & { excludePattern: string },
): PiModelConfig[] {
  let exclude: RegExp | undefined;
  if (options.excludePattern) {
    try {
      exclude = new RegExp(options.excludePattern, "i");
    } catch {
      exclude = undefined;
    }
  }
  // A duplicate id (should not happen from a well-behaved server) keeps
  // only its first occurrence, so /model never shows the same model twice.
  const seen = new Set<string>();
  return entries
    .filter((entry) => !exclude || !exclude.test(entry.id))
    .filter((entry) => {
      if (seen.has(entry.id)) return false;
      seen.add(entry.id);
      return true;
    })
    .map((entry) => toPiModel(entry, options))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
