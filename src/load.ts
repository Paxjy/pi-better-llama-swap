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
import { PROVIDER_KINDS } from "./providers.ts";
import { DEFAULT_POST_TIMEOUT_MS, classifyFetchError, requestSignals } from "./http.ts";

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
  /** Radiance uses its admin API; llama-swap uses its model API.
   * Required: an omitted kind must never silently pick a route. */
  kind: InstanceKind;
};

/** Outcome of resolving an unload command's target, before any prompt or POST. */
export type UnloadTargetResolution =
  | { ok: true; target: LocalUnloadTarget }
  | { ok: false; reason: "no-current-model" | "not-local" | "ambiguous" };

/**
 * Resolve an unload command's target from its argument (or, when omitted,
 * the currently selected model) against the registered local providers.
 * Pure: no UI, no network — callers notify from the `reason` and only
 * confirm/POST on `ok`.
 */
export function resolveUnloadTarget(
  args: string,
  currentModel: { id: string; provider: string } | undefined,
  providers: readonly LocalProviderModels[],
  kind: InstanceKind,
): UnloadTargetResolution {
  const modelId = args.trim();
  let provider: string | undefined;
  let resolvedId = modelId;
  if (!resolvedId) {
    if (!currentModel) return { ok: false, reason: "no-current-model" };
    resolvedId = currentModel.id;
    provider = currentModel.provider;
  }
  const targets = localUnloadTargets(resolvedId, providers, provider, kind);
  if (targets.length === 0) return { ok: false, reason: "not-local" };
  if (targets.length > 1) return { ok: false, reason: "ambiguous" };
  const target = targets[0];
  return target ? { ok: true, target } : { ok: false, reason: "not-local" };
}

function rootUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function authHeaders(apiKey: string): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * One authenticated POST with the shared failure classification.
 * `label` ("Load"/"Unload") only shapes log lines; the returned reason
 * is identical for every caller. Never throws.
 */
async function postRequest(
  options: LoadOptions | UnloadOptions,
  path: string,
  body?: string,
): Promise<LoadResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    options.log?.(`${labelFor(path)} failed: fetch is unavailable`);
    return { ok: false, reason: "network" };
  }
  const signals = requestSignals(options.signal, options.timeoutMs, DEFAULT_POST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${rootUrl(options.baseUrl)}${path}`, {
      method: "POST",
      headers: body
        ? { ...authHeaders(options.apiKey), "Content-Type": "application/json" }
        : authHeaders(options.apiKey),
      ...(body ? { body } : {}),
      signal: signals.signal,
    });
    if (!response.ok) {
      options.log?.(`${labelFor(path)} failed: HTTP ${response.status}`);
      return { ok: false, reason: "http", status: response.status };
    }
    return { ok: true };
  } catch (error) {
    const reason = classifyFetchError(error, signals, options.signal);
    options.log?.(`${labelFor(path)} ${reason === "aborted" ? "aborted" : `failed (${reason})`}`);
    return { ok: false, reason };
  }
}

/** Log wording keyed by route shape: chat/admin loads say "Load",
 * unload routes say "Unload". */
function labelFor(path: string): "Load" | "Unload" {
  return path.includes("/unload") ? "Unload" : "Load";
}

/**
 * Load a model for `kind` using the descriptor's load request shape
 * (chat-probe body or bodyless admin POST). Returns `{ ok: true }` on
 * a 2xx response, or a reasoned failure (never throws). Only ever
 * called from consent-gated flows.
 */
export async function loadKindModel(kind: InstanceKind, options: LoadOptions): Promise<LoadResult> {
  const shape = PROVIDER_KINDS[kind].loadRequest;
  if (!shape) return { ok: false, reason: "http", status: 404 };
  return postRequest(options, shape.path(options.modelId), shape.body?.(options.modelId));
}

/**
 * Trigger a load of `modelId` with one minimal chat completion
 * (llama-swap has no `/load` endpoint). Thin wrapper over
 * `loadKindModel` for the llama-swap kind.
 */
export async function loadModel(options: LoadOptions): Promise<LoadResult> {
  return loadKindModel("llama-swap", options);
}

/**
 * Load a Radiance model explicitly: `POST /admin/models/{modelId}/load`,
 * which waits for the load by default. Thin wrapper over
 * `loadKindModel` for the Radiance kind.
 */
export async function loadRadianceModel(options: LoadOptions): Promise<LoadResult> {
  return loadKindModel("radiance", options);
}

/**
 * Unload a model after a discovery load, or for an explicit local unload
 * command/model-change confirmation. The route comes from the kind's
 * descriptor (`UnloadOptions.kind` is required — an omitted kind must
 * never silently pick a route). Cached capabilities persist while
 * unloaded. Returns `{ ok: true }` on a 2xx response (including
 * Radiance's 202 while stopping), or a reasoned failure (never throws).
 */
export async function unloadModel(options: UnloadOptions): Promise<LoadResult> {
  return postRequest(options, PROVIDER_KINDS[options.kind].unloadPath(options.modelId));
}
