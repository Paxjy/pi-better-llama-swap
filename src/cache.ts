/**
 * Persistent last-good catalog cache.
 *
 * Pi-free: stores the last-good raw catalog (live entries plus retained
 * enriched entries for bare responses), per instance baseUrl, in an
 * extension-owned JSON
 * file in the agent dir. Restoring re-maps entries through `toPiModels`
 * (see `src/register.ts`), so `exclude` and fallback changes still apply.
 * No secrets are stored: raw entries never carry an apiKey.
 *
 * Safety rules, mirroring the rest of the extension:
 *  - Reads are defensive: missing, corrupt, wrong-version, or malformed
 *    files are treated as "no cache", never a throw.
 *  - Writes are atomic (temp file + rename) and best-effort: a failed
 *    write must never break a refresh.
 *  - A write only ever replaces the entry for its own baseUrl; other
 *    providers' snapshots survive.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseModelEntry } from "./discover.ts";
import { isEnrichedEntry } from "./models.ts";
import { isEnrichedRadianceEntry, parseRadianceEntry, type RadianceModelEntry } from "./radiance.ts";
import type { LlamaSwapModelEntry } from "./types.ts";
import { isRecord, type RawRecord } from "./guards.ts";

export const CACHE_VERSION = 1;

/** One instance's last successful discovery, as persisted. */
export interface CacheSnapshot {
  /** Unix timestamp (ms) of the discovery that produced `entries`. */
  discoveredAt: number;
  /** Raw validated last-good catalog entries. */
  entries: LlamaSwapModelEntry[];
}

/** One Radiance instance's last successful discovery, as persisted. */
export interface RadianceCacheSnapshot {
  discoveredAt: number;
  entries: RadianceModelEntry[];
}

interface CacheFileData {
  version: number;
  providers: Record<string, CacheSnapshot>;
  /** Radiance snapshots, keyed by baseUrl; absent in pre-Radiance files. */
  radianceProviders?: Record<string, RadianceCacheSnapshot>;
}

function snapshotTimestamp(raw: RawRecord): number | null {
  return typeof raw.discoveredAt === "number" && Number.isFinite(raw.discoveredAt) && raw.discoveredAt > 0
    ? raw.discoveredAt
    : null;
}

function validateSnapshot(raw: unknown): CacheSnapshot | null {
  if (!isRecord(raw)) return null;
  const discoveredAt = snapshotTimestamp(raw);
  if (discoveredAt === null) return null;
  if (!Array.isArray(raw.entries)) return null;
  const entries = raw.entries
    .map((entry) => parseModelEntry(entry))
    .filter((entry): entry is LlamaSwapModelEntry => entry !== null);
  return { discoveredAt, entries };
}

/**
 * Keep the last known enriched entry when a live entry for the same ID is
 * bare. Live enriched entries always win; new bare entries remain bare so
 * their normal fallbacks and load offers still apply. Duplicate IDs retain
 * the existing first-occurrence behavior used by `toPiModels`.
 */
export function mergeBareEntriesWithSnapshot(
  entries: readonly LlamaSwapModelEntry[],
  snapshot: CacheSnapshot | null,
): LlamaSwapModelEntry[] {
  if (!snapshot) return [...entries];
  const cachedById = new Map<string, LlamaSwapModelEntry>();
  for (const entry of snapshot.entries) {
    if (!cachedById.has(entry.id)) cachedById.set(entry.id, entry);
  }
  const seen = new Set<string>();
  return entries.map((entry) => {
    if (seen.has(entry.id)) return entry;
    seen.add(entry.id);
    if (isEnrichedEntry(entry)) return entry;
    const cached = cachedById.get(entry.id);
    return cached && isEnrichedEntry(cached) ? cached : entry;
  });
}

function readCacheFile(cacheFile: string): CacheFileData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(cacheFile, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.version !== CACHE_VERSION || !isRecord(parsed.providers)) {
    return null;
  }
  if (parsed.radianceProviders !== undefined && !isRecord(parsed.radianceProviders)) {
    return null;
  }
  return parsed as unknown as CacheFileData;
}

function validateRadianceSnapshot(raw: unknown): RadianceCacheSnapshot | null {
  if (!isRecord(raw)) return null;
  const discoveredAt = snapshotTimestamp(raw);
  if (discoveredAt === null) return null;
  if (!Array.isArray(raw.entries)) return null;
  const entries = raw.entries
    .map((entry) => parseRadianceEntry(entry))
    .filter((entry): entry is RadianceModelEntry => entry !== null);
  return { discoveredAt, entries };
}

