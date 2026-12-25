/**
 * Consent-gated model load and explicit local unload.
 *
 * llama-swap has no `/load` endpoint: a model loads on demand when a chat
 * request reaches it, and only then does llama-swap probe the upstream and
 * cache its capabilities/efforts (see AGENTS.md "First-load enrichment").
 *
 * This module is the ONLY place that may issue a POST, and only after the
 * user explicitly confirms in a command, `session_start`, or `model_select`
 * handler. Discovery (`refreshModels`, factory) must never call this.
 *
 * `fetch` is injectable for tests (no real network in unit tests).
 */

import type { InstanceKind } from "./types.ts";

export interface LoadOptions {
  /** Root base URL without `/v1`, e.g. `http://localhost:8080`. */
  baseUrl: string;
  apiKey: string;
  modelId: string;
  /** Caller-owned abort signal; combined with the timeout. */
  signal?: AbortSignal;
  /** Request timeout in milliseconds (loads can be slow; callers pick generously). */
  timeoutMs?: number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Optional diagnostic logger; never receives secrets or payloads. */
  log?: (message: string) => void;
}

/** Why a load/unload attempt failed; callers notify from this, never guess. */
export type LoadFailureReason = "timeout" | "aborted" | "http" | "network";

export type LoadResult =
  | { ok: true }
  | { ok: false; reason: LoadFailureReason; status?: number };

/** The local providers that can own a model eligible for an explicit unload. */
export interface LocalProviderModels {
  provider: string;
  kind: InstanceKind;
  modelIds: readonly string[];
}

export interface LocalUnloadTarget {
  provider: string;
  kind: InstanceKind;
  modelId: string;
}

/**
 * Resolve only models registered by this extension's local providers.
 * Cloud providers and models unknown to the local catalog do not match.
 * Optional provider/kind filters make provider-specific commands safe when
 * several instances happen to expose the same model ID.
 */
export function localUnloadTargets(
  modelId: string,
  providers: readonly LocalProviderModels[],
  provider?: string,
  kind?: InstanceKind,
): LocalUnloadTarget[] {
  return providers
    .filter(
      (entry) =>
        (!provider || entry.provider === provider) &&
        (!kind || entry.kind === kind) &&
        entry.modelIds.includes(modelId),
    )
    .map((entry) => ({ provider: entry.provider, kind: entry.kind, modelId }));
}

export type UnloadOptions = Omit<LoadOptions, "modelId"> & {
  modelId: string;
  /** Radiance uses its admin API; llama-swap uses its model API. */
  kind?: InstanceKind;
};

function isAbortError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { name?: unknown }).name === "AbortError";
  }
  return false;
}

interface RequestSignals {
  signal: AbortSignal;
  /** True once the internal timeout fired (vs. the caller aborting). */
  timedOut: () => boolean;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

function requestSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): RequestSignals {
  const effectiveTimeout =
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMEOUT_MS
      ? timeoutMs
      : 60_000;
  const timeout = AbortSignal.timeout(effectiveTimeout);
  let timedOut = false;
  timeout.addEventListener("abort", () => {
    timedOut = true;
  }, { once: true });
  return {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    timedOut: () => timedOut,
  };
}

function failureReason(
  error: unknown,
  signals: RequestSignals,
  callerSignal: AbortSignal | undefined,
): LoadFailureReason {
  if (signals.timedOut()) return "timeout";
  if (callerSignal?.aborted === true || isAbortError(error)) return "aborted";
  return "network";
}

function rootUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function authHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * Trigger a load of `modelId` with one minimal chat completion.
 * Returns `{ ok: true }` on a 2xx response, or a reasoned failure (never
 * throws for network/HTTP/abort failures). A Strata model loads fine but
 * still reports no efforts afterwards — that is expected, not a failure.
 */
export async function loadModel(options: LoadOptions): Promise<LoadResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    options.log?.("Load failed: fetch is unavailable");
    return { ok: false, reason: "network" };
  }
  const signals = requestSignals(options.signal, options.timeoutMs ?? 60_000);
  try {
    const response = await fetchImpl(`${rootUrl(options.baseUrl)}/v1/chat/completions`, {
      method: "POST",
      headers: {
        ...authHeaders(options.apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: options.modelId,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: signals.signal,
    });
    if (!response.ok) {
      options.log?.(`Load failed: HTTP ${response.status}`);
      return { ok: false, reason: "http", status: response.status };
    }
    return { ok: true };
  } catch (error) {
    const reason = failureReason(error, signals, options.signal);
    options.log?.(`Load ${reason === "aborted" ? "aborted" : `failed (${reason})`}`);
    return { ok: false, reason };
  }
}

/**
 * Unload a model after a discovery load, or for an explicit local unload
 * command/model-change confirmation. llama-swap uses
 * `/api/models/unload/{modelId}`; Radiance uses
 * `/admin/models/{modelId}/unload`. Cached capabilities persist while
 * unloaded. Returns `{ ok: true }` on a 2xx response (including Radiance's
 * 202 while stopping), or a reasoned failure (never throws).
 */
export async function unloadModel(options: UnloadOptions): Promise<LoadResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    options.log?.("Unload failed: fetch is unavailable");
    return { ok: false, reason: "network" };
  }
  const signals = requestSignals(options.signal, options.timeoutMs ?? 60_000);
  try {
    const encodedModelId = encodeURIComponent(options.modelId);
    const path = options.kind === "radiance"
      ? `/admin/models/${encodedModelId}/unload`
      : `/api/models/unload/${encodedModelId}`;
    const response = await fetchImpl(
      `${rootUrl(options.baseUrl)}${path}`,
      {
        method: "POST",
        headers: authHeaders(options.apiKey),
        signal: signals.signal,
      },
    );
    if (!response.ok) {
      options.log?.(`Unload failed: HTTP ${response.status}`);
      return { ok: false, reason: "http", status: response.status };
    }
    return { ok: true };
  } catch (error) {
    const reason = failureReason(error, signals, options.signal);
    options.log?.(`Unload ${reason === "aborted" ? "aborted" : `failed (${reason})`}`);
    return { ok: false, reason };
  }
}
