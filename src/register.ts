/**
 * pi-facing registration: turn a ResolvedConfig into `pi.registerProvider`
 * calls. This is the only module (besides `extensions/index.ts`) allowed to
 * import pi types.
 *
 * Rules:
 *  - Use `refreshModels` (live discovery) — never persist the catalog.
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
import { discoverModelsDetailed } from "./discover.ts";
import { toPiModels, type PiModelConfig } from "./models.ts";
import type { InstanceConfig, ResolvedConfig } from "./types.ts";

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
  pendingNewIds: Set<string>;
  pendingChanges: EffortChange[];
  promptedIds: Set<string>;
  hasBaseline: boolean;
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
  refreshInstance(
    instance: InstanceConfig,
    signal?: AbortSignal,
  ): Promise<RefreshOutcome>;
  refreshAll(signal?: AbortSignal): Promise<RefreshOutcome[]>;
  getState(provider: string): InstanceState | undefined;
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
    if (config.verbose) console.error(`[pi-better-llama-swap] ${message}`);
  };
  const states = new Map<string, InstanceState>();

  /**
   * Run `performRefresh` serialized per instance: each call starts only
   * after the previous one for this state has settled, so concurrent
   * refreshes (parallel enrichment, pi's own refresh racing a command)
   * never diff against stale bookkeeping or re-register concurrently.
   */
  function serializedRefresh(
    state: InstanceState,
    signal: AbortSignal | undefined,
    register: boolean,
  ): Promise<RefreshOutcome> {
    const run = state.refreshChain.then(() => performRefresh(state, signal, register));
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
      // true) refreshes live afterwards.
      if (!context.allowNetwork) return state.models;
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
  ): Promise<RefreshOutcome> {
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
      return {
        instance: state.instance,
        models: [],
        newIds: [],
        changes: [],
        error: result.error,
        aborted: result.aborted,
        registered: false,
      };
    }

    const models = toPiModels(result.entries, {
      contextWindowFallback: config.contextWindowFallback,
      maxTokensFallback: config.maxTokensFallback,
      excludePattern: config.excludePattern,
    });
    const currentIds = new Set(models.map((model) => model.id));
    const isLater = state.hasBaseline;
    const newIds = isLater
      ? models.filter((model) => !state.previousIds.has(model.id)).map((model) => model.id)
      : [];

    const changes: EffortChange[] = [];
    if (isLater) {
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

    for (const id of [...state.pendingNewIds]) {
      if (!currentIds.has(id)) state.pendingNewIds.delete(id);
    }
    if (isLater) {
      for (const id of newIds) state.pendingNewIds.add(id);
    }
    state.previousIds = currentIds;
    state.previousSignatures = new Map(models.map((model) => [model.id, signature(model)]));
    state.hasBaseline = true;
    state.models = models;
    state.lastError = null;
    state.lastModelCount = models.length;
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
          newIds,
          changes,
          error: message,
          aborted: false,
          registered: false,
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
    };
  }

  for (const instance of config.instances) {
    const state: InstanceState = {
      instance,
      models: [],
      previousIds: new Set(),
      previousSignatures: new Map(),
      pendingNewIds: new Set(),
      pendingChanges: [],
      promptedIds: new Set(),
      hasBaseline: false,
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
      };
    }
    try {
      registerProvider(state, outcome.models);
    } catch (error) {
      state.lastError = `Registration failed: ${errorMessage(error)}`;
    }
  }

  return {
    states,
    getState: (provider) => states.get(provider),
    refreshInstance: async (instance, signal) => {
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
        };
      }
      return serializedRefresh(state, signal, true);
    },
    refreshAll: async (signal) => {
      const outcomes: RefreshOutcome[] = [];
      for (const state of states.values()) {
        try {
          outcomes.push(await serializedRefresh(state, signal, true));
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
          });
        }
      }
      return outcomes;
    },
  };
}