/**
 * Keep the last known capabilities when a live Radiance entry for the
 * same ID is bare (no `capabilities`). Live entries always win on
 * `max_model_len`/`state`; new bare entries stay bare. Duplicate IDs
 * retain first-occurrence behavior used by `toRadiancePiModels`.
 */
export function mergeBareRadianceEntriesWithSnapshot(
  entries: readonly RadianceModelEntry[],
  snapshot: RadianceCacheSnapshot | null,
): RadianceModelEntry[] {
  if (!snapshot) return [...entries];
  const cachedById = new Map<string, RadianceModelEntry>();
  for (const entry of snapshot.entries) {
    if (!cachedById.has(entry.id)) cachedById.set(entry.id, entry);
  }
  const seen = new Set<string>();
  return entries.map((entry) => {
    if (seen.has(entry.id)) return entry;
    seen.add(entry.id);
    if (isEnrichedRadianceEntry(entry)) return entry;
    const cached = cachedById.get(entry.id);
    return cached && isEnrichedRadianceEntry(cached)
      ? { ...entry, capabilities: cached.capabilities }
      : entry;
  });
}

type CacheSection = string;

function loadSnapshot<S>(
  cacheFile: string,
  baseUrl: string,
  section: CacheSection,
  validate: (raw: unknown) => S | null,
): S | null {
  const data = readCacheFile(cacheFile);
  const map = section === "providers"
    ? data?.providers
    : section === "radianceProviders"
      ? data?.radianceProviders
      : undefined;
  if (!map) return null;
  const raw = map[baseUrl];
  return raw === undefined ? null : validate(raw);
}

function saveSnapshot<S extends CacheSnapshot | RadianceCacheSnapshot>(
  cacheFile: string,
  baseUrl: string,
  section: CacheSection,
  snapshot: S,
): boolean {
  try {
    const data: CacheFileData = readCacheFile(cacheFile) ?? { version: CACHE_VERSION, providers: {} };
    data.version = CACHE_VERSION;
    if (section === "providers") {
      data.providers = { ...data.providers, [baseUrl]: snapshot as CacheSnapshot };
    } else if (section === "radianceProviders") {
      data.radianceProviders = { ...(data.radianceProviders ?? {}), [baseUrl]: snapshot as RadianceCacheSnapshot };
    } else {
      return false;
    }
    const dir = dirname(cacheFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${cacheFile}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmp, cacheFile);
    return true;
  } catch {
    return false;
  }
}

/**
 * Load the persisted snapshot for one baseUrl, or null when there is none
 * (no file, corrupt file, wrong version, unknown baseUrl). Never throws.
 */
export function loadCacheSnapshot(cacheFile: string, baseUrl: string): CacheSnapshot | null {
  return loadSnapshot(cacheFile, baseUrl, "providers", validateSnapshot);
}

/** Persist one baseUrl's snapshot, preserving other providers' entries.
 * Atomic and best-effort: returns false instead of throwing on any I/O
 * failure so a refresh is never broken by a cache write. */
export function saveCacheSnapshot(
  cacheFile: string,
  baseUrl: string,
  entries: readonly LlamaSwapModelEntry[],
  discoveredAt: number,
): boolean {
  return saveSnapshot(cacheFile, baseUrl, "providers", { discoveredAt, entries: [...entries] });
}

/** Load the persisted Radiance snapshot for one baseUrl, or null. Never throws. */
export function loadRadianceCacheSnapshot(
  cacheFile: string,
  baseUrl: string,
): RadianceCacheSnapshot | null {
  return loadSnapshot(cacheFile, baseUrl, "radianceProviders", validateRadianceSnapshot);
}

/** Persist one Radiance baseUrl's snapshot, preserving every other
 * provider's (llama-swap and Radiance) snapshot. Atomic, best-effort. */
export function saveRadianceCacheSnapshot(
  cacheFile: string,
  baseUrl: string,
  entries: readonly RadianceModelEntry[],
  discoveredAt: number,
): boolean {
  return saveSnapshot(cacheFile, baseUrl, "radianceProviders", { discoveredAt, entries: [...entries] });
}
