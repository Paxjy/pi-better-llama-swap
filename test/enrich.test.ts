/**
 * Tests for src/enrich.ts — load/unload sequencing with injected fakes.
 * No fetch, no network, no pi: `load` / `unload` / `discover` / `refresh`
 * are recording stubs, so the keep-loaded decision matrix and the
 * unload-in-finally guarantees are checked statically.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  enrichBatch,
  enrichModel,
  reprobeModel,
  type EnrichDeps,
  type ReprobeDeps,
} from "../src/enrich.ts";
import type { RadianceModelEntry } from "../src/radiance.ts";
import type { LlamaSwapModelEntry } from "../src/types.ts";
import type { LoadFailureReason } from "../src/load.ts";

interface Behavior {
  /** Entries the pre-check discovery returns. */
  entries?: LlamaSwapModelEntry[];
  /** Error the pre-check discovery reports (entries ignored). */
  discoverError?: string | null;
  loadResult?: boolean;
  /** Failure reason the load fake reports when `loadResult` is false. */
  loadReason?: LoadFailureReason;
  unloadResult?: boolean;
  /** Error the refresh reports. */
  refreshError?: string | null;
  /** Throw from refresh instead of returning. */
  refreshThrows?: boolean;
}

function entry(id: string, status?: "loaded" | "unloaded"): LlamaSwapModelEntry {
  return status ? { id, status: { value: status } } : { id };
}

/**
 * Build EnrichDeps whose fakes record call order (e.g. "load:X",
 * "refresh", "unload:X") and the options each was called with.
 */
function makeEnrichDeps(behavior: Behavior = {}) {
  const calls: string[] = [];
  const loadCalls: Record<string, unknown>[] = [];
  const unloadCalls: Record<string, unknown>[] = [];
  const discoverCalls: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const deps: EnrichDeps<LlamaSwapModelEntry> = {
    baseUrl: "http://localhost:8080",
    apiKey: "k",
    fetchTimeoutMs: 1000,
    loadTimeoutMs: 5000,
    unloadTimeoutMs: 2000,
    log: (message) => logs.push(message),
    load: async (options) => {
      calls.push(`load:${options.modelId}`);
      loadCalls.push(options as unknown as Record<string, unknown>);
      if (behavior.loadResult === false) {
        const reason = behavior.loadReason ?? "http";
        return reason === "http"
          ? { ok: false, reason, status: 500 }
          : { ok: false, reason };
      }
      return { ok: true };
    },
    unload: async (options) => {
      calls.push(`unload:${options.modelId}`);
      unloadCalls.push(options as unknown as Record<string, unknown>);
      return behavior.unloadResult === false
        ? { ok: false, reason: "http", status: 500 }
        : { ok: true };
    },
    discover: async (options) => {
      calls.push("discover");
      discoverCalls.push(options as unknown as Record<string, unknown>);
      return {
        entries: behavior.entries ?? [],
        error: behavior.discoverError ?? null,
        aborted: false,
      };
    },
    wasLoadedBefore: (entries, modelId) =>
      entries.some((entry) => entry.id === modelId && entry.status?.value === "loaded"),
    unloadKind: "llama-swap",
    refresh: async () => {
      calls.push("refresh");
      if (behavior.refreshThrows) throw new Error("refresh boom");
      return { error: behavior.refreshError ?? null, models: [] };
    },
  };
  return { deps, calls, loadCalls, unloadCalls, discoverCalls, logs };
}

function makeReprobeDeps(behavior: Behavior = {}) {
  const { deps: enrichDeps, calls, loadCalls, unloadCalls, logs } =
    makeEnrichDeps(behavior);
  const deps: ReprobeDeps = {
    unloadKind: "llama-swap",
    baseUrl: enrichDeps.baseUrl,
    apiKey: enrichDeps.apiKey,
    loadTimeoutMs: enrichDeps.loadTimeoutMs,
    unloadTimeoutMs: enrichDeps.unloadTimeoutMs,
    log: enrichDeps.log,
    load: enrichDeps.load,
    unload: enrichDeps.unload,
    refresh: enrichDeps.refresh,
  };
  return { deps, calls, loadCalls, unloadCalls, logs };
}

interface RadianceBehavior {
  entries?: RadianceModelEntry[];
  discoverError?: string | null;
  loadResult?: boolean;
  loadReason?: LoadFailureReason;
  unloadResult?: boolean;
  refreshError?: string | null;
}

