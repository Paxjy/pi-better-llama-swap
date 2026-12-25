/**
 * Radiance discovery: `GET {baseUrl}/v1/models` → pi model definitions.
 *
 * This is deliberately separate from the llama-swap parsers in
 * `src/discover.ts`, `src/efforts.ts`, and `src/models.ts`. Radiance
 * shares the consent-gated enrichment sequencing (admin load →
 * refresh → admin unload) but has its own parser, no approval hold,
 * and capabilities-only cache fill. It does keep a last-good disk
 * cache like llama-swap (see
 * `src/cache.ts`): a cold response that omits `capabilities` reuses the
 * cached capabilities for the same ID, but discovery never loads the
 * model to fill them. Discovery is read-only: only one GET is ever
 * issued.
 */

import { finalizePiModels } from "./finalize.ts";
import type { PiModelConfig } from "./types.ts";
import type { PiThinkingLevel } from "./types.ts";
import { buildThinkingLevelMapFromEfforts } from "./thinking.ts";
import { fetchModelsEnvelope } from "./http.ts";
import { PROVIDER_KINDS } from "./providers.ts";
import { isRecord, uniqueStrings } from "./guards.ts";

/** Raw Radiance entry, normalized to only the fields this extension uses. */
export interface RadianceModelEntry {
  id: string;
  max_model_len?: number;
  capabilities?: {
    chat?: boolean;
    tools?: boolean;
    reasoning?: boolean;
    image?: boolean;
    video?: boolean;
    audio?: boolean;
    reasoning_efforts?: string[];
  };
  state?: string;
}

export interface RadianceDiscoverOptions {
  baseUrl: string;
  /** Optional bearer credential for authenticated discovery; never logged. */
  apiKey?: string;
  /** Caller-owned abort signal (e.g. `context.signal` from refreshModels). */
  signal?: AbortSignal;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Optional diagnostic logger; never receives secrets or payloads. */
  log?: (message: string) => void;
}

/** Detailed Radiance discovery result, mirroring `DiscoveryResult`. */
export interface RadianceDiscoveryResult {
  entries: RadianceModelEntry[];
  /** Generic, non-secret error summary, or null on success. */
  error: string | null;
  /** True only when the *caller* signal aborted the request. */
  aborted: boolean;
}

export interface RadianceToPiModelOptions {
  contextWindowFallback: number;
  maxTokensFallback: number;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function booleanField(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** Fetch and parse the Radiance catalog. Never throws for HTTP/network/parse failures. */
export async function discoverRadianceModelsDetailed(
  options: RadianceDiscoverOptions,
): Promise<RadianceDiscoveryResult> {
  const result = await fetchModelsEnvelope({
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    auth: PROVIDER_KINDS.radiance.discoverAuth,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    log: options.log,
  });
  if (result.error) return { entries: [], error: result.error, aborted: result.aborted };
  return {
    entries: result.rows
      .map((raw) => parseRadianceEntry(raw))
      .filter((entry): entry is RadianceModelEntry => entry !== null),
    error: null,
    aborted: false,
  };
}

/** Validate one raw JSON value as a RadianceModelEntry, rebuilding
 * only the fields this extension uses. Returns null for malformed
 * entries (missing/empty `id`). */
export function parseRadianceEntry(raw: unknown): RadianceModelEntry | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim() === "") {
    return null;
  }
  const rawCapabilities = isRecord(raw.capabilities) ? raw.capabilities : undefined;
  const capabilities = rawCapabilities
    ? {
        chat: booleanField(rawCapabilities.chat),
        tools: booleanField(rawCapabilities.tools),
        reasoning: booleanField(rawCapabilities.reasoning),
        image: booleanField(rawCapabilities.image),
        video: booleanField(rawCapabilities.video),
        audio: booleanField(rawCapabilities.audio),
        reasoning_efforts: uniqueStrings(rawCapabilities.reasoning_efforts),
      }
    : undefined;
  const entry: RadianceModelEntry = { id: raw.id };
  const maxModelLen = positiveNumber(raw.max_model_len);
  if (maxModelLen !== undefined) entry.max_model_len = maxModelLen;
  // Only assign capabilities when at least one field is defined: an
  // empty or unknown-only capabilities object is still bare.
  if (capabilities && Object.values(capabilities).some((value) => value !== undefined)) {
    entry.capabilities = capabilities;
  }
  if (typeof raw.state === "string" && raw.state.trim() !== "") entry.state = raw.state;
  return entry;
}

/** True when a Radiance entry carries capability data. A cold entry
 * (no `capabilities`) is "bare": its capabilities may be filled from
 * the last-good cache, but its live `max_model_len` always wins. */
export function isEnrichedRadianceEntry(entry: RadianceModelEntry): boolean {
  return entry.capabilities !== undefined;
}

/** Fetch the Radiance catalog, returning `[]` on any failure. */
export async function discoverRadianceModels(
  options: RadianceDiscoverOptions,
): Promise<RadianceModelEntry[]> {
  return (await discoverRadianceModelsDetailed(options)).entries;
}

function contextWindowFor(entry: RadianceModelEntry, options: RadianceToPiModelOptions): number {
  return positiveNumber(entry.max_model_len) ??
    positiveNumber(options.contextWindowFallback) ??
    128_000;
}

function inputFor(entry: RadianceModelEntry): Array<"text" | "image"> {
  // Pi model input only supports text and image. Radiance video/audio
  // capabilities are preserved in the raw entry but are not representable here.
  return entry.capabilities?.image === true ? ["text", "image"] : ["text"];
}

function buildRadianceThinkingLevelMap(
  efforts: readonly string[],
): Partial<Record<PiThinkingLevel, string | null>> | undefined {
  // "none" was verified live against Radiance as the disabling value.
  return buildThinkingLevelMapFromEfforts(efforts, {
    offWord: "none",
    offDisableValue: "none",
    requireNonOffLevel: true,
  });
}

/** Convert one validated Radiance entry into a pi model definition. */
export function toRadiancePiModel(
  entry: RadianceModelEntry,
  options: RadianceToPiModelOptions,
): PiModelConfig {
  const thinkingLevelMap = buildRadianceThinkingLevelMap(entry.capabilities?.reasoning_efforts ?? []);
  return {
    id: entry.id,
    name: entry.id,
    input: inputFor(entry),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: thinkingLevelMap !== undefined || entry.capabilities?.reasoning === true,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    contextWindow: contextWindowFor(entry, options),
    maxTokens: positiveNumber(options.maxTokensFallback) ?? 16_384,
  };
}

/** Convert a whole Radiance discovery result, deduplicating and sorting by id. */
export function toRadiancePiModels(
  entries: RadianceModelEntry[],
  options: RadianceToPiModelOptions & { excludePattern: string },
): PiModelConfig[] {
  return finalizePiModels(entries, options.excludePattern, (entry) => toRadiancePiModel(entry, options));
}
