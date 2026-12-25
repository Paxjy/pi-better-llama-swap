/**
 * pi-facing registration: turn a ResolvedConfig into `pi.registerProvider`
 * calls. This is the only module (besides `extensions/index.ts`) allowed to
 * import pi types.
 *
 * Rules:
 *  - Use `refreshModels` (live discovery) — persist only the last-good
 *    catalog, never a transient live response.
 *  - Pass `context.signal` into discovery; on any failure serve the last
 *    successful discovery (or `[]` if none yet) and never throw. The
 *    `allowNetwork: false` phase serves the last successful discovery
 *    instead — pi-ai publishes whatever it is given there.
 *  - `api: "openai-completions"`; provider-level `baseUrl` is the instance
 *    base URL WITH `/v1` appended (the OpenAI SDK appends `/chat/completions`).
 *    Discovery fetches the same `${root}/v1/models`. See AGENTS.md "Pi API
 *    decisions".
 *  - Re-registration must be idempotent (pi replaces a provider with the
 *    same ID), but re-registering does NOT re-run `refreshModels`.
 *  - Returns a handle exposing per-instance refresh state so
 *    `extensions/index.ts` can notify on `session_start` / command handlers.
 */

import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
  loadCacheSnapshot,
  mergeBareEntriesWithSnapshot,
  saveCacheSnapshot,
  type CacheSnapshot,
} from "./cache.ts";
import { discoverModelsDetailed } from "./discover.ts";
import { isEnrichedEntry, toPiModels, type PiModelConfig } from "./models.ts";
import { discoverRadianceModelsDetailed, toRadiancePiModels } from "./radiance.ts";
import { pruneAskedIds } from "./setup.ts";
import type { InstanceConfig, LlamaSwapModelEntry, ResolvedConfig } from "./types.ts";

/** Last-refresh outcome for one instance, for session_start/command reporting. */
export interface RefreshState {
  lastError: string | null;
  lastModelCount: number;
}

export interface EffortChange {
  id: string;
  oldEfforts: string[];
  newEfforts: string[];
  oldContextWindow: number;
  newContextWindow: number;
}

export interface RefreshOutcome {
  instance: InstanceConfig;
  models: PiModelConfig[];
  newIds: string[];
  changes: EffortChange[];
  error: string | null;
  aborted: boolean;
  registered: boolean;
  /** True when live discovery was held back and the cached catalog is
   * being served instead (metadata-change approval pending). */
  held: boolean;
  /** True while a metadata change awaits the user's approval. */
  mismatchPending: boolean;
}

export interface RefreshOptions {
  /** Bypass the approval hold and apply live discovery. Used by
   * `/llama-swap-refresh` and enrichment loads — explicit user actions. */
  forceLive?: boolean;
}

interface EffortSignature {
  efforts: string[];
  contextWindow: number;
}

