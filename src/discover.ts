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

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { name?: unknown }).name === "AbortError";
  }
  return false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** Node's fetch puts the real reason (ECONNREFUSED, ENOTFOUND, …) on `cause`. */
function causeCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "cause" in error) {
    const cause = (error as { cause?: unknown }).cause;
    if (typeof cause === "object" && cause !== null && "code" in cause) {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
    }
  }
  return undefined;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

interface RequestSignals {
  signal: AbortSignal;
  /** True once the internal timeout fired (vs. the caller aborting). A
   *  timeout also surfaces as an AbortError, so this flag — not the error
   *  name — is what distinguishes the two. */
  timedOut: () => boolean;
  effectiveTimeout: number;
}

function requestSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): RequestSignals {
  const effectiveTimeout =
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS
      ? timeoutMs
      : 10_000;
  const timeout = AbortSignal.timeout(effectiveTimeout);
  let timedOut = false;
  timeout.addEventListener("abort", () => {
    timedOut = true;
  }, { once: true });
  return {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    timedOut: () => timedOut,
    effectiveTimeout,
  };
}

function failure(
  options: DiscoverOptions,
  error: string,
  aborted: boolean,
): DiscoveryResult {
  options.log?.(error);
  return { entries: [], error, aborted };
}

/**
 * Fetch and parse the model catalog for one instance.
 * Never throws for network/HTTP/parse/abort failures.
 */
export async function discoverModelsDetailed(
  options: DiscoverOptions,
): Promise<DiscoveryResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return failure(options, "Discovery failed: fetch is unavailable", false);
  }

  const root = options.baseUrl.replace(/\/+$/, "");
  const url = `${root}/v1/models`;
  const signals = requestSignals(options.signal, options.timeoutMs ?? 10_000);

  let response: Response;
  try {
    response = await fetchImpl(url, { method: "GET", signal: signals.signal });
  } catch (error) {
    // Timeout first: it surfaces as an AbortError too, but it is a failure,
    // not a caller abort — callers treat `aborted` as "stay quiet".
    if (signals.timedOut()) {
      return failure(
        options,
        `Discovery failed: timed out after ${signals.effectiveTimeout}ms`,
        false,
      );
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
  if (!response.ok) {
    return failure(options, `Discovery failed: HTTP ${response.status}`, false);
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return failure(options, "Discovery failed: malformed /v1/models response", false);
  }
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return failure(options, "Discovery failed: malformed /v1/models envelope", false);
  }
  const entries = payload.data
    .map((raw) => parseModelEntry(raw))
    .filter((entry): entry is LlamaSwapModelEntry => entry !== null);
  return { entries, error: null, aborted: false };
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
