/**
 * Load/unload choreography for enrichment and reprobing.
 *
 * Pi-free sequencing over injected `load` / `unload` / `discover` /
 * `refresh` functions, so the decision matrix can be unit-tested with
 * fakes and no network. The actual HTTP calls live in `src/load.ts` and
 * `src/discover.ts`; this module only decides *which* of them run and in
 * what order. `extensions/index.ts` wires it to the real handle.
 *
 * Rules (see AGENTS.md "New-model load prompt"):
 *  - Enrichment: load once → rediscover → unload again, unless the model
 *    was already loaded before the probe or is pi's currently selected
 *    model (probing must not evict a resident model, and unloading the
 *    active model would force an immediate reload). If the pre-probe
 *    discovery fails, skip the probe: the loaded state is unknown.
 *  - A load failure (error or timeout) short-circuits the refresh, but
 *    still unloads best-effort: the upstream may still be starting the
 *    model, and the probe must not pin GPU/RAM until TTL. Only a
 *    caller-aborted signal skips that unload.
 *  - The unload runs in a `finally`, so a failed refresh still unloads;
 *    an unload failure keeps the refreshed catalog (it only logs).
 *  - Reprobe: unload → load → rediscover → unload, unconditionally
 *    (explicit user command only); a failed load also gets a cleanup
 *    unload unless the caller aborted.
 */

import type { LoadOptions, unloadModel, LoadFailureReason } from "./load.ts";
import type { InstanceKind } from "./types.ts";
import type { PiModelConfig } from "./types.ts";

export interface RefreshOutcomeLike {
  error: string | null;
  models: PiModelConfig[];
}

/** Minimal raw-entry shape the sequencing needs: an ID and whatever
 * kind-specific loaded-state fields the `wasLoadedBefore` predicate reads. */
export interface ProbeEntry {
  id: string;
}

export interface EnrichDiscoveryResult<E extends ProbeEntry> {
  entries: readonly E[];
  error: string | null;
  aborted: boolean;
}

/** One provider kind's enrichment wiring. Both llama-swap and Radiance
 * share `enrichModel`/`enrichBatch`; the kind only differs in how it
 * discovers, loads, unloads, and recognizes an already-loaded model. */
export interface EnrichDeps<E extends ProbeEntry = ProbeEntry> {
  baseUrl: string;
  apiKey: string;
  fetchTimeoutMs: number;
  loadTimeoutMs: number;
  unloadTimeoutMs: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  load: (options: LoadOptions) => Promise<import("./load.ts").LoadResult>;
  unload: typeof unloadModel;
  discover: (options: {
    baseUrl: string;
    apiKey?: string;
    signal?: AbortSignal;
    timeoutMs: number;
    log?: (message: string) => void;
  }) => Promise<EnrichDiscoveryResult<E>>;
  /** True when a pre-probe entry shows the model was already loaded
   * (llama-swap `status: loaded`, Radiance `state: resident`). */
  wasLoadedBefore: (entries: readonly E[], modelId: string) => boolean;
  /** Kind passed to `unloadModel` so it picks the right route. */
  unloadKind: InstanceKind;
  refresh: (signal?: AbortSignal) => Promise<RefreshOutcomeLike>;
}

export interface ReprobeDeps {
  baseUrl: string;
  apiKey: string;
  loadTimeoutMs: number;
  unloadTimeoutMs: number;
  signal?: AbortSignal;
  log?: (message: string) => void;
  load: (options: LoadOptions) => Promise<import("./load.ts").LoadResult>;
  unload: typeof unloadModel;
  /** Kind passed to `unloadModel` so it picks the right route. */
  unloadKind: InstanceKind;
  refresh: (signal?: AbortSignal) => Promise<RefreshOutcomeLike>;
}

export interface ReprobeResult {
  loaded: boolean;
  /** Why the load failed, when `loaded` is false. */
  loadFailure?: LoadFailureReason;
  loadStatus?: number;
  refreshError: string | null;
  unloadOk: boolean;
  models: PiModelConfig[];
}

/**
 * Result of one enrichment probe. `ok` means the load succeeded and the
 * catalog was refreshed (a failed post-probe unload still counts as `ok` —
 * the refreshed catalog is kept). `loadFailure`/`loadStatus` describe a
 * failed load so callers can notify precisely instead of guessing, and
 * `unloadFailed` flags a failed cleanup unload that needs a warning.
 */
export interface EnrichOutcome {
  ok: boolean;
  loadFailure?: LoadFailureReason;
  loadStatus?: number;
  unloadFailed?: boolean;
  /** Pre-probe discovery failed, so the loaded state was unknown and no probe ran. */
  preCheckError?: string;
}

/**
 * Consent-gated load → rediscover → unload for one model. Returns an
 * {@link EnrichOutcome} describing success, the load failure reason, and
 * whether a cleanup unload failed.
 */
