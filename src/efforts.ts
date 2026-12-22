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
 *  - `off` is mapped to a disabling value only when
 *    `capabilities.thinking.types.disabled.supported === true` AND the
 *    disabling word has been verified live against llama-server. Until
 *    verified, set `off: null` rather than guess.
 */

import {
  PI_THINKING_LEVELS,
  type LlamaSwapModelEntry,
  type PiThinkingLevel,
} from "./types.ts";

/** Provider effort words exactly as the server reported them, deduplicated. */
export interface EffortSet {
  /** e.g. `["low", "medium", "high", "xhigh"]`. */
  supported: string[];
  /** Whether the server reports thinking can be disabled. */
  thinkingDisableable: boolean;
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniqueStrings(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const words = value.filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  );
  const unique = [...new Set(words)];
  return unique.length > 0 ? unique : null;
}

function recordField(value: unknown, key: string): RawRecord | null {
  if (!isRecord(value)) return null;
  const field = value[key];
  return isRecord(field) ? field : null;
}

function thinkingDisableable(entry: LlamaSwapModelEntry): boolean {
  const capabilities = recordField(entry, "capabilities");
  const thinking = recordField(capabilities, "thinking");
  const types = recordField(thinking, "types");
  const disabled = recordField(types, "disabled");
  return disabled?.supported === true;
}

function fromReasoning(entry: LlamaSwapModelEntry): string[] | null {
  const reasoning = recordField(entry, "reasoning");
  return uniqueStrings(reasoning?.supported_efforts);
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
  return uniqueStrings(reasoning.efforts);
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

function isPiThinkingLevel(value: string): value is PiThinkingLevel {
  return (PI_THINKING_LEVELS as readonly string[]).includes(value);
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
  return { supported, thinkingDisableable: thinkingDisableable(entry) };
}

/**
 * Build a pi `thinkingLevelMap` from an extracted EffortSet.
 * Returns undefined when there is nothing recognizable to map.
 */
export function buildThinkingLevelMap(
  efforts: EffortSet,
): Partial<Record<PiThinkingLevel, string | null>> | undefined {
  const supported = new Set(
    efforts.supported.filter((word): word is PiThinkingLevel => isPiThinkingLevel(word)),
  );
  if (supported.size === 0) return undefined;

  const map: Partial<Record<PiThinkingLevel, string | null>> = {};
  for (const level of PI_THINKING_LEVELS) {
    if (supported.has(level)) {
      map[level] = level;
    } else if (level === "xhigh" || level === "max") {
      // Opt-in levels stay omitted when unsupported.
    } else {
      map[level] = null;
    }
  }
  return map;
}
