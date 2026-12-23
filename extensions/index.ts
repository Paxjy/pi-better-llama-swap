/**
 * pi-better-llama-swap — extension entry point.
 *
 * Thin wiring only: load config, register providers, register commands.
 * All logic lives in `src/` so it can be unit-tested without pi.
 *
 * Lifecycle rules (see AGENTS.md):
 *  - The factory must not start timers, watchers, or sockets. Initial
 *    discovery is one-shot, awaited inside `registerProviders`.
 *  - Prompting for a consent-gated load lives in `session_start` and command
 *    handlers only — `refreshModels` has no `ctx.ui`.
 *  - On any failure, pi must still start; notify instead of throwing.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dirname } from "node:path";
import { DEFAULT_API_KEY, loadConfig, normalizeBaseUrl } from "../src/config.ts";
import { discoverModelsDetailed } from "../src/discover.ts";
import { enrichBatch, enrichModel, reprobeModel, type EnrichDeps } from "../src/enrich.ts";
import { loadModel, unloadModel, type LoadFailureReason } from "../src/load.ts";
import { isEnrichedEntry } from "../src/models.ts";
import { outcomeNotice, restartNotice } from "../src/notify.ts";
import {
  loadSetupState,
  markSetupDismissed,
  recordAskedIds,
  writeSettingsUrl,
} from "../src/setup.ts";
import { registerProviders, type EffortChange, type InstanceState, type ProvidersHandle } from "../src/register.ts";
import type { ResolvedConfig } from "../src/types.ts";

const NOTIFICATION_THROTTLE_MS = 60_000;
const UNLOAD_TIMEOUT_MS = 30_000;
const DIALOG_TIMEOUT_MS = 120_000;

function effortWordsFromMap(map: Record<string, string | null> | undefined): string[] {
  return Object.entries(map ?? {})
    .filter((entry): entry is [string, string] => typeof entry[1] === "string")
    .map(([level]) => level)
    .sort();
}

function formatEfforts(efforts: string[]): string {
  return efforts.length > 0 ? efforts.join(", ") : "none";
}

function formatChange(change: EffortChange): string {
  return (
    `${change.id}: efforts ${formatEfforts(change.oldEfforts)} → ${formatEfforts(change.newEfforts)}; ` +
    `context ${change.oldContextWindow} → ${change.newContextWindow}`
  );
}

export default async function (pi: ExtensionAPI): Promise<void> {
  let config: ResolvedConfig;
  try {
    // Config warnings (invalid URL, duplicate provider, bad regex) must
    // reach the user — loadConfig's log defaults to a no-op. Not gated on
    // verbose: a config mistake is a user-visible problem, not debug noise.
    config = loadConfig({
      log: (message) => console.error(`[pi-better-llama-swap] ${message}`),
    });
  } catch {
    // loadConfig is designed to fall back to defaults; if it ever throws,
    // still register the commands so the user gets a visible error.
    config = {
      instances: [{ baseUrl: "http://localhost:8080", provider: "llama-swap", apiKey: "llama-server" }],
      contextWindowFallback: 128_000,
      maxTokensFallback: 32_768,
      excludePattern: "",
      fetchTimeoutMs: 10_000,
      loadTimeoutMs: 300_000,
      maxParallelLoads: 1,
      verbose: false,
      promptLoad: true,
      persistCache: false,
      cacheFile: "",
      stateFile: "",
      explicitlyConfigured: false,
      hasInstances: false,
    };
  }

  const debugLog = (message: string): void => {
    if (config.verbose) console.error(`[pi-better-llama-swap] ${message}`);
  };

  let handle: ProvidersHandle | null = null;
  try {
    handle = await registerProviders(pi, config);
  } catch (error) {
    debugLog(`Initial registration failed: ${error instanceof Error ? error.message : "unknown error"}`);
    handle = null;
  }

  function drainChanges(ctx: ExtensionContext, state: InstanceState): void {
    if (state.pendingChanges.length === 0) return;
    const changes = state.pendingChanges.splice(0);
    for (const change of changes) {
      ctx.ui.notify(`llama-swap ${change.id} updated: ${formatChange(change)}`, "info");
    }
  }

  // Wording lives in the pure src/notify.ts; this applies the throttle.
  // Throttle by outcome *state* (error / empty / ok), not by message text:
  // HTTP 500 → ECONNREFUSED is still the same failure state and must not
  // re-notify, while a recovery (or a new failure after recovery) must
  // notify immediately. Within a state, re-notify only after the window.
  function notifyOutcome(ctx: ExtensionContext, state: InstanceState): void {
    const notice = outcomeNotice({
      provider: state.instance.provider,
      baseUrl: state.instance.baseUrl,
      lastError: state.lastError,
      lastModelCount: state.lastModelCount,
      hasBaseline: state.hasBaseline,
      servedFromCache: state.servedFromCache,
      cacheAgeMs: state.cacheAgeMs,
    });
    if (!notice) {
      state.lastOutcomeCategory = "ok";
      return;
    }
    const category = state.lastError ? "error" : "empty";
    const now = Date.now();
    if (
      state.lastOutcomeCategory === category &&
      now - state.lastOutcomeAt < NOTIFICATION_THROTTLE_MS
    ) {
      return;
    }
    state.lastOutcomeCategory = category;
    state.lastOutcomeAt = now;
    ctx.ui.notify(notice.message, notice.type);
  }

  /**
   * Wire the real handle into `src/enrich.ts`'s sequencing. The
   * keep-loaded decision (already loaded / currently selected) and the
   * load → refresh → unload ordering live in `enrichModel` itself.
   */
  function enrichDeps(
    state: InstanceState,
    signal: AbortSignal | undefined,
  ): EnrichDeps | null {
    if (!handle) return null;
    const activeHandle = handle;
    return {
      baseUrl: state.instance.baseUrl,
      apiKey: state.instance.apiKey,
      fetchTimeoutMs: config.fetchTimeoutMs,
      loadTimeoutMs: config.loadTimeoutMs,
      unloadTimeoutMs: UNLOAD_TIMEOUT_MS,
      signal,
      log: debugLog,
      load: loadModel,
      unload: unloadModel,
      discover: discoverModelsDetailed,
      refresh: (refreshSignal?: AbortSignal) =>
        // An enrichment load is an explicit user action: apply live
        // discovery even if a metadata-change hold is pending.
        activeHandle.refreshInstance(state.instance, refreshSignal, { forceLive: true }),
    };
  }

  /**
   * After a successful enrichment load, re-check the raw entry: if the
   * server still reports no metadata at all, the upstream does not
   * autodetect (engine-independent — no upstream is named or probed).
   * Notify with the two real remedies instead of staying silent.
   * Discovery errors or a missing entry stay quiet: never guess.
   */
  async function notifyIfStillBare(
    ctx: ExtensionContext,
    state: InstanceState,
    modelId: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const raw = await discoverModelsDetailed({
      baseUrl: state.instance.baseUrl,
      signal,
      timeoutMs: config.fetchTimeoutMs,
      log: debugLog,
    });
    if (raw.error) return;
    const entry = raw.entries.find((candidate) => candidate.id === modelId);
    if (!entry || isEnrichedEntry(entry)) return;
    ctx.ui.notify(
      `llama-swap ${modelId}: loaded, but the server reported no effort or context data ` +
        `(non-autodetect upstream). Pin capabilities (context, reasoning_efforts) in ` +
        `llama-swap's config.yaml, or add a models.json modelOverride — ` +
        `see docs/troubleshooting.md.`,
      "info",
    );
  }

  /**
   * Reason-specific notification for a failed load, from the outcome's
   * recorded reason. Returns null when no reason was recorded (e.g. the
   * load succeeded but the refresh did not) — callers fall back to a
   * generic message. Caller aborts are filtered out by callers before
   * this runs: nothing useful to say when the session is ending.
   */
  function loadFailureNotification(
    modelId: string,
    outcome: { loadFailure?: LoadFailureReason; loadStatus?: number },
  ): string | null {
    switch (outcome.loadFailure) {
      case "timeout":
        return (
          `llama-swap: load of ${modelId} timed out after ` +
          `${Math.round(config.loadTimeoutMs / 1000)}s — skipped`
        );
      case "http":
        return `llama-swap: failed to load ${modelId} (HTTP ${outcome.loadStatus ?? "error"}) — skipped`;
      case "network":
        return `llama-swap: failed to load ${modelId} (connection error) — skipped`;
      default:
        return null;
    }
  }

  function notifyUnloadFailed(ctx: ExtensionContext, modelId: string): void {
    ctx.ui.notify(`llama-swap: ${modelId} may still be loaded — unload failed`, "warning");
  }

  /** Provider IDs with an enrichment batch currently running. */
  const batchesInFlight = new Set<string>();

  /**
   * Two-step consent flow shared by the session-start prompt and the
   * on-demand `/llama-swap-load` command: first choose *which* models
   * (all / individually / skip), then — when two or more were chosen —
   * *how* (sequential vs parallel; the configured default is listed
   * first, and a dismissed dialog keeps it, with a notice). Dialogs
   * auto-dismiss after 120s so a forgotten prompt never hangs the
   * session. `markPrompted` is true only for the session-start path:
   * prompt at most once per model ID per extension instance.
   */
  async function selectAndEnrich(
    ctx: ExtensionContext,
    state: InstanceState,
    ids: string[],
    options: { markPrompted: boolean; onSkipped?: (ids: string[]) => void },
  ): Promise<void> {
    if (!handle || ids.length === 0 || !ctx.hasUI) return;
    if (batchesInFlight.has(state.instance.provider)) {
      ctx.ui.notify(
        `llama-swap: an enrichment batch for ${state.instance.provider} is already running`,
        "warning",
      );
      return;
    }
    const deps = enrichDeps(state, ctx.signal);
    if (!deps) {
      ctx.ui.notify("llama-swap: extension failed to initialize", "error");
      return;
    }

    let mode: string | undefined;
    try {
      mode = await ctx.ui.select(
        "Load models to discover context/efforts?",
        [`Load all (${ids.length})`, "Choose individually", "Skip all"],
        { timeout: DIALOG_TIMEOUT_MS },
      );
    } catch {
      // Prompt at most once per model ID per extension instance — mark all, so a
      // repeated failure does not nag.
      if (options.markPrompted) {
        for (const id of ids) state.promptedIds.add(id);
        options.onSkipped?.(ids);
      }
      ctx.ui.notify("llama-swap: load prompt failed", "warning");
      return;
    }
    if (mode === undefined || mode === "Skip all") {
      if (options.markPrompted) {
        for (const id of ids) state.promptedIds.add(id);
        options.onSkipped?.(ids);
      }
      ctx.ui.notify(
        "llama-swap: left models unloaded; context/efforts will be discovered on first use.",
        "info",
      );
      return;
    }

    let selected: string[];
    if (mode === "Choose individually") {
      selected = [];
      for (const id of ids) {
        let loadIt = false;
        try {
          loadIt = await ctx.ui.confirm(
            `Load ${id}?`,
            `Loading ${id} once makes llama-swap discover its context size and reasoning ` +
              `efforts. The load can take minutes and pin GPU/RAM until TTL; it will be ` +
              `unloaded again afterwards. Load now?`,
            { timeout: DIALOG_TIMEOUT_MS },
          );
        } catch {
          loadIt = false;
        }
        if (loadIt) selected.push(id);
      }
      // All were offered; do not nag again this session. The ones the user
      // declined count as skipped for the persistent asked flag.
      if (options.markPrompted) {
        for (const id of ids) state.promptedIds.add(id);
        options.onSkipped?.(ids.filter((id) => !selected.includes(id)));
      }
      if (selected.length === 0) {
        ctx.ui.notify("llama-swap: no models selected; left unloaded.", "info");
        return;
      }
    } else {
      selected = [...ids];
    }

    // Parallel loads fight over GPU/RAM and evict each other in
    // llama-swap, so sequential is the safe default; the user may
    // override here or via config/env.
    let maxParallel = config.maxParallelLoads;
    if (selected.length >= 2) {
      const parallelCount = Math.max(2, config.maxParallelLoads);
      const sequentialLabel = `Sequentially (1 at a time)${config.maxParallelLoads === 1 ? " — default" : ""}`;
      const parallelLabel = `In parallel (up to ${parallelCount})${config.maxParallelLoads > 1 ? " — default" : ""}`;
      let choice: string | undefined;
      try {
        choice = await ctx.ui.select(
          `Load ${selected.length} models: how?`,
          config.maxParallelLoads > 1
            ? [parallelLabel, sequentialLabel]
            : [sequentialLabel, parallelLabel],
          { timeout: DIALOG_TIMEOUT_MS },
        );
      } catch {
        // The user already chose the models; do not offer them again
        // in this session if the second dialog fails.
        if (options.markPrompted) for (const id of selected) state.promptedIds.add(id);
        ctx.ui.notify("llama-swap: parallelism prompt failed", "warning");
        return;
      }
      if (choice === undefined) {
        ctx.ui.notify(`llama-swap: using default parallelism (${config.maxParallelLoads})`, "info");
      } else if (choice.startsWith("In parallel")) {
        maxParallel = parallelCount;
      } else {
        maxParallel = 1;
      }
    }

    batchesInFlight.add(state.instance.provider);
    try {
      const outcomes = await enrichBatch(
        deps,
        selected,
        ctx.model?.id,
        maxParallel,
        (position, total, modelId) => {
          ctx.ui.setStatus("llama-swap", `Loading ${position + 1}/${total}: ${modelId}`);
        },
      );
      for (let index = 0; index < selected.length; index += 1) {
        const id = selected[index];
        const outcome = outcomes[index];
        if (options.markPrompted) state.promptedIds.add(id);
        if (outcome.unloadFailed) notifyUnloadFailed(ctx, id);
        if (outcome.preCheckError) {
          ctx.ui.notify(
            `llama-swap: could not check whether ${id} was already loaded ` +
              `(${outcome.preCheckError}); probe skipped`,
            "warning",
          );
        } else if (!outcome.ok) {
          if (outcome.loadFailure !== "aborted") {
            ctx.ui.notify(
              loadFailureNotification(id, outcome) ??
                `llama-swap: load of ${id} did not refresh the catalog — skipped`,
              "error",
            );
          }
        } else {
          await notifyIfStillBare(ctx, state, id, ctx.signal);
        }
      }
    } catch {
      ctx.ui.notify("llama-swap: enrichment batch failed", "error");
      if (options.markPrompted) for (const id of selected) state.promptedIds.add(id);
    } finally {
      batchesInFlight.delete(state.instance.provider);
      ctx.ui.setStatus("llama-swap", undefined);
    }
  }

  async function promptNewModels(state: InstanceState, ctx: ExtensionContext): Promise<void> {
    if (!config.promptLoad || !handle) return;
    let unprompted = [...state.pendingOfferIds].filter((id) => !state.promptedIds.has(id));
    // Skipped new IDs stay skipped across pi restarts (persisted asked
    // flag); only consulted when the cache is on.
    if (config.persistCache) {
      const asked = new Set(loadSetupState(config.stateFile).askedIds[state.instance.baseUrl] ?? []);
      unprompted = unprompted.filter((id) => !asked.has(id));
    }
    if (unprompted.length === 0 || !ctx.hasUI) return;
    await selectAndEnrich(ctx, state, unprompted, {
      markPrompted: true,
      onSkipped: config.persistCache
        ? (ids) => {
            recordAskedIds(config.stateFile, state.instance.baseUrl, ids);
          }
        : undefined,
    });
  }

  /**
   * First-start setup popup: ask for the base URL when nothing explicit
   * is configured (the localhost default does not count). The apiKey is
   * never asked for — users set it with pi's `/login` (auth.json);
   * `loadConfig` picks it up read-only. Skipping is remembered so the
   * popup does not reappear. Saving re-registers from a fresh config.
   */
  async function runSetup(ctx: ExtensionContext, options: { force?: boolean } = {}): Promise<void> {
    if (!handle || !ctx.hasUI) return;
    if (handle.config.hasInstances) {
      if (options.force) {
        ctx.ui.notify("llama-swap: base URL is set via the instances list in settings.json", "info");
      }
      return;
    }
    if (!options.force) {
      if (handle.config.explicitlyConfigured) return;
      if (loadSetupState(handle.config.stateFile).setupDismissed) return;
    }
    const current = handle.config.instances[0]?.baseUrl;
    let input: string | undefined;
    try {
      input = await ctx.ui.input(
        "llama-swap base URL",
        current ?? "http://localhost:8080",
        { timeout: DIALOG_TIMEOUT_MS },
      );
    } catch {
      input = undefined;
    }
    if (input === undefined || input.trim() === "") {
      markSetupDismissed(handle.config.stateFile);
      ctx.ui.notify("llama-swap: kept current configuration", "info");
      return;
    }
    const normalized = normalizeBaseUrl(input);
    if (!normalized) {
      ctx.ui.notify(`llama-swap: invalid base URL "${input}" — kept current configuration`, "warning");
      return;
    }
    if (normalized === current) {
      markSetupDismissed(handle.config.stateFile);
      ctx.ui.notify(`llama-swap: already configured for ${normalized}`, "info");
      return;
    }
    const result = writeSettingsUrl(dirname(handle.config.stateFile), normalized);
    if (!result.ok) {
      ctx.ui.notify(`llama-swap: setup failed — ${result.error}`, "error");
      return;
    }
    const previousHandle = handle;
    try {
      const nextConfig = loadConfig({
        log: (message) => console.error(`[pi-better-llama-swap] ${message}`),
      });
      handle = await registerProviders(pi, nextConfig);
      config = nextConfig;
    } catch {
      handle = previousHandle;
      ctx.ui.notify("llama-swap: setup saved, but re-registration failed", "error");
      return;
    }
    ctx.ui.notify(`llama-swap: base URL set to ${normalized}`, "info");
    if (handle.config.instances[0]?.apiKey === DEFAULT_API_KEY) {
      ctx.ui.notify(
        "llama-swap: no API key configured — run /login llama-swap to set one (local servers ignore it)",
        "info",
      );
    }
  }

  /** Case 1 approval: live metadata differs from the cached snapshot.
   * Yes applies it; no keeps serving the cached catalog until the next
   * start or an explicit `/llama-swap-refresh`. */
  async function confirmMismatchApproval(
    ctx: ExtensionContext,
    state: InstanceState,
    changes: EffortChange[],
  ): Promise<void> {
    if (!handle || changes.length === 0) return;
    let approved = false;
    try {
      approved = await ctx.ui.confirm(
        "llama-swap metadata changed",
        `llama-swap reports different context/efforts than last session:\n` +
          changes.map(formatChange).join("\n") +
          `\n\nRefresh /model to the live metadata? (No keeps the last known catalog.)`,
        { timeout: DIALOG_TIMEOUT_MS },
      );
    } catch {
      approved = false;
    }
    if (!approved) {
      ctx.ui.notify(
        "llama-swap: keeping last known metadata; /llama-swap-refresh to apply live",
        "info",
      );
      return;
    }
    await handle.refreshInstance(state.instance, ctx.signal, { forceLive: true });
    ctx.ui.notify("llama-swap: refreshed to live metadata", "info");
  }

  /**
   * On-demand re-offer of every still-bare model (never loaded, or
   * loaded by a non-autodetect upstream), regardless of `promptLoad`.
   * One raw discovery per instance + the engine-independent
   * `isEnrichedEntry` shape check; no prompted-ID bookkeeping.
   */
  async function runLoadCommand(ctx: ExtensionContext): Promise<void> {
    if (!handle) {
      ctx.ui.notify("llama-swap: extension failed to initialize", "error");
      return;
    }
    if (!ctx.hasUI) {
      ctx.ui.notify("llama-swap: /llama-swap-load needs an interactive UI", "warning");
      return;
    }
    for (const state of handle.states.values()) {
      const raw = await discoverModelsDetailed({
        baseUrl: state.instance.baseUrl,
        signal: ctx.signal,
        timeoutMs: config.fetchTimeoutMs,
        log: debugLog,
      });
      if (raw.error) {
        ctx.ui.notify(`${state.instance.provider}: ${raw.error}`, "error");
        continue;
      }
      const bare = raw.entries.filter((entry) => !isEnrichedEntry(entry)).map((entry) => entry.id);
      if (bare.length === 0) {
        ctx.ui.notify(`${state.instance.provider}: all models already discovered`, "info");
      } else {
        await selectAndEnrich(ctx, state, bare, { markPrompted: false });
      }
    }
  }

  pi.registerCommand("llama-swap-refresh", {
    description: "Re-discover models from llama-swap and re-register providers",
    handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
      if (!handle) {
        ctx.ui.notify("llama-swap: extension failed to initialize", "error");
        return;
      }
      // An explicit refresh is approval for any pending metadata hold.
      const outcomes = await handle.refreshAll(ctx.signal, { forceLive: true });
      for (const outcome of outcomes) {
        const state = handle.getState(outcome.instance.provider);
        if (!state) continue;
        if (outcome.error) {
          ctx.ui.notify(`${outcome.instance.provider}: ${outcome.error}`, "error");
        } else {
          ctx.ui.notify(
            `${outcome.instance.provider}: ${outcome.models.length} model(s) discovered`,
            "info",
          );
          drainChanges(ctx, state);
        }
      }
    },
  });

  pi.registerCommand("llama-swap-setup", {
    description: "Configure the llama-swap base URL (writes settings.json; api key via /login)",
    handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
      await runSetup(ctx, { force: true });
    },
  });

  pi.registerCommand("llama-swap-load", {
    description: "Load bare models (no context/efforts yet) to discover their metadata",
    handler: async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
      await runLoadCommand(ctx);
    },
  });

  pi.registerCommand("llama-swap-reprobe", {
    description: "Re-probe one model (unload → load → rediscover → unload)",
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      if (!handle) {
        ctx.ui.notify("llama-swap: extension failed to initialize", "error");
        return;
      }
      const modelId = args.trim();
      if (!modelId) {
        ctx.ui.notify("Usage: /llama-swap-reprobe <modelId>", "error");
        return;
      }
      // Validate existence first (discovery only) — never load an unknown
      // ID. Use raw discovery, not state.models: a failed refresh preserves
      // the last good catalog, so a removed model would still "validate"
      // against stale state and get loaded anyway.
      let state: InstanceState | undefined;
      let sawDiscoveryError = false;
      for (const candidate of handle.states.values()) {
        const raw = await discoverModelsDetailed({
          baseUrl: candidate.instance.baseUrl,
          signal: ctx.signal,
          timeoutMs: config.fetchTimeoutMs,
          log: debugLog,
        });
        if (raw.error) {
          sawDiscoveryError = true;
          ctx.ui.notify(`${candidate.instance.provider}: ${raw.error}`, "error");
          continue;
        }
        if (raw.entries.some((entry) => entry.id === modelId)) {
          state = candidate;
          break;
        }
      }
      if (!state && !sawDiscoveryError) {
        ctx.ui.notify(`llama-swap: unknown model "${modelId}"`, "error");
      }
      if (!state) return;
      const activeHandle = handle;
      const result = await reprobeModel(
        {
          baseUrl: state.instance.baseUrl,
          apiKey: state.instance.apiKey,
          loadTimeoutMs: config.loadTimeoutMs,
          unloadTimeoutMs: UNLOAD_TIMEOUT_MS,
          signal: ctx.signal,
          log: debugLog,
          load: loadModel,
          unload: unloadModel,
          refresh: (refreshSignal?: AbortSignal) =>
            activeHandle.refreshInstance(state.instance, refreshSignal, { forceLive: true }),
        },
        modelId,
      );
      if (!result.loaded) {
        if (!result.unloadOk && result.loadFailure !== "aborted") {
          notifyUnloadFailed(ctx, modelId);
        }
        if (result.loadFailure !== "aborted") {
          ctx.ui.notify(
            loadFailureNotification(modelId, result) ??
              `llama-swap: failed to load ${modelId} for reprobe`,
            "error",
          );
        }
        return;
      }
      if (!result.unloadOk) {
        ctx.ui.notify(`llama-swap: reprobed ${modelId} but unload failed`, "warning");
      }
      if (result.refreshError) {
        ctx.ui.notify(`llama-swap: reprobe refresh failed for ${modelId}`, "error");
        return;
      }
      const model = result.models.find((entry) => entry.id === modelId);
      if (!model) {
        ctx.ui.notify(`llama-swap: ${modelId} missing after reprobe`, "warning");
        return;
      }
      ctx.ui.notify(
        `llama-swap ${modelId}: efforts ${formatEfforts(effortWordsFromMap(model.thinkingLevelMap))}; context ${model.contextWindow}`,
        "info",
      );
    },
  });

  pi.registerCommand("llama-swap-context", {
    description: "Show or fetch one model's context size (loads bare models only with confirmation)",
    handler: async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
      if (!handle) {
        ctx.ui.notify("llama-swap: extension failed to initialize", "error");
        return;
      }
      const modelId = args.trim();
      if (!modelId) {
        ctx.ui.notify("Usage: /llama-swap-context <modelId>", "error");
        return;
      }
      await handle.refreshAll(ctx.signal);
      let target: InstanceState | undefined;
      for (const state of handle.states.values()) {
        if (state.models.some((model) => model.id === modelId)) {
          target = state;
          break;
        }
      }
      if (!target) {
        ctx.ui.notify(`llama-swap: unknown model "${modelId}"`, "error");
        return;
      }
      const state = target;
      const raw = await discoverModelsDetailed({
        baseUrl: state.instance.baseUrl,
        signal: ctx.signal,
        timeoutMs: config.fetchTimeoutMs,
        log: debugLog,
      });
      if (raw.error) {
        ctx.ui.notify(`llama-swap: ${raw.error}`, "error");
        return;
      }
      const entry = raw.entries.find((candidate) => candidate.id === modelId);
      if (!entry) {
        ctx.ui.notify(`llama-swap: unknown model "${modelId}"`, "error");
        return;
      }
      if (isEnrichedEntry(entry)) {
        const model = state.models.find((candidate) => candidate.id === modelId);
        ctx.ui.notify(
          `llama-swap ${modelId}: context ${model?.contextWindow ?? config.contextWindowFallback} (already discovered)`,
          "info",
        );
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify(`llama-swap ${modelId}: no context reported yet; load it once to discover`, "warning");
        return;
      }
      let confirmed = false;
      try {
        confirmed = await ctx.ui.confirm(
          "Fetch context size?",
          `Model ${modelId} has no context size reported yet. Loading it once lets llama-swap ` +
            `discover its context (the load can take a while and pin GPU/RAM until TTL). ` +
            `It will be unloaded again afterwards. Load now?`,
          { timeout: DIALOG_TIMEOUT_MS },
        );
      } catch {
        ctx.ui.notify("llama-swap: context prompt failed", "warning");
        return;
      }
      if (!confirmed) {
        ctx.ui.notify(`llama-swap: left ${modelId} unloaded`, "info");
        return;
      }
      const deps = enrichDeps(state, ctx.signal);
      const outcome = deps ? await enrichModel(deps, modelId, ctx.model?.id) : { ok: false };
      if (outcome.unloadFailed) notifyUnloadFailed(ctx, modelId);
      if (outcome.preCheckError) {
        ctx.ui.notify(
          `llama-swap: could not check whether ${modelId} was already loaded ` +
            `(${outcome.preCheckError}); probe skipped`,
          "warning",
        );
        return;
      }
      if (!outcome.ok) {
        if (outcome.loadFailure !== "aborted") {
          ctx.ui.notify(
            loadFailureNotification(modelId, outcome) ??
              `llama-swap: failed to fetch context for ${modelId}`,
            "error",
          );
        }
        return;
      }
      const model = state.models.find((candidate) => candidate.id === modelId);
      ctx.ui.notify(
        `llama-swap ${modelId}: context ${model?.contextWindow ?? config.contextWindowFallback}`,
        "info",
      );
      await notifyIfStillBare(ctx, state, modelId, ctx.signal);
    },
  });

  pi.on("session_start", async (_event, ctx: ExtensionContext): Promise<void> => {
    if (!handle) {
      ctx.ui.notify("llama-swap: extension failed to initialize", "error");
      return;
    }
    await runSetup(ctx);
    if (!handle) {
      ctx.ui.notify("llama-swap: extension failed to initialize", "error");
      return;
    }
    const outcomes = await handle.refreshAll(ctx.signal);
    for (const outcome of outcomes) {
      const state = handle.getState(outcome.instance.provider);
      if (!state) continue;
      if (outcome.mismatchPending && ctx.hasUI) {
        await confirmMismatchApproval(ctx, state, state.pendingMismatch);
      }
      notifyOutcome(ctx, state);
      drainChanges(ctx, state);
      if (state.pendingRestartNotice && !outcome.error) {
        state.pendingRestartNotice = false;
        const notice = restartNotice(state.instance.provider);
        ctx.ui.notify(notice.message, notice.type);
      }
      await promptNewModels(state, ctx);
    }
  });
}
