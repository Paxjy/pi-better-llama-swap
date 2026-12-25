/**
 * Reasoning-effort extraction and `thinkingLevelMap` construction.
 *
 * The heart of this extension. Pure functions — no I/O, no pi imports.
 *
 * Extraction priority (docs/how-it-works.md):
 *   1. `reasoning.supported_efforts`
 *   2. `capabilities.effort` keys with `supported === true`
 *      (ignore the boolean summary key `supported`)
 *   3. `meta.llamaswap.reasoning.efforts`
 *   4. `reasoning_options[type === "effort"].values`
 *
 * Mapping invariants:
 *  - Identity only: pi level `low` → provider `"low"`, etc. Never alias
 *    (`high → xhigh` etc.) — aliasing is a `models.json` override concern.
 *  - For pi 1.10.0, unsupported `off`/`minimal`/`low`/`medium`/`high`
 *    entries are set to `null` so pi hides them. Omitted `xhigh`/`max`
 *    entries are not offered.
 *  - `xhigh` / `max` are opt-in: included only when the server reports them.
 *  - No effort data at all → `reasoning: false`, no map (see `toPiModel`).
 *  - `off` is always `null`: no disabling value has been verified live
 *    against llama-server, so never guess one — not even when the server
 *    reports "off" or `capabilities.thinking.types.disabled.supported`.
 */

import type { LlamaSwapModelEntry, PiThinkingLevel } from "./types.ts";
import { buildThinkingLevelMapFromEfforts } from "./thinking.ts";
import { isRecord, uniqueStrings, type RawRecord } from "./guards.ts";

/** Provider effort words exactly as the server reported them, deduplicated. */
export interface EffortSet {
  /** e.g. `["low", "medium", "high", "xhigh"]`. */
  supported: string[];
}

function recordField(value: unknown, key: string): RawRecord | null {
  if (!isRecord(value)) return null;
  const field = value[key];
  return isRecord(field) ? field : null;
}

function fromReasoning(entry: LlamaSwapModelEntry): string[] | null {
  const reasoning = recordField(entry, "reasoning");
  return uniqueStrings(reasoning?.supported_efforts) ?? null;
}

function fromCapabilities(entry: LlamaSwapModelEntry): string[] | null {
  const capabilities = recordField(entry, "capabilities");
  const effort = recordField(capabilities, "effort");
  if (!effort) return null;
  const words: string[] = [];
  for (const [key, value] of Object.entries(effort)) {
    if (key === "supported") continue;
    if (isRecord(value) && value.supported === true) words.push(key);
  }
  const unique = [...new Set(words)];
  return unique.length > 0 ? unique : null;
}

function fromMeta(entry: LlamaSwapModelEntry): string[] | null {
  const meta = recordField(entry, "meta");
  const llamaswap = recordField(meta, "llamaswap");
  const reasoning = recordField(llamaswap, "reasoning");
  if (!reasoning || reasoning.supported === false) return null;
  return uniqueStrings(reasoning.efforts) ?? null;
}

function fromReasoningOptions(entry: LlamaSwapModelEntry): string[] | null {
  if (!Array.isArray(entry.reasoning_options)) return null;
  const words: string[] = [];
  for (const option of entry.reasoning_options) {
    if (!isRecord(option) || option.type !== "effort") continue;
    const values = uniqueStrings(option.values);
    if (values) words.push(...values);
  }
  const unique = [...new Set(words)];
  return unique.length > 0 ? unique : null;
}

/**
 * Extract the supported effort words for one model entry.
 * Returns null when the server reports no usable effort information.
 */
export function extractEfforts(entry: LlamaSwapModelEntry): EffortSet | null {
  const supported =
    fromReasoning(entry) ??
    fromCapabilities(entry) ??
    fromMeta(entry) ??
    fromReasoningOptions(entry);
  if (!supported) return null;
  return { supported };
}

/**
 * Build a pi `thinkingLevelMap` from an extracted EffortSet.
 * Returns undefined when there is nothing recognizable to map. The
 * disabling value for `off` is unverified against llama-server, so
 * `off` stays `null` (hidden) even when the server reports it.
 */
export function buildThinkingLevelMap(
  efforts: EffortSet,
): Partial<Record<PiThinkingLevel, string | null>> | undefined {
  return buildThinkingLevelMapFromEfforts(efforts.supported, {
    offWord: null,
    offDisableValue: null,
    requireNonOffLevel: false,
  });
}