export interface InstanceState extends RefreshState {
  instance: InstanceConfig;
  models: PiModelConfig[];
  previousIds: Set<string>;
  previousSignatures: Map<string, EffortSignature>;
  /** IDs that carried usable metadata in the previous (cached or live)
   * snapshot. Drives restart detection and the enriched-in-both rule. */
  previousEnrichedIds: Set<string>;
  /** IDs awaiting a load offer at `session_start`. On the first refresh
   * with a prior cache snapshot only new bare IDs queue (only-on-change);
   * on later refreshes every bare model queues (promptedIds gates). */
  pendingOfferIds: Set<string>;
  pendingChanges: EffortChange[];
  promptedIds: Set<string>;
  hasBaseline: boolean;
  /** True once the first refresh seeded its baseline from the cache. */
  seededFromCache: boolean;
  /** True once the on-disk cache was consulted this process. */
  cacheLoaded: boolean;
  /** The persisted snapshot this process seeded from, if any. */
  persistedSnapshot: CacheSnapshot | null;
  /** Last known raw catalog, including enriched entries retained when a
   *  later live response is bare. */
  lastGoodSnapshot: CacheSnapshot | null;
  /** IDs enriched in the persisted snapshot. Never re-queued for a load
   *  offer: their bare-ness now is the restart/unknown case (notify-only),
   *  and later in-process refreshes must not resurrect the prompt the
   *  first refresh correctly suppressed. */
  snapshotEnrichedIds: Set<string>;
  /** True while live metadata is held back pending approval (case 1). */
  holdLive: boolean;
  /** The diff awaiting approval, shown by the session_start confirm. */
  pendingMismatch: EffortChange[];
  /** True when `models` currently holds a restored cache snapshot. */
  servedFromCache: boolean;
  /** Age (ms) of the served cache snapshot, when `servedFromCache`. */
  cacheAgeMs: number;
  /** Set when a likely llama-swap restart was detected (case 2); the
   * session_start handler drains it into a notification. */
  pendingRestartNotice: boolean;
  /** Last outcome category notified, for state-change throttling in
   *  `extensions/index.ts`: only notify when the category changes
   *  (healthy → error/empty or back) or the throttle window has elapsed. */
  lastOutcomeCategory: "error" | "empty" | "ok" | null;
  lastOutcomeAt: number;
  /** Promise chain serializing `performRefresh` calls for this instance.
   *  Concurrent refreshes (e.g. parallel `enrichBatch` members) must not
   *  diff against the same stale signatures or re-register concurrently. */
  refreshChain: Promise<unknown>;
}

export interface ProvidersHandle {
  states: Map<string, InstanceState>;
  /** The config this handle was registered with. */
  config: ResolvedConfig;
  refreshInstance(
    instance: InstanceConfig,
    signal?: AbortSignal,
    options?: RefreshOptions,
  ): Promise<RefreshOutcome>;
  refreshAll(signal?: AbortSignal, options?: RefreshOptions): Promise<RefreshOutcome[]>;
  getState(provider: string): InstanceState | undefined;
}

/** First occurrence per ID — `toPiModels` keeps the first, so every
 *  enrichment derivation must agree with it. */
function firstEntriesById(entries: readonly LlamaSwapModelEntry[]): LlamaSwapModelEntry[] {
  const seen = new Set<string>();
  const first: LlamaSwapModelEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    first.push(entry);
  }
  return first;
}

/** IDs that are enriched in `entries` and survive the `exclude` filter
 *  (i.e. are present in `visibleIds`). Restart detection and the
 *  enriched-in-both rule are about models the user can see. */
function enrichedVisibleIds(
  entries: readonly LlamaSwapModelEntry[],
  visibleIds: ReadonlySet<string>,
): Set<string> {
  return new Set(
    firstEntriesById(entries)
      .filter((entry) => visibleIds.has(entry.id) && isEnrichedEntry(entry))
      .map((entry) => entry.id),
  );
}

function effortWords(model: PiModelConfig): string[] {
  return Object.entries(model.thinkingLevelMap ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([level]) => level)
    .sort();
}

function signature(model: PiModelConfig): EffortSignature {
  return { efforts: effortWords(model), contextWindow: model.contextWindow };
}