function makeRadianceEnrichDeps(behavior: RadianceBehavior = {}) {
  const calls: string[] = [];
  const unloadCalls: Record<string, unknown>[] = [];
  const deps: EnrichDeps<RadianceModelEntry> = {
    baseUrl: "http://localhost:8181",
    apiKey: "k",
    fetchTimeoutMs: 1000,
    loadTimeoutMs: 5000,
    unloadTimeoutMs: 2000,
    load: async (options) => {
      calls.push(`load:${options.modelId}`);
      if (behavior.loadResult === false) {
        const reason = behavior.loadReason ?? "http";
        return reason === "http" ? { ok: false, reason, status: 503 } : { ok: false, reason };
      }
      return { ok: true };
    },
    unload: async (options) => {
      calls.push(`unload:${options.modelId}`);
      unloadCalls.push(options as unknown as Record<string, unknown>);
      return behavior.unloadResult === false ? { ok: false, reason: "http", status: 500 } : { ok: true };
    },
    discover: async () => {
      calls.push("discover");
      return { entries: behavior.entries ?? [], error: behavior.discoverError ?? null, aborted: false };
    },
    wasLoadedBefore: (entries, modelId) =>
      entries.some((entry) => entry.id === modelId && entry.state === "resident"),
    unloadKind: "radiance",
    refresh: async () => {
      calls.push("refresh");
      return { error: behavior.refreshError ?? null, models: [] };
    },
  };
  return { deps, calls, unloadCalls };
}

test("enrichModel works with Radiance deps: resident predicate, radiance unload kind, cleanup", async () => {
  // The sequencing is shared with llama-swap; this pins only the
  // Radiance-specific wiring: `state: resident` keeps the model loaded,
  // unloads use kind "radiance", and a load failure still cleans up.
  const cold = makeRadianceEnrichDeps({ entries: [{ id: "Cold-1B", max_model_len: 65536 }] });
  assert.equal((await enrichModel(cold.deps, "Cold-1B", undefined)).ok, true);
  assert.deepEqual(cold.calls, ["discover", "load:Cold-1B", "refresh", "unload:Cold-1B"]);
  assert.equal(cold.unloadCalls[0].kind, "radiance");

  const resident = makeRadianceEnrichDeps({ entries: [{ id: "Res-1B", state: "resident" }] });
  await enrichModel(resident.deps, "Res-1B", undefined);
  assert.deepEqual(resident.calls, ["discover", "load:Res-1B", "refresh"]);

  const failed = makeRadianceEnrichDeps({ entries: [{ id: "Cold-1B" }], loadResult: false });
  const outcome = await enrichModel(failed.deps, "Cold-1B", undefined);
  assert.equal(outcome.loadFailure, "http");
  assert.deepEqual(failed.calls, ["discover", "load:Cold-1B", "unload:Cold-1B"]);

  const preCheck = makeRadianceEnrichDeps({ discoverError: "Discovery failed: HTTP 500" });
  assert.equal((await enrichModel(preCheck.deps, "Cold-1B", undefined)).preCheckError, "Discovery failed: HTTP 500");
  assert.deepEqual(preCheck.calls, ["discover"]);
});

test("enrichModel skips the pre-check and the unload for the active model", async () => {
  const { deps, calls } = makeEnrichDeps();
  const outcome = await enrichModel(deps, "Active-7B", "Active-7B");
  assert.equal(outcome.ok, true);
  assert.deepEqual(calls, ["load:Active-7B", "refresh"]);
});

test("enrichModel keeps a model that was already loaded before the probe", async () => {
  const { deps, calls } = makeEnrichDeps({
    entries: [entry("Other-1B", "loaded"), entry("Resident-7B", "loaded")],
  });
  const outcome = await enrichModel(deps, "Resident-7B", undefined);
  assert.equal(outcome.ok, true);
  assert.deepEqual(calls, ["discover", "load:Resident-7B", "refresh"]);
});

test("enrichModel loads, refreshes, then unloads an unloaded model", async () => {
  const { deps, calls } = makeEnrichDeps({ entries: [entry("Bare-7B", "unloaded")] });
  const outcome = await enrichModel(deps, "Bare-7B", "Other-1B");
  assert.equal(outcome.ok, true);
  assert.deepEqual(calls, ["discover", "load:Bare-7B", "refresh", "unload:Bare-7B"]);
});

test("enrichModel skips the probe when the pre-check discovery fails", async () => {
  const { deps, calls } = makeEnrichDeps({ discoverError: "connection refused" });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.deepEqual(outcome, { ok: false, preCheckError: "connection refused" });
  assert.deepEqual(calls, ["discover"]);
});

test("enrichModel does not probe when the pre-check was aborted", async () => {
  const { deps, calls } = makeEnrichDeps({ discoverError: "Discovery aborted" });
  const controller = new AbortController();
  controller.abort();
  deps.signal = controller.signal;
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.deepEqual(outcome, { ok: false, loadFailure: "aborted" });
  assert.deepEqual(calls, ["discover"]);
});