export async function enrichModel<E extends ProbeEntry>(
  deps: EnrichDeps<E>,
  modelId: string,
  activeModelId?: string,
): Promise<EnrichOutcome> {
  let keepLoaded = activeModelId === modelId;
  if (!keepLoaded) {
    const before = await deps.discover({
      baseUrl: deps.baseUrl,
      apiKey: deps.apiKey,
      signal: deps.signal,
      timeoutMs: deps.fetchTimeoutMs,
      log: deps.log,
    });
    if (before.error) {
      // The loaded state is unknown. Skipping the probe avoids both
      // evicting a resident model and leaving a newly loaded model
      // pinned until TTL; callers can report the discovery failure.
      if (before.aborted || deps.signal?.aborted) {
        return { ok: false, loadFailure: "aborted" };
      }
      deps.log?.(`Skipping ${modelId}: pre-probe discovery failed (${before.error})`);
      return { ok: false, preCheckError: before.error };
    }
    keepLoaded = deps.wasLoadedBefore(before.entries, modelId);
  }
  let unloadFailed = false;
  const attemptUnload = async (): Promise<void> => {
    const unloaded = await deps.unload({
      baseUrl: deps.baseUrl,
      apiKey: deps.apiKey,
      modelId,
      kind: deps.unloadKind,
      signal: deps.signal,
      timeoutMs: deps.unloadTimeoutMs,
      log: deps.log,
    });
    if (!unloaded.ok) {
      unloadFailed = true;
      deps.log?.(`Unload failed for ${modelId}`);
    }
  };
  deps.log?.(`Loading ${modelId} for enrichment`);
  const loadResult = await deps.load({
    baseUrl: deps.baseUrl,
    apiKey: deps.apiKey,
    modelId,
    signal: deps.signal,
    timeoutMs: deps.loadTimeoutMs,
    log: deps.log,
  });
  if (!loadResult.ok) {
    deps.log?.(`Load of ${modelId} failed (${loadResult.reason})`);
    // A failed load may still have left the upstream starting the
    // model. Unload best-effort so the probe does not pin GPU/RAM
    // until TTL — unless the caller itself aborted (session ending).
    if (!keepLoaded && !deps.signal?.aborted) await attemptUnload();
    return {
      ok: false,
      loadFailure: loadResult.reason,
      ...(loadResult.status !== undefined ? { loadStatus: loadResult.status } : {}),
      ...(unloadFailed ? { unloadFailed: true } : {}),
    };
  }
  deps.log?.(`Load of ${modelId} succeeded`);
  let refreshed = false;
  try {
    const outcome = await deps.refresh(deps.signal);
    refreshed = outcome.error === null;
  } catch {
    // A throwing refresh must not strand a batch of pending models.
    refreshed = false;
  } finally {
    if (!keepLoaded) await attemptUnload();
  }
  return { ok: refreshed, ...(unloadFailed ? { unloadFailed: true } : {}) };
}

/**
 * Enrich several models. Chunks of `maxParallel` run concurrently
 * (Promise.all within a chunk, sequentially between chunks), so
 * `maxParallel` of 1 is the safe sequential default. Outcomes come back
 * in input order, one per model, regardless of completion order.
 * `onProgress` fires before each model starts (zero-based batch position,
 * total, model id) so callers can show a status line. The position is
 * chunk-relative rather than a completed count: parallel members of a
 * chunk have not completed when their progress is reported.
 */
export async function enrichBatch<E extends ProbeEntry>(
  deps: EnrichDeps<E>,
  modelIds: readonly string[],
  activeModelId: string | undefined,
  maxParallel: number,
  onProgress?: (position: number, total: number, modelId: string) => void,
): Promise<EnrichOutcome[]> {
  const width = Number.isFinite(maxParallel) && maxParallel > 0 ? Math.floor(maxParallel) : 1;
  const results: EnrichOutcome[] = [];
  for (let start = 0; start < modelIds.length; start += width) {
    const chunk = modelIds.slice(start, start + width);
    for (let offset = 0; offset < chunk.length; offset += 1) {
      onProgress?.(start + offset, modelIds.length, chunk[offset]);
    }
    results.push(...(await Promise.all(chunk.map((id) => enrichModel(deps, id, activeModelId)))));
  }
  return results;
}

/**
 * Force a re-probe of one model: unload → load → rediscover → unload.
 * The initial unload's result is ignored (the model may already be
 * unloaded); the final unload always runs, even if the refresh fails or
 * throws.
 */
export async function reprobeModel(
  deps: ReprobeDeps,
  modelId: string,
): Promise<ReprobeResult> {
  const attemptUnload = async (): Promise<boolean> => {
    const result = await deps.unload({
      baseUrl: deps.baseUrl,
      apiKey: deps.apiKey,
      modelId,
      kind: deps.unloadKind,
      signal: deps.signal,
      timeoutMs: deps.unloadTimeoutMs,
      log: deps.log,
    });
    return result.ok;
  };
  // The initial unload's result is ignored: the model may already be
  // unloaded, and the explicit reprobe should start from a clean state.
  await attemptUnload();
  deps.log?.(`Loading ${modelId} for reprobe`);
  const loadResult = await deps.load({
    baseUrl: deps.baseUrl,
    apiKey: deps.apiKey,
    modelId,
    signal: deps.signal,
    timeoutMs: deps.loadTimeoutMs,
    log: deps.log,
  });
  if (!loadResult.ok) {
    deps.log?.(`Load of ${modelId} failed (${loadResult.reason})`);
    // A failed or timed-out load may still have started the upstream.
    // Clean it up best-effort unless the caller aborted the session.
    const unloadOk = deps.signal?.aborted ? false : await attemptUnload();
    return {
      loaded: false,
      loadFailure: loadResult.reason,
      ...(loadResult.status !== undefined ? { loadStatus: loadResult.status } : {}),
      refreshError: null,
      unloadOk,
      models: [],
    };
  }
  deps.log?.(`Load of ${modelId} succeeded`);
  let refreshError: string | null = null;
  let models: PiModelConfig[] = [];
  let unloadOk = false;
  try {
    const outcome = await deps.refresh(deps.signal);
    refreshError = outcome.error;
    models = outcome.models;
  } catch (error) {
    // A throwing refresh must not skip the cleanup unload or propagate
    // into the command handler (mirrors enrichModel's containment).
    refreshError = error instanceof Error ? error.message : "unknown error";
  } finally {
    unloadOk = await attemptUnload();
  }
  return { loaded: true, refreshError, unloadOk, models };
}
