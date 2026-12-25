/**
 * Radiance discovery: `GET {baseUrl}/v1/models` → pi model definitions.
 *
 * This is deliberately separate from the llama-swap parsers in
 * `src/discover.ts`, `src/efforts.ts`, and `src/models.ts`. Radiance
 * never uses llama-swap's enrichment, load-consent, approval-hold, or
 * bare-entry cache merge. If capabilities are present they are mapped;
 * if a cold response omits them, fallbacks and `reasoning: false` are
 * used without loading the model. Discovery is read-only: only one GET
 * is ever issued.
 */

import type { PiModelConfig } from "./models.ts";
import { PI_THINKING_LEVELS, type PiThinkingLevel } from "./types.ts";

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

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function booleanField(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function uniqueStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const unique = [...new Set(value.filter(
    (item): item is string => typeof item === "string" && item.trim() !== "",
  ))];
  return unique.length > 0 ? unique : undefined;
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error &&
    (error as { name?: unknown }).name === "AbortError";
}

function causeCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("cause" in error)) return undefined;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return undefined;
  const code = (cause as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function requestSignals(signal: AbortSignal | undefined, timeoutMs: number): {
  signal: AbortSignal;
  timedOut: () => boolean;
  effectiveTimeout: number;
} {
  const effectiveTimeout =
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS
      ? timeoutMs
      : 10_000;
  const timeout = AbortSignal.timeout(effectiveTimeout);
  let timedOut = false;
  timeout.addEventListener("abort", () => { timedOut = true; }, { once: true });
  return {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    timedOut: () => timedOut,
    effectiveTimeout,
  };
}

function failure(options: RadianceDiscoverOptions, error: string, aborted: boolean): RadianceDiscoveryResult {
  options.log?.(error);
  return { entries: [], error, aborted };
}

/**
 * Validate one raw JSON value as a RadianceModelEntry. Nested fields are
 * re-built defensively; unknown fields are ignored. Returns null for a
 * missing/empty `id` so one bad entry never sinks the catalog.
 */
export function parseRadianceEntry(raw: unknown): RadianceModelEntry | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim() === "") return null;
  const entry: RadianceModelEntry = { id: raw.id };
  const maxModelLen = positiveNumber(raw.max_model_len);
  if (maxModelLen !== undefined) entry.max_model_len = maxModelLen;
  if (typeof raw.state === "string" && raw.state.trim() !== "") entry.state = raw.state;
  if (isRecord(raw.capabilities)) {
    const capabilities: NonNullable<RadianceModelEntry["capabilities"]> = {};
    const chat = booleanField(raw.capabilities.chat);
    if (chat !== undefined) capabilities.chat = chat;
    const tools = booleanField(raw.capabilities.tools);
    if (tools !== undefined) capabilities.tools = tools;
    const reasoning = booleanField(raw.capabilities.reasoning);
    if (reasoning !== undefined) capabilities.reasoning = reasoning;
    const image = booleanField(raw.capabilities.image);
    if (image !== undefined) capabilities.image = image;
    const video = booleanField(raw.capabilities.video);
    if (video !== undefined) capabilities.video = video;
    const audio = booleanField(raw.capabilities.audio);
    if (audio !== undefined) capabilities.audio = audio;
    const reasoningEfforts = uniqueStrings(raw.capabilities.reasoning_efforts);
    if (reasoningEfforts) capabilities.reasoning_efforts = reasoningEfforts;
    if (Object.keys(capabilities).length > 0) entry.capabilities = capabilities;
  }
  return entry;
}

/** Fetch and parse the Radiance catalog. Never throws for HTTP/network/parse failures. */
export async function discoverRadianceModelsDetailed(
  options: RadianceDiscoverOptions,
): Promise<RadianceDiscoveryResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return failure(options, "Discovery failed: fetch is unavailable", false);
  }
  const root = options.baseUrl.replace(/\/+$/, "");
  const signals = requestSignals(options.signal, options.timeoutMs ?? 10_000);
  let response: Response;
  try {
    response = await fetchImpl(`${root}/v1/models`, {
      method: "GET",
      headers: options.apiKey ? { Authorization: `Bearer ${options.apiKey}` } : undefined,
      signal: signals.signal,
    });
  } catch (error) {
    if (signals.timedOut()) {
      return failure(options, `Discovery failed: timed out after ${signals.effectiveTimeout}ms`, false);
    }
    if (options.signal?.aborted === true || isAbortError(error)) {
      return failure(options, "Discovery aborted", true);
    }
    const cause = causeCode(error);
    return failure(
      options,
      `Discovery failed: could not reach ${root}${cause ? ` (${cause})` : ""}`,
      false,
    );
  }
  if (!response.ok) return failure(options, `Discovery failed: HTTP ${response.status}`, false);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return failure(options, "Discovery failed: malformed /v1/models response", false);
  }
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return failure(options, "Discovery failed: malformed /v1/models envelope", false);
  }
  return {
    entries: payload.data
      .map((raw) => parseRadianceEntry(raw))
      .filter((entry): entry is RadianceModelEntry => entry !== null),
    error: null,
    aborted: false,
  };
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
  // Pi 1.11.0 model input only supports text and image. Radiance video/audio
  // capabilities are preserved in the raw entry but are not representable here.
  return entry.capabilities?.image === true ? ["text", "image"] : ["text"];
}

function buildRadianceThinkingLevelMap(
  efforts: readonly string[],
): Partial<Record<PiThinkingLevel, string | null>> | undefined {
  const supported = new Set(efforts);
  const recognized = supported.has("none") ||
    PI_THINKING_LEVELS.some((level) => level !== "off" && supported.has(level));
  if (!recognized) return undefined;
  const map: Partial<Record<PiThinkingLevel, string | null>> = {};
  for (const level of PI_THINKING_LEVELS) {
    if (level === "off") {
      map[level] = supported.has("none") ? "none" : null;
    } else if (supported.has(level)) {
      map[level] = level;
    } else if (level === "xhigh" || level === "max") {
      // Opt-in levels stay omitted when Radiance does not report them.
    } else {
      map[level] = null;
    }
  }
  return map;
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
  let exclude: RegExp | undefined;
  if (options.excludePattern) {
    try {
      exclude = new RegExp(options.excludePattern, "i");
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
    .map((entry) => toRadiancePiModel(entry, options))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}