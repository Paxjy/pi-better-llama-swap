/**
 * Discovery: `GET {baseUrl}/v1/models` → validated raw entries.
 *
 * This is the only network module for catalog discovery. It must:
 *  - NEVER load sleeping models: only ever issue this one GET, never POST.
 *  - Respect the caller's AbortSignal, combined with a timeout.
 *  - Never throw for network/HTTP/parse failures: return an empty list and
 *    report the failure via the optional logger, so pi always starts.
 *  - Skip malformed entries individually instead of failing the whole list.
 *
 * `fetch` is injectable for tests (no real network in unit tests).
 */

import type { LlamaSwapModelEntry } from "./types.ts";
import { fetchModelsEnvelope } from "./http.ts";
import { PROVIDER_KINDS } from "./providers.ts";
import { isRecord } from "./guards.ts";

export interface DiscoverOptions {
  baseUrl: string;
  /** Caller-owned abort signal (e.g. `context.signal` from refreshModels). */
  signal?: AbortSignal;
  /** Request timeout in milliseconds. */
  timeoutMs?: number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Optional diagnostic logger; never receives secrets or payloads. */
  log?: (message: string) => void;
}

/** Detailed discovery result so callers can distinguish failure from a valid empty catalog. */
export interface DiscoveryResult {
  entries: LlamaSwapModelEntry[];
  /** Generic, non-secret error summary, or null on success. */
  error: string | null;
  /** True only when the *caller* signal aborted the request — a timeout is
   *  a failure (`error` set, `aborted: false`), never an abort. */
  aborted: boolean;
}

/**
 * Fetch and parse the model catalog for one instance.
 * Never throws for network/HTTP/parse/abort failures.
 */
export async function discoverModelsDetailed(
  options: DiscoverOptions,
): Promise<DiscoveryResult> {
  const result = await fetchModelsEnvelope({
    baseUrl: options.baseUrl,
    auth: PROVIDER_KINDS["llama-swap"].discoverAuth,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    log: options.log,
  });
  if (result.error) return { entries: [], error: result.error, aborted: result.aborted };
  return {
    entries: result.rows
      .map((raw) => parseModelEntry(raw))
      .filter((entry): entry is LlamaSwapModelEntry => entry !== null),
    error: null,
    aborted: false,
  };
}

/**
 * Fetch and parse the model catalog for one instance.
 * Returns `[]` on any failure (network, non-2xx, malformed envelope).
 */
export async function discoverModels(
  options: DiscoverOptions,
): Promise<LlamaSwapModelEntry[]> {
  const result = await discoverModelsDetailed(options);
  return result.entries;
}

/**
 * Validate one raw JSON value as a LlamaSwapModelEntry.
 * Returns null when the value is not a usable model entry (missing/empty `id`).
 * Nested fields are preserved as reported; consumers validate defensively.
 */
export function parseModelEntry(raw: unknown): LlamaSwapModelEntry | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || raw.id.trim() === "") {
    return null;
  }
  return raw as unknown as LlamaSwapModelEntry;
}
