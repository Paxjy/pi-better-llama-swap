/**
 * Shared type guards for untrusted JSON. Pi-free, no I/O.
 *
 * `positiveNumber` is deliberately *not* shared: config input accepts
 * numeric strings (env/file values), payload input accepts numbers
 * only — coercing a payload string like `"256000"` into a context
 * value is exactly what the payload parsers must reject.
 */

export type RawRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Deduplicated non-empty strings, or `undefined` when none remain. */
export function uniqueStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const unique = [...new Set(value.filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  ))];
  return unique.length > 0 ? unique : undefined;
}