/**
 * Shared thinking-level map construction, parameterized by the kind's
 * verified `off` behavior. Effort *extraction* stays per kind; only the
 * level→provider-word mapping is shared.
 *
 * Identity only: pi level `low` → provider `"low"`, etc. `xhigh`/`max`
 * are opt-in — included only when the server reports them. `off` maps
 * to the kind's verified disabling value (`offDisableValue`) when the
 * server reports `offWord`; otherwise it is `null` (hidden), never a
 * guess. A kind whose disabling value has not been verified live
 * passes `offDisableValue: null` and keeps `off` hidden.
 */

import { PI_THINKING_LEVELS, type PiThinkingLevel } from "./types.ts";

export interface ThinkingMapOptions {
  /** Server word that disables thinking, e.g. `"none"`; null when
   * unverified for this kind. */
  offWord: string | null;
  /** Provider value sent for pi level `off` when `offWord` is reported. */
  offDisableValue: string | null;
  /** Require a non-`off` level (or `offWord`) to build a map at all.
   * llama-swap accepts an all-null map for `["off"]` alone; Radiance
   * returns undefined instead. */
  requireNonOffLevel: boolean;
}

function isPiThinkingLevel(word: string): word is PiThinkingLevel {
  return (PI_THINKING_LEVELS as readonly string[]).includes(word);
}

export function buildThinkingLevelMapFromEfforts(
  efforts: readonly string[],
  options: ThinkingMapOptions,
): Partial<Record<PiThinkingLevel, string | null>> | undefined {
  const supported = new Set(efforts.filter(isPiThinkingLevel));
  const recognized = options.requireNonOffLevel
    ? (options.offWord !== null && efforts.includes(options.offWord)) ||
      PI_THINKING_LEVELS.some((level) => level !== "off" && supported.has(level))
    : supported.size > 0;
  if (!recognized) return undefined;

  const map: Partial<Record<PiThinkingLevel, string | null>> = {};
  for (const level of PI_THINKING_LEVELS) {
    if (level === "off") {
      map[level] =
        options.offWord !== null && options.offDisableValue !== null && efforts.includes(options.offWord)
          ? options.offDisableValue
          : null;
    } else if (supported.has(level)) {
      map[level] = level;
    } else if (level === "xhigh" || level === "max") {
      // Opt-in levels stay omitted when unsupported.
    } else {
      map[level] = null;
    }
  }
  return map;
}