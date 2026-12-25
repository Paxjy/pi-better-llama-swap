/**
 * Shared fetch plumbing for discovery and load/unload POSTs.
 *
 * Pi-free: no provider knowledge, no logging of secrets or payloads.
 * Every network module in this extension combines the caller's
 * AbortSignal with a timeout through `requestSignals` and classifies
 * failures with `isAbortError`/`causeCode`, so the three copies that
 * used to live in `discover.ts`, `radiance.ts`, and `load.ts` now have
 * one implementation to drift-proof.
 */

/** Node's timer implementation overflows above the signed 32-bit maximum.
 * Keep timeout values in a range AbortSignal.timeout() handles safely. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Default request timeouts, applied when a caller passes no usable value. */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000;
export const DEFAULT_POST_TIMEOUT_MS = 60_000;

export type FetchFailureKind = "timeout" | "aborted" | "network";

/** Classify a fetch failure: timeout first (it surfaces as an
 * AbortError too, but is a failure, not a caller abort), then caller
 * abort, then generic network failure. */
export function classifyFetchError(
  error: unknown,
  signals: RequestSignals,
  callerSignal: AbortSignal | undefined,
): FetchFailureKind {
  if (signals.timedOut()) return "timeout";
  if (callerSignal?.aborted === true || isAbortError(error)) return "aborted";
  return "network";
}

export interface RequestSignals {
  signal: AbortSignal;
  /** True once the internal timeout fired (vs. the caller aborting). */
  timedOut: () => boolean;
  /** The timeout actually applied (caller value, or the fallback). */
  effectiveTimeout: number;
}

/** Combine the caller's signal with a timeout, falling back to
 * `fallbackMs` when the requested timeout is not a usable positive
 * integer in AbortSignal.timeout()'s safe range. */
export function requestSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
  fallbackMs: number,
): RequestSignals {
  const effectiveTimeout =
    typeof timeoutMs === "number" &&
    Number.isSafeInteger(timeoutMs) &&
    timeoutMs > 0 &&
    timeoutMs <= MAX_TIMEOUT_MS
      ? timeoutMs
      : fallbackMs;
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

export function isAbortError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { name?: unknown }).name === "AbortError";
  }
  return false;
}

/** Node's fetch puts the real reason (ECONNREFUSED, ENOTFOUND, …) on `cause`. */
export function causeCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "cause" in error) {
    const cause = (error as { cause?: unknown }).cause;
    if (typeof cause === "object" && cause !== null && "code" in cause) {
      const code = (cause as { code?: unknown }).code;
      return typeof code === "string" && code.length > 0 ? code : undefined;
    }
  }
  return undefined;
}
/** `encodeURIComponent` leaves `.` and `..` intact, which fetch URL
 * parsing would normalize away (`/admin/models/../unload` →
 * `/admin/unload`). Percent-encode dot-only IDs so they stay one path
 * segment. Used by every provider-kind path builder. */
export function encodeModelIdSegment(modelId: string): string {
  if (modelId === "." || modelId === "..") return modelId.replaceAll(".", "%2E");
  return encodeURIComponent(modelId);
}

/** Discovery auth policy: `"none"` never sends a credential;
 * `"bearer-if-present"` sends `Authorization: Bearer <apiKey>` only
 * when a key is set. */
export type DiscoveryAuth = "none" | "bearer-if-present";

export interface ModelsEnvelopeOptions {
  baseUrl: string;
  apiKey?: string;
  auth: DiscoveryAuth;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

export interface ModelsEnvelopeResult {
  /** Raw `data` rows from the envelope, unvalidated. */
  rows: unknown[];
  /** Generic, non-secret error summary, or null on success. */
  error: string | null;
  /** True only when the *caller* signal aborted the request. */
  aborted: boolean;
}

/** The one shared `GET {baseUrl}/v1/models` transport: fetch, signal
 * combination, error classification, and envelope validation. Kinds
 * map `rows` through their own parser — this helper never normalizes
 * entry shapes. Error strings are part of the contract: callers and
 * tests match on them. */
export async function fetchModelsEnvelope(
  options: ModelsEnvelopeOptions,
): Promise<ModelsEnvelopeResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const fail = (error: string, aborted: boolean): ModelsEnvelopeResult => {
    options.log?.(error);
    return { rows: [], error, aborted };
  };
  if (typeof fetchImpl !== "function") {
    return fail("Discovery failed: fetch is unavailable", false);
  }
  const root = options.baseUrl.replace(/\/+$/, "");
  const signals = requestSignals(options.signal, options.timeoutMs, DEFAULT_DISCOVERY_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(`${root}/v1/models`, {
      method: "GET",
      headers: options.auth === "bearer-if-present" && options.apiKey
        ? { Authorization: `Bearer ${options.apiKey}` }
        : undefined,
      signal: signals.signal,
    });
  } catch (error) {
    const kind = classifyFetchError(error, signals, options.signal);
    if (kind === "timeout") {
      return fail(`Discovery failed: timed out after ${signals.effectiveTimeout}ms`, false);
    }
    if (kind === "aborted") return fail("Discovery aborted", true);
    const cause = causeCode(error);
    return fail(`Discovery failed: could not reach ${root}${cause ? ` (${cause})` : ""}`, false);
  }
  if (!response.ok) return fail(`Discovery failed: HTTP ${response.status}`, false);
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return fail("Discovery failed: malformed /v1/models response", false);
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) ||
      !Array.isArray((payload as Record<string, unknown>).data)) {
    return fail("Discovery failed: malformed /v1/models envelope", false);
  }
  return { rows: (payload as Record<string, unknown>).data as unknown[], error: null, aborted: false };
}