test("enrichModel unloads best-effort on load failure but never refreshes", async () => {
  // A failed load may still have left the upstream starting the model;
  // the probe must not pin GPU/RAM until TTL.
  const { deps, calls } = makeEnrichDeps({ entries: [entry("Bare-7B", "unloaded")], loadResult: false });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.deepEqual(calls, ["discover", "load:Bare-7B", "unload:Bare-7B"]);
});

test("enrichModel does not unload on load failure when the model was already loaded", async () => {
  const { deps, calls } = makeEnrichDeps({
    entries: [entry("Resident-7B", "loaded")],
    loadResult: false,
  });
  const outcome = await enrichModel(deps, "Resident-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.deepEqual(calls, ["discover", "load:Resident-7B"]);
});

test("enrichModel does not unload on load failure when the caller aborted", async () => {
  const { deps, calls } = makeEnrichDeps({ entries: [entry("Bare-7B", "unloaded")], loadResult: false });
  const controller = new AbortController();
  controller.abort();
  deps.signal = controller.signal;
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.deepEqual(calls, ["discover", "load:Bare-7B"]);
});

test("enrichModel unloads and returns false when the refresh throws", async () => {
  const { deps, calls } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
    refreshThrows: true,
  });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.deepEqual(calls, ["discover", "load:Bare-7B", "refresh", "unload:Bare-7B"]);
});

test("enrichModel unloads in finally even when the refresh fails", async () => {
  const { deps, calls } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
    refreshError: "connection refused",
  });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.deepEqual(calls, ["discover", "load:Bare-7B", "refresh", "unload:Bare-7B"]);
});

test("enrichModel keeps the refreshed catalog when the unload fails", async () => {
  const { deps, calls, logs } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
    unloadResult: false,
  });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.unloadFailed, true);
  assert.deepEqual(calls, ["discover", "load:Bare-7B", "refresh", "unload:Bare-7B"]);
  assert.ok(logs.some((message) => /Unload failed for Bare-7B/.test(message)));
});

test("enrichModel surfaces the load failure reason and status", async () => {
  const { deps } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
    loadResult: false,
    loadReason: "timeout",
  });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.loadFailure, "timeout");
  assert.equal(outcome.loadStatus, undefined);
});

test("enrichModel surfaces an http load failure status", async () => {
  const { deps } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
    loadResult: false,
    loadReason: "http",
  });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.deepEqual(outcome, { ok: false, loadFailure: "http", loadStatus: 500 });
});

test("enrichModel flags unloadFailed when the cleanup unload fails after a load failure", async () => {
  const { deps, calls } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
    loadResult: false,
    unloadResult: false,
  });
  const outcome = await enrichModel(deps, "Bare-7B", undefined);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.loadFailure, "http");
  assert.equal(outcome.unloadFailed, true);
  assert.deepEqual(calls, ["discover", "load:Bare-7B", "unload:Bare-7B"]);
});

test("enrichModel forwards baseUrl, apiKey, and per-call timeouts", async () => {
  const { deps, loadCalls, unloadCalls, discoverCalls } = makeEnrichDeps({
    entries: [entry("Bare-7B", "unloaded")],
  });
  await enrichModel(deps, "Bare-7B", undefined);
  assert.deepEqual(loadCalls, [
    {
      baseUrl: "http://localhost:8080",
      apiKey: "k",
      modelId: "Bare-7B",
      signal: undefined,
      timeoutMs: 5000,
      log: deps.log,
    },
  ]);
  assert.deepEqual(unloadCalls, [
    {
      baseUrl: "http://localhost:8080",
      apiKey: "k",
      modelId: "Bare-7B",
      kind: "llama-swap",
      signal: undefined,
      timeoutMs: 2000,
      log: deps.log,
    },
  ]);
  assert.deepEqual(discoverCalls, [
    { baseUrl: "http://localhost:8080", apiKey: "k", signal: undefined, timeoutMs: 1000, log: deps.log },
  ]);
});

test("reprobeModel runs unload → load → refresh → unload", async () => {
  const { deps, calls } = makeReprobeDeps();
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B", "refresh", "unload:Stale-7B"]);
  assert.deepEqual(result, { loaded: true, refreshError: null, unloadOk: true, models: [] });
});

test("reprobeModel cleans up after a failed load", async () => {
  const { deps, calls } = makeReprobeDeps({ loadResult: false });
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B", "unload:Stale-7B"]);
  assert.deepEqual(result, {
    loaded: false,
    loadFailure: "http",
    loadStatus: 500,
    refreshError: null,
    unloadOk: true,
    models: [],
  });
});

test("reprobeModel skips cleanup unload when the caller aborted", async () => {
  const { deps, calls } = makeReprobeDeps({ loadResult: false });
  const controller = new AbortController();
  controller.abort();
  deps.signal = controller.signal;
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B"]);
  assert.equal(result.loaded, false);
  assert.equal(result.unloadOk, false);
});

