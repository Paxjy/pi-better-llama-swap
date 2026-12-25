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
  loadRadianceCacheSnapshot,
  mergeBareEntriesWithSnapshot,
  mergeBareRadianceEntriesWithSnapshot,
  saveCacheSnapshot,
  saveRadianceCacheSnapshot,
  type CacheSnapshot,
  type RadianceCacheSnapshot,
} from "./cache.ts";
import { discoverModelsDetailed } from "./discover.ts";
import { isEnrichedEntry, toPiModels } from "./models.ts";
import type { PiModelConfig } from "./types.ts";
import {
  discoverRadianceModelsDetailed,
  isEnrichedRadianceEntry,
  toRadiancePiModels,
  type RadianceModelEntry,
} from "./radiance.ts";
import { pruneAskedIds } from "./setup.ts";
import { PROVIDER_KINDS } from "./providers.ts";
import type { InstanceConfig, InstanceKind, LlamaSwapModelEntry, ResolvedConfig } from "./types.ts";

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
   * `/harbor-refresh` and enrichment loads — explicit user actions. */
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
  /** Last known raw catalog, including enriched entries retained when a
   *  later live response is bare. Entry shapes are kind-specific; the
   *  refresh adapter casts through its own merge/load functions. */
  lastGoodSnapshot: { discoveredAt: number; entries: readonly unknown[] } | null;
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
function firstEntriesById<E extends { id: string }>(entries: readonly E[]): E[] {
  const seen = new Set<string>();
  const first: E[] = [];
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

/** Effort/context signature diffs against the previous baseline. The
 * `include` guard encodes each kind's rule for what counts as a change:
 * llama-swap requires the model to be enriched in both snapshots, while
 * Radiance diffs every previously-seen model. */
function signatureChanges(
  state: InstanceState,
  models: readonly PiModelConfig[],
  include: (model: PiModelConfig) => boolean,
): EffortChange[] {
  const changes: EffortChange[] = [];
  for (const model of models) {
    if (!include(model)) continue;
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
  return changes;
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
    state.lastGoodSnapshot = { discoveredAt: snapshot.discoveredAt, entries: snapshot.entries };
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

  function toRadiancePiModelsFor(state: InstanceState, entries: readonly RadianceModelEntry[]): PiModelConfig[] {
    return toRadiancePiModels([...entries], {
      contextWindowFallback: config.contextWindowFallback,
      maxTokensFallback: state.instance.maxTokens ?? PROVIDER_KINDS.radiance.defaultMaxTokens,
      excludePattern: "",
    });
  }

  /** Seed the Radiance diffing baseline from a persisted snapshot, so a
   * live refresh diffs against the previous session's catalog. */
  function seedRadianceFromSnapshot(state: InstanceState, snapshot: RadianceCacheSnapshot): void {
    const snapshotModels = toRadiancePiModelsFor(state, snapshot.entries);
    state.previousIds = new Set(snapshotModels.map((model) => model.id));
    state.previousSignatures = new Map(snapshotModels.map((model) => [model.id, signature(model)]));
    state.snapshotEnrichedIds = new Set(
      firstEntriesById(snapshot.entries).filter(isEnrichedRadianceEntry).map((entry) => entry.id),
    );
    state.previousEnrichedIds = new Set(state.previousIds);
    state.models = snapshotModels;
    state.lastModelCount = snapshotModels.length;
    state.lastGoodSnapshot = snapshot;
    state.seededFromCache = true;
    state.servedFromCache = true;
    state.cacheAgeMs = Math.max(0, Date.now() - snapshot.discoveredAt);
  }

  /** Consult the on-disk Radiance cache once per process. */
  function tryRestoreRadianceCache(state: InstanceState): void {
    if (state.cacheLoaded || !config.persistCache) return;
    state.cacheLoaded = true;
    const snapshot = loadRadianceCacheSnapshot(config.cacheFile, state.instance.baseUrl);
    if (!snapshot) return;
    seedRadianceFromSnapshot(state, snapshot);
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
        // On a fresh process with no in-memory catalog, fall back to the
        // persisted last-good snapshot (both kinds).
        if (state.models.length === 0) {
          REFRESH_ADAPTERS[state.instance.kind].restore(state);
        }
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

  /** Shared tail of a successful refresh for both kinds: record the new
   * baseline, queue pending changes (unless this was an explicit
   * force-live refresh), then register when asked. Kind-specific state
   * (previousEnrichedIds, cache persistence, hold reset) is set by the
   * caller before invoking this. */
  function finishSuccessfulRefresh(
    state: InstanceState,
    models: PiModelConfig[],
    register: boolean,
    changes: EffortChange[],
    newIds: string[],
    options: RefreshOptions = {},
    /** Models the effort signatures are taken from. The llama-swap path
     * diffs against the raw live catalog, not the cache-merged one, so
     * bare-then-filled entries stay "unknown" rather than "changed". */
    signatureModels: readonly PiModelConfig[] = models,
  ): RefreshOutcome {
    state.previousIds = new Set(models.map((model) => model.id));
    state.previousSignatures = new Map(signatureModels.map((model) => [model.id, signature(model)]));
    state.hasBaseline = true;
    state.models = models;
    state.lastError = null;
    state.lastModelCount = models.length;
    state.servedFromCache = false;
    state.cacheAgeMs = 0;
    if (changes.length > 0 && !options.forceLive) state.pendingChanges.push(...changes);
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

  /** Per-kind refresh adapter: discovery, mapping, enrichment predicate,
   * bare-entry merge, and cache seeding — plus the policy switches that
   * used to be encoded as two separate refresh functions. Dispatch is
   * by kind, never by a policy boolean. */
  interface RefreshAdapter<E extends { id: string }> {
    discover: (
      state: InstanceState,
      signal: AbortSignal | undefined,
    ) => Promise<{ entries: readonly E[]; error: string | null; aborted: boolean }>;
    map: (state: InstanceState, entries: readonly E[]) => PiModelConfig[];
    isEnriched: (entry: E) => boolean;
    merge: (
      entries: readonly E[],
      lastGood: { discoveredAt: number; entries: readonly unknown[] } | null,
    ) => E[];
    loadSnapshot: (state: InstanceState) => { discoveredAt: number; entries: readonly unknown[] } | null;
    saveSnapshot: (state: InstanceState, entries: readonly E[], discoveredAt: number) => void;
    seed: (state: InstanceState, snapshot: { discoveredAt: number; entries: readonly unknown[] }) => void;
    restore: (state: InstanceState) => void;
    /** Seed the baseline before discovery (Radiance) vs. after (llama-swap). */
    seedBeforeDiscovery: boolean;
    /** Signature diffs against raw live models (llama-swap) or the
     * cache-merged models (Radiance). */
    signatureBasis: "live" | "merged";
    /** Only diff models enriched in both snapshots. */
    requireEnrichedInBoth: boolean;
    /** Skip re-queuing IDs that were enriched in the persisted snapshot. */
    bareQueueExcludesSnapshotEnriched: boolean;
    restartDetection: boolean;
    pruneAskedIdsOnSuccess: boolean;
    enrichedIds: (state: InstanceState, entries: readonly E[], currentIds: Set<string>) => Set<string>;
  }

  const llamaSwapAdapter: RefreshAdapter<LlamaSwapModelEntry> = {
    discover: async (state, signal) => {
        const result = await discoverModelsDetailed({
          baseUrl: state.instance.baseUrl,
          signal,
          timeoutMs: config.fetchTimeoutMs,
          log: debugLog,
        });
        return { entries: result.entries, error: result.error, aborted: result.aborted };
      },
      map: (_state, entries) => toPiModelsFor(entries),
      isEnriched: (entry) => isEnrichedEntry(entry),
      merge: (entries, lastGood) =>
        mergeBareEntriesWithSnapshot(entries, lastGood ? (lastGood as unknown as CacheSnapshot) : null),
      loadSnapshot: (state) => loadCacheSnapshot(config.cacheFile, state.instance.baseUrl),
      saveSnapshot: (state: InstanceState, entries: readonly LlamaSwapModelEntry[], discoveredAt: number) => {
        saveCacheSnapshot(config.cacheFile, state.instance.baseUrl, entries, discoveredAt);
      },
      seed: (state, snapshot) => seedFromSnapshot(state, snapshot as unknown as CacheSnapshot),
      restore: tryRestoreCache,
      seedBeforeDiscovery: false,
      signatureBasis: "live",
      requireEnrichedInBoth: true,
      bareQueueExcludesSnapshotEnriched: true,
      restartDetection: true,
      pruneAskedIdsOnSuccess: true,
    enrichedIds: (_state, entries, currentIds) => enrichedVisibleIds(entries, currentIds),
  };

  const radianceAdapter: RefreshAdapter<RadianceModelEntry> = {
    discover: async (state, signal) => {
        const result = await discoverRadianceModelsDetailed({
          baseUrl: state.instance.baseUrl,
          apiKey: state.instance.apiKey,
          signal,
          timeoutMs: config.fetchTimeoutMs,
          log: debugLog,
        });
        return { entries: result.entries, error: result.error, aborted: result.aborted };
      },
      map: (state, entries) => toRadiancePiModelsFor(state, entries),
      isEnriched: (entry) => isEnrichedRadianceEntry(entry),
      merge: (entries, lastGood) =>
        mergeBareRadianceEntriesWithSnapshot(entries, lastGood ? (lastGood as unknown as RadianceCacheSnapshot) : null),
      loadSnapshot: (state) => loadRadianceCacheSnapshot(config.cacheFile, state.instance.baseUrl),
      saveSnapshot: (state: InstanceState, entries: readonly RadianceModelEntry[], discoveredAt: number) => {
        saveRadianceCacheSnapshot(config.cacheFile, state.instance.baseUrl, entries, discoveredAt);
      },
      seed: (state, snapshot) => seedRadianceFromSnapshot(state, snapshot as unknown as RadianceCacheSnapshot),
      restore: tryRestoreRadianceCache,
      seedBeforeDiscovery: true,
      signatureBasis: "merged",
      requireEnrichedInBoth: false,
      bareQueueExcludesSnapshotEnriched: true,
      restartDetection: false,
      pruneAskedIdsOnSuccess: false,
    enrichedIds: (_state: InstanceState, _entries: readonly RadianceModelEntry[], currentIds: Set<string>) => new Set(currentIds),
  };

  const REFRESH_ADAPTERS: Record<
    InstanceKind,
    RefreshAdapter<LlamaSwapModelEntry> | RefreshAdapter<RadianceModelEntry>
  > = {
    "llama-swap": llamaSwapAdapter,
    radiance: radianceAdapter,
  };

  async function performRefresh(
    state: InstanceState,
    signal: AbortSignal | undefined,
    register: boolean,
    options: RefreshOptions = {},
  ): Promise<RefreshOutcome> {
    const adapter = REFRESH_ADAPTERS[state.instance.kind] as RefreshAdapter<{ id: string }>;
    const descriptor = PROVIDER_KINDS[state.instance.kind];
    const hadBaseline = state.hasBaseline;

    // Approval hold (case 1): serve the cached catalog without touching
    // the network until the user approves the metadata change.
    if (descriptor.approvalHold && state.holdLive && !options.forceLive) {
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

    if (adapter.seedBeforeDiscovery && !state.hasBaseline && !state.cacheLoaded && config.persistCache) {
      state.cacheLoaded = true;
      const snapshot = adapter.loadSnapshot(state);
      if (snapshot) adapter.seed(state, snapshot);
    }

    const result = await adapter.discover(state, signal);
    if (result.error !== null) {
      state.lastError = result.error;
      // Keep lastModelCount from the last success: /model still serves
      // that catalog. On a fresh process with nothing in memory, restore
      // the persisted last-good snapshot so /model is not empty.
      if (state.models.length === 0) adapter.restore(state);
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

    const liveModels = adapter.map(state, result.entries);
    const currentIds = new Set(liveModels.map((model) => model.id));
    const bareNow = new Set(
      firstEntriesById(result.entries as readonly { id: string }[])
        .filter((entry) => currentIds.has(entry.id) && !adapter.isEnriched(entry))
        .map((entry) => entry.id),
    );

    // First successful refresh: seed the diffing baseline from the
    // persisted snapshot when one exists, so changes since the last pi
    // session are detected instead of swallowed as a fresh baseline.
    if (!adapter.seedBeforeDiscovery && !state.hasBaseline && !state.seededFromCache && config.persistCache) {
      state.cacheLoaded = true;
      const snapshot = adapter.loadSnapshot(state);
      if (snapshot) adapter.seed(state, snapshot);
    }
    const isLater = state.hasBaseline || state.seededFromCache;
    const newIds = isLater
      ? liveModels.filter((model) => !state.previousIds.has(model.id)).map((model) => model.id)
      : [];
    const removedIds = isLater
      ? [...state.previousIds].filter((id) => !currentIds.has(id))
      : [];

    // A bare live entry is "unknown", not "changed" (the server lost its
    // detection cache); restart detection handles that case separately.
    const liveChanges = isLater
      ? signatureChanges(state, liveModels, (model) => {
          if (!adapter.requireEnrichedInBoth) return true;
          const raw = (result.entries as readonly { id: string }[]).find((entry) => entry.id === model.id);
          return state.previousEnrichedIds.has(model.id) && !!raw && adapter.isEnriched(raw);
        })
      : [];

    // Case 2 (approval-hold kinds): same ID set as the snapshot and
    // every previously-enriched model is bare now — likely a restart.
    // Notify only.
    if (
      adapter.restartDetection &&
      isLater &&
      newIds.length === 0 &&
      removedIds.length === 0 &&
      state.previousEnrichedIds.size > 0 &&
      [...state.previousEnrichedIds].every((id) => bareNow.has(id))
    ) {
      state.pendingRestartNotice = true;
    }

    // `hadBaseline` is captured before any seeding: neither seed sets
    // hasBaseline (only finishSuccessfulRefresh does) — seededFromCache
    // alone means "this refresh is the first one with a prior snapshot".
    const firstWithSnapshot = state.seededFromCache && !hadBaseline;
    // Case 1: metadata mismatch against the persisted snapshot — hold
    // live discovery and keep serving the cached catalog until the
    // user approves (session_start confirm or an explicit refresh).
    if (descriptor.approvalHold && liveChanges.length > 0 && firstWithSnapshot && !options.forceLive) {
      state.holdLive = true;
      state.pendingMismatch = liveChanges;
      return {
        instance: state.instance,
        models: state.models,
        newIds,
        changes: liveChanges,
        error: null,
        aborted: false,
        registered: false,
        held: true,
        mismatchPending: true,
      };
    }

    // A bare live entry means the server has forgotten the metadata,
    // not that the last known values should be discarded. Use the last
    // good raw entry for registration/persistence, but keep diffing
    // against the raw live response above so this remains "unknown",
    // not a signature change. New bare IDs have no cached enriched
    // entry and keep fallbacks.
    const catalogEntries = adapter.merge(result.entries, state.lastGoodSnapshot);
    const models = adapter.map(state, catalogEntries);
    const discoveredAt = Date.now();
    state.lastGoodSnapshot = { discoveredAt, entries: catalogEntries };

    const changes = adapter.signatureBasis === "merged"
      ? (isLater ? signatureChanges(state, models, () => true) : [])
      : liveChanges;

    for (const id of [...state.pendingOfferIds]) {
      if (!currentIds.has(id)) state.pendingOfferIds.delete(id);
    }
    // Queue bare models. On the first refresh with a prior snapshot,
    // only new bare IDs queue (only-on-change; enriched→bare is the
    // notify-only restart case, bare-in-both was already offered).
    // Otherwise every bare model queues — promptedIds gates repeats.
    for (const entry of firstEntriesById(result.entries as readonly { id: string }[])) {
      if (!currentIds.has(entry.id) || adapter.isEnriched(entry)) continue;
      if (firstWithSnapshot && !newIds.includes(entry.id)) continue;
      if (adapter.bareQueueExcludesSnapshotEnriched && state.snapshotEnrichedIds.has(entry.id)) continue;
      state.pendingOfferIds.add(entry.id);
    }
    state.previousEnrichedIds = adapter.enrichedIds(state, result.entries, currentIds);
    if (options.forceLive) {
      state.holdLive = false;
      state.pendingMismatch = [];
    }
    if (config.persistCache) {
      // Case 4: dropped models leave the cache (and askedIds) with the
      // live catalog; a successful-but-empty discovery writes empty.
      if (adapter.pruneAskedIdsOnSuccess) {
        pruneAskedIds(config.stateFile, state.instance.baseUrl, currentIds);
      }
      adapter.saveSnapshot(state, catalogEntries, discoveredAt);
    }
    // Baseline bookkeeping is over `liveModels` (raw live), not the
    // cache-merged `models`, so bare-then-filled entries stay "unknown".
    return finishSuccessfulRefresh(
      state, models, register, changes, newIds, options,
      adapter.signatureBasis === "live" ? liveModels : models,
    );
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

    try {
      await serializedRefresh(state, undefined, false);
    } catch (error) {
      state.lastError = `Initial discovery failed: ${errorMessage(error)}`;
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