function signaturesEqual(a: EffortSignature, b: EffortSignature): boolean {
  return (
    a.contextWindow === b.contextWindow &&
    a.efforts.length === b.efforts.length &&
    a.efforts.every((effort, index) => effort === b.efforts[index])
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/**
 * Register one provider per configured instance, performing best-effort
 * initial discovery so `pi --list-models` sees models at startup.
 */
export async function registerProviders(
  pi: ExtensionAPI,
  config: ResolvedConfig,
): Promise<ProvidersHandle> {
  const debugLog = (message: string): void => {
    if (config.verbose) console.error(`[pi-local-llm-harbor] ${message}`);
  };
  const states = new Map<string, InstanceState>();

  /**
   * Run `performRefresh` serialized per instance: each call starts only
   * after the previous one for this state has settled, so concurrent
   * refreshes (parallel enrichment, pi's own refresh racing a command)
   * never diff against stale bookkeeping or re-register concurrently.
   */
  function toPiModelsFor(entries: readonly LlamaSwapModelEntry[]): PiModelConfig[] {
    return toPiModels([...entries], {
      contextWindowFallback: config.contextWindowFallback,
      maxTokensFallback: config.maxTokensFallback,
      excludePattern: config.excludePattern,
    });
  }

  /** Seed the diffing baseline from a persisted snapshot. */
  function seedFromSnapshot(state: InstanceState, snapshot: CacheSnapshot): void {
    const snapshotModels = toPiModelsFor(snapshot.entries);
    const snapshotIds = new Set(snapshotModels.map((model) => model.id));
    state.previousIds = snapshotIds;
    state.previousSignatures = new Map(snapshotModels.map((model) => [model.id, signature(model)]));
    state.previousEnrichedIds = enrichedVisibleIds(snapshot.entries, snapshotIds);
    state.snapshotEnrichedIds = new Set(state.previousEnrichedIds);
    state.models = snapshotModels;
    state.lastModelCount = snapshotModels.length;
    state.persistedSnapshot = snapshot;
    state.lastGoodSnapshot = snapshot;
    state.seededFromCache = true;
    state.servedFromCache = true;
    state.cacheAgeMs = Math.max(0, Date.now() - snapshot.discoveredAt);
  }

  /** Consult the on-disk cache once per process; serve it when empty. */
  function tryRestoreCache(state: InstanceState): void {
    if (state.cacheLoaded || !config.persistCache) return;
    state.cacheLoaded = true;
    const snapshot = loadCacheSnapshot(config.cacheFile, state.instance.baseUrl);
    if (!snapshot) return;
    seedFromSnapshot(state, snapshot);
    if (state.models.length === 0) state.servedFromCache = false;
  }

  function serializedRefresh(
    state: InstanceState,
    signal: AbortSignal | undefined,
    register: boolean,
    options: RefreshOptions = {},
  ): Promise<RefreshOutcome> {
    const run = state.refreshChain.then(() => performRefresh(state, signal, register, options));
    state.refreshChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function makeRefreshCallback(
    state: InstanceState,
  ): NonNullable<ProviderConfig["refreshModels"]> {
    return async (context) => {
      // pi-ai always runs a refreshModels phase with allowNetwork: false
      // first (to restore cached state) and publishes whatever is returned —
      // returning [] here would wipe the factory's initial discovery. Serve
      // the last successful discovery instead; the network phase (allowNetwork
      // true) refreshes live afterwards. On a fresh process with no in-memory
      // catalog, fall back to the persisted last-good snapshot.
      if (!context.allowNetwork) {
        // Radiance has no disk catalog cache: the in-memory last successful
        // discovery is the only restore source. Missing capabilities use
        // fallbacks without a load.
        if (state.instance.kind === "llama-swap" && state.models.length === 0) tryRestoreCache(state);
        return state.models;
      }
      try {
        const outcome = await serializedRefresh(state, context.signal, false);
        // On failure (including aborts), keep /model populated with the last
        // successful discovery instead of wiping it; lastError is still
        // recorded for the throttled warning.
        return outcome.error !== null ? state.models : outcome.models;
      } catch {
        // refreshModels must never throw (AGENTS.md hard constraint):
        // serve the last good catalog instead of breaking pi's startup.
        return state.models;
      }
    };
  }

  function registerProvider(state: InstanceState, models: PiModelConfig[]): void {
    pi.registerProvider(state.instance.provider, {
      name: state.instance.provider,
      baseUrl: `${state.instance.baseUrl}/v1`,
      apiKey: state.instance.apiKey,
      api: "openai-completions",
      authHeader: true,
      models,
      refreshModels: makeRefreshCallback(state),
    });
  }

  async function performRefresh(
    state: InstanceState,
    signal: AbortSignal | undefined,
    register: boolean,
    options: RefreshOptions = {},
  ): Promise<RefreshOutcome> {
    // Radiance is a separate kind: no llama-swap bare queue, approval
    // hold, restart detection, or disk-catalog merge. Missing capabilities
    // use fallbacks; discovery never loads a model to fill them.
    if (state.instance.kind === "radiance") {
      return performRadianceRefresh(state, signal, register, options);
    }
    return performLlamaSwapRefresh(state, signal, register, options);
  }

  async function performRadianceRefresh(
    state: InstanceState,
    signal: AbortSignal | undefined,
    register: boolean,
    _options: RefreshOptions = {},
  ): Promise<RefreshOutcome> {
    const result = await discoverRadianceModelsDetailed({
      baseUrl: state.instance.baseUrl,
      apiKey: state.instance.apiKey,
      signal,
      timeoutMs: config.fetchTimeoutMs,
      log: debugLog,
    });
    if (result.error !== null) {
      state.lastError = result.error;
      return {
        instance: state.instance,
        models: [],
        newIds: [],
        changes: [],
        error: result.error,
        aborted: result.aborted,
        registered: false,
        held: false,
        mismatchPending: false,
      };
    }

    const models = toRadiancePiModels(result.entries, {
      contextWindowFallback: config.contextWindowFallback,
      maxTokensFallback: state.instance.maxTokens ?? 16_384,
      excludePattern: config.excludePattern,
    });
    const currentIds = new Set(models.map((model) => model.id));
    const changes: EffortChange[] = [];
    if (state.hasBaseline) {
      for (const model of models) {
        const oldSignature = state.previousSignatures.get(model.id);
        if (!oldSignature) continue;
        const newSignature = signature(model);
        if (!signaturesEqual(oldSignature, newSignature)) {
          changes.push({
            id: model.id,
            oldEfforts: oldSignature.efforts,
            newEfforts: newSignature.efforts,
            oldContextWindow: oldSignature.contextWindow,
            newContextWindow: newSignature.contextWindow,
          });
        }
      }
    }
    state.previousIds = currentIds;
    state.previousSignatures = new Map(models.map((model) => [model.id, signature(model)]));
    state.previousEnrichedIds = new Set(currentIds);
    state.hasBaseline = true;
    state.models = models;
    state.lastError = null;
    state.lastModelCount = models.length;
    state.servedFromCache = false;
    state.cacheAgeMs = 0;
    if (changes.length > 0) state.pendingChanges.push(...changes);

    if (register) {
      try {
        registerProvider(state, models);
      } catch (error) {
        const message = `Registration failed: ${errorMessage(error)}`;
        state.lastError = message;
        return {
          instance: state.instance,
          models,
          newIds: [],
          changes,
          error: message,
          aborted: false,
          registered: false,
          held: false,
          mismatchPending: false,
        };
      }
    }
    return {
      instance: state.instance,
      models,
      newIds: [],
      changes,
      error: null,
      aborted: false,
      registered: register,
      held: false,
      mismatchPending: false,
    };
  }

  async function performLlamaSwapRefresh(
    state: InstanceState,
    signal: AbortSignal | undefined,
    register: boolean,
    options: RefreshOptions = {},
  ): Promise<RefreshOutcome> {
    // Approval hold (case 1): serve the cached catalog without touching
    // the network until the user approves the metadata change.
    if (state.holdLive && !options.forceLive) {
      return {
        instance: state.instance,
        models: state.models,
        newIds: [],
        changes: [],
        error: null,
        aborted: false,
        registered: false,
        held: true,
        mismatchPending: true,
      };
    }

    const result = await discoverModelsDetailed({
      baseUrl: state.instance.baseUrl,
      signal,
      timeoutMs: config.fetchTimeoutMs,
      log: debugLog,
    });
    if (result.error !== null) {
      state.lastError = result.error;
      // Keep lastModelCount from the last success: /model still serves
      // that catalog, and the count must not read as "zero models".
      // On a fresh process with nothing in memory, restore the persisted
      // last-good snapshot so /model is not empty while llama-swap is down.
      if (state.models.length === 0) tryRestoreCache(state);
      return {
        instance: state.instance,
        models: [],
        newIds: [],
        changes: [],
        error: result.error,
        aborted: result.aborted,
        registered: false,
        held: state.holdLive,
        mismatchPending: false,
      };
    }

    const liveModels = toPiModelsFor(result.entries);
    const currentIds = new Set(liveModels.map((model) => model.id));
    const bareNow = new Set(
      firstEntriesById(result.entries)
        .filter((entry) => currentIds.has(entry.id) && !isEnrichedEntry(entry))
        .map((entry) => entry.id),
    );

    // First successful refresh: seed the diffing baseline from the
    // persisted snapshot when one exists, so changes since the last pi
    // session are detected instead of swallowed as a fresh baseline.
    if (!state.hasBaseline && !state.seededFromCache && config.persistCache) {
      state.cacheLoaded = true;
      const snapshot = loadCacheSnapshot(config.cacheFile, state.instance.baseUrl);
      if (snapshot) seedFromSnapshot(state, snapshot);
    }
    const isLater = state.hasBaseline || state.seededFromCache;
    const newIds = isLater
      ? liveModels.filter((model) => !state.previousIds.has(model.id)).map((model) => model.id)
      : [];
    const removedIds = isLater
      ? [...state.previousIds].filter((id) => !currentIds.has(id))
      : [];

    // Signature diffs only for models enriched in both snapshots: a live
    // bare entry is "unknown", not "changed" (llama-swap lost its
    // detection cache); case 2 handles that separately.
    const changes: EffortChange[] = [];
    if (isLater) {
      for (const model of liveModels) {
        const oldSignature = state.previousSignatures.get(model.id);
        if (!oldSignature || !state.previousEnrichedIds.has(model.id)) continue;
        const raw = result.entries.find((entry) => entry.id === model.id);
        if (!raw || !isEnrichedEntry(raw)) continue;
        const newSignature = signature(model);
        if (!signaturesEqual(oldSignature, newSignature)) {
          changes.push({
            id: model.id,
            oldEfforts: oldSignature.efforts,
            newEfforts: newSignature.efforts,
            oldContextWindow: oldSignature.contextWindow,
            newContextWindow: newSignature.contextWindow,
          });
        }
      }
    }

    // Case 2: same ID set as the snapshot and every previously-enriched
    // model is bare now — llama-swap likely restarted. Notify only.
    if (
      isLater &&
      newIds.length === 0 &&
      removedIds.length === 0 &&
      state.previousEnrichedIds.size > 0 &&
      [...state.previousEnrichedIds].every((id) => bareNow.has(id))
    ) {
      state.pendingRestartNotice = true;
    }

    const firstWithSnapshot = state.seededFromCache && !state.hasBaseline;
    // Case 1: metadata mismatch against the persisted snapshot — hold
    // live discovery and keep serving the cached catalog until the
    // user approves (session_start confirm or an explicit refresh).
    if (changes.length > 0 && firstWithSnapshot && !options.forceLive) {
      state.holdLive = true;
      state.pendingMismatch = changes;
      return {
        instance: state.instance,
        models: state.models,
        newIds,
        changes,
        error: null,
        aborted: false,
        registered: false,
        held: true,
        mismatchPending: true,
      };
    }

    // A bare live entry means the server has forgotten the metadata, not
    // that the last known values should be discarded. Use the last good
    // raw entry for registration/persistence, but keep diffing against the
    // raw live response above so this remains "unknown", not a signature
    // change. New bare IDs have no cached enriched entry and keep fallbacks.
    const catalogEntries = mergeBareEntriesWithSnapshot(result.entries, state.lastGoodSnapshot);
    const models = toPiModelsFor(catalogEntries);
    const discoveredAt = Date.now();
    state.lastGoodSnapshot = { discoveredAt, entries: catalogEntries };

    for (const id of [...state.pendingOfferIds]) {
      if (!currentIds.has(id)) state.pendingOfferIds.delete(id);
    }
    // Queue bare models. On the first refresh with a prior snapshot,
    // only new bare IDs queue (only-on-change; enriched→bare is the
    // notify-only restart case, bare-in-both was already offered).
    // Otherwise every bare model queues — promptedIds gates repeats.
    for (const entry of result.entries) {
      if (!currentIds.has(entry.id) || isEnrichedEntry(entry)) continue;
      if (firstWithSnapshot && !newIds.includes(entry.id)) continue;
      if (state.snapshotEnrichedIds.has(entry.id)) continue;
      state.pendingOfferIds.add(entry.id);
    }
    state.previousIds = currentIds;
    state.previousSignatures = new Map(liveModels.map((model) => [model.id, signature(model)]));
    state.previousEnrichedIds = enrichedVisibleIds(result.entries, currentIds);
    state.hasBaseline = true;
    state.models = models;
    state.lastError = null;
    state.lastModelCount = models.length;
    state.servedFromCache = false;
    state.cacheAgeMs = 0;
    if (changes.length > 0 && !options.forceLive) state.pendingChanges.push(...changes);
    if (options.forceLive) {
      state.holdLive = false;
      state.pendingMismatch = [];
    }
    if (config.persistCache) {
      // Case 4: dropped models leave the cache (and askedIds) with the
      // live catalog; a successful-but-empty discovery writes empty.
      pruneAskedIds(config.stateFile, state.instance.baseUrl, currentIds);
      saveCacheSnapshot(config.cacheFile, state.instance.baseUrl, catalogEntries, discoveredAt);
    }

    if (register) {
      try {
        registerProvider(state, models);
      } catch (error) {
        const message = `Registration failed: ${errorMessage(error)}`;
        state.lastError = message;
        return {
          instance: state.instance,
          models,
          newIds,
          changes,
          error: message,
          aborted: false,
          registered: false,
          held: false,
          mismatchPending: false,
        };
      }
    }

    return {
      instance: state.instance,
      models,
      newIds,
      changes,
      error: null,
      aborted: false,
      registered: register,
      held: false,
      mismatchPending: false,
    };
  }

  for (const instance of config.instances) {
    const state: InstanceState = {
      instance,
      models: [],
      previousIds: new Set(),
      previousSignatures: new Map(),
      previousEnrichedIds: new Set(),
      pendingOfferIds: new Set(),
      pendingChanges: [],
      promptedIds: new Set(),
      hasBaseline: false,
      seededFromCache: false,
      cacheLoaded: false,
      persistedSnapshot: null,
      lastGoodSnapshot: null,
      snapshotEnrichedIds: new Set(),
      holdLive: false,
      pendingMismatch: [],
      servedFromCache: false,
      cacheAgeMs: 0,
      pendingRestartNotice: false,
      lastError: null,
      lastModelCount: 0,
      lastOutcomeCategory: null,
      lastOutcomeAt: 0,
      refreshChain: Promise.resolve(),
    };
    states.set(instance.provider, state);

    let outcome: RefreshOutcome;
    try {
      outcome = await serializedRefresh(state, undefined, false);
    } catch (error) {
      const message = `Initial discovery failed: ${errorMessage(error)}`;
      state.lastError = message;
      outcome = {
        instance,
        models: [],
        newIds: [],
        changes: [],
        error: message,
        aborted: false,
        registered: false,
        held: false,
        mismatchPending: false,
      };
    }
    // Register whatever performRefresh left in state.models: live models,
    // the restored cache snapshot, or [] when neither exists.
    try {
      registerProvider(state, state.models);
    } catch (error) {
      state.lastError = `Registration failed: ${errorMessage(error)}`;
    }
  }

  return {
    states,
    config,
    getState: (provider) => states.get(provider),
    refreshInstance: async (instance, signal, options) => {
      const state = states.get(instance.provider);
      if (!state) {
        return {
          instance,
          models: [],
          newIds: [],
          changes: [],
          error: `Unknown provider: ${instance.provider}`,
          aborted: false,
          registered: false,
          held: false,
          mismatchPending: false,
        };
      }
      return serializedRefresh(state, signal, true, options);
    },
    refreshAll: async (signal, options) => {
      const outcomes: RefreshOutcome[] = [];
      for (const state of states.values()) {
        try {
          outcomes.push(await serializedRefresh(state, signal, true, options));
        } catch (error) {
          const message = `Refresh failed: ${errorMessage(error)}`;
          state.lastError = message;
          // Preserve lastModelCount (last good catalog still served).
          outcomes.push({
            instance: state.instance,
            models: [],
            newIds: [],
            changes: [],
            error: message,
            aborted: false,
            registered: false,
            held: false,
            mismatchPending: false,
          });
        }
      }
      return outcomes;
    },
  };
}