test("reprobeModel ignores a failed initial unload and still loads", async () => {
  // First unload returns false (already unloaded), second succeeds.
  let unloadCount = 0;
  const { deps, calls } = makeReprobeDeps({ unloadResult: false });
  const countingUnload = deps.unload;
  deps.unload = async (options) => {
    unloadCount += 1;
    const result = await countingUnload(options);
    return unloadCount === 2 ? { ok: true } : result;
  };
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B", "refresh", "unload:Stale-7B"]);
  assert.equal(result.loaded, true);
  assert.equal(result.unloadOk, true);
});

test("reprobeModel reports a final-unload failure but keeps the refresh result", async () => {
  const { deps, calls } = makeReprobeDeps({ unloadResult: false });
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B", "refresh", "unload:Stale-7B"]);
  assert.equal(result.loaded, true);
  assert.equal(result.refreshError, null);
  assert.equal(result.unloadOk, false);
});

test("reprobeModel still unloads when the refresh reports an error", async () => {
  const { deps, calls } = makeReprobeDeps({ refreshError: "connection refused" });
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B", "refresh", "unload:Stale-7B"]);
  assert.equal(result.loaded, true);
  assert.equal(result.refreshError, "connection refused");
  assert.equal(result.unloadOk, true);
});

test("reprobeModel still unloads and reports when the refresh throws", async () => {
  const { deps, calls } = makeReprobeDeps({ refreshThrows: true });
  const result = await reprobeModel(deps, "Stale-7B");
  assert.deepEqual(calls, ["unload:Stale-7B", "load:Stale-7B", "refresh", "unload:Stale-7B"]);
  assert.equal(result.loaded, true);
  assert.equal(result.refreshError, "refresh boom");
  assert.equal(result.unloadOk, true);
});

test("enrichBatch runs sequentially with maxParallel 1 and reports progress", async () => {
  const { deps, calls } = makeEnrichDeps();
  const progress: [number, number, string][] = [];
  const results = await enrichBatch(deps, ["A-1B", "B-1B", "C-1B"], undefined, 1, (position, total, modelId) => {
    progress.push([position, total, modelId]);
  });
  assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(calls, [
    "discover", "load:A-1B", "refresh", "unload:A-1B",
    "discover", "load:B-1B", "refresh", "unload:B-1B",
    "discover", "load:C-1B", "refresh", "unload:C-1B",
  ]);
  assert.deepEqual(progress, [[0, 3, "A-1B"], [1, 3, "B-1B"], [2, 3, "C-1B"]]);
});

test("enrichBatch bounds concurrency to maxParallel and preserves input order", async () => {
  const { deps, calls } = makeEnrichDeps();
  let activeLoads = 0;
  let maxActiveLoads = 0;
  const slowLoad = deps.load;
  deps.load = async (options) => {
    activeLoads += 1;
    maxActiveLoads = Math.max(maxActiveLoads, activeLoads);
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeLoads -= 1;
    return slowLoad(options);
  };
  const progress: [number, number, string][] = [];
  const results = await enrichBatch(deps, ["A-1B", "B-1B", "C-1B"], undefined, 2, (position, total, modelId) => {
    progress.push([position, total, modelId]);
  });
  // maxActiveLoads proves both chunk members were in flight together.
  assert.equal(maxActiveLoads, 2);
  assert.deepEqual(results, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(progress, [[0, 3, "A-1B"], [1, 3, "B-1B"], [2, 3, "C-1B"]]);
  // The second chunk only starts after the first chunk completes.
  assert.ok(calls.indexOf("load:C-1B") > calls.indexOf("unload:B-1B"));
});

test("enrichBatch returns per-model outcomes in input order, failures included", async () => {
  const { deps } = makeEnrichDeps({ loadResult: false, loadReason: "timeout" });
  const results = await enrichBatch(deps, ["A-1B", "B-1B"], undefined, 2);
  assert.deepEqual(results, [
    { ok: false, loadFailure: "timeout" },
    { ok: false, loadFailure: "timeout" },
  ]);
});

test("enrichBatch treats an invalid maxParallel as sequential", async () => {
  const { deps, calls } = makeEnrichDeps();
  await enrichBatch(deps, ["A-1B", "B-1B"], undefined, 0);
  assert.deepEqual(calls, [
    "discover", "load:A-1B", "refresh", "unload:A-1B",
    "discover", "load:B-1B", "refresh", "unload:B-1B",
  ]);
});

test("enrichBatch with an empty list makes no calls", async () => {
  const { deps, calls } = makeEnrichDeps({ entries: [] });
  const outcomes = await enrichBatch(deps, [], undefined, 1);
  assert.deepEqual(outcomes, []);
  assert.deepEqual(calls, []);
});
