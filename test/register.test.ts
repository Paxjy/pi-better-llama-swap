/**
 * Tests for src/register.ts — provider registration and refresh bookkeeping,
 * using a fake ExtensionAPI and a stubbed global fetch. No real network.
 *
 * Cases to cover:
 *  - initial discovery registers static models with /v1 baseUrl
 *  - refreshModels with allowNetwork: false serves the last good catalog
 *    (pi-ai runs this phase first and publishes whatever is returned)
 *  - live refresh detects new model IDs and effort/context changes
 *  - discovery failure returns the last good catalog from refreshModels
 *    (or [] when no discovery has succeeded yet) and records lastError
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import {
  loadCacheSnapshot,
  loadRadianceCacheSnapshot,
  saveCacheSnapshot,
  saveRadianceCacheSnapshot,
} from "../src/cache.ts";
import { registerProviders } from "../src/register.ts";
import type { ResolvedConfig } from "../src/types.ts";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/models-live.json", import.meta.url), "utf8"),
) as unknown;

const CONFIG: ResolvedConfig = {
  instances: [{ kind: "llama-swap", baseUrl: "http://localhost:8080", provider: "llama-swap", apiKey: "llama-server" }],
  contextWindowFallback: 128_000,
  maxTokensFallback: 32_768,
  excludePattern: "",
  fetchTimeoutMs: 10_000,
  loadTimeoutMs: 300_000,
  maxParallelLoads: 1,
  verbose: false,
  promptLoad: true,
  // Cache disabled by default here so pre-existing tests stay hermetic;
  // cache behavior tests opt in with fresh tmp files.
  persistCache: false,
  cacheFile: join(tmpdir(), "pi-better-register-cache.json"),
  stateFile: join(tmpdir(), "pi-better-register-state.json"),
  explicitlyConfigured: true,
  hasInstances: false,
};

interface CapturedRegistration {
  name: string;
  config: ProviderConfig;
}

function fakePi(): { pi: ExtensionAPI; registrations: CapturedRegistration[] } {
  const registrations: CapturedRegistration[] = [];
  const pi = {
    registerProvider: (name: string, config: ProviderConfig) => {
      registrations.push({ name, config });
    },
  } as unknown as ExtensionAPI;
  return { pi, registrations };
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) =>
    handler(String(input), init)) as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200 });
}

interface ChatModelLike {
  id: string;
  contextWindow: number;
}

function findChatModel(models: ProviderModelConfig[] | undefined, id: string): ChatModelLike | undefined {
  for (const model of models ?? []) {
    if ("contextWindow" in model && model.id === id) return model;
  }
  return undefined;
}

function refreshContext(allowNetwork: boolean): RefreshModelsContext {
  return {
    publish: async () => true,
    allowNetwork,
    signal: new AbortController().signal,
  } as RefreshModelsContext;
}

test("registerProviders registers initial discovery with /v1 baseUrl", async () => {
  const restore = stubFetch(() => jsonResponse(FIXTURE));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    assert.equal(registrations.length, 1);
    const { name, config } = registrations[0];
    assert.equal(name, "llama-swap");
    assert.equal(config.baseUrl, "http://localhost:8080/v1");
    assert.equal(config.api, "openai-completions");
    assert.equal(config.apiKey, "llama-server");
    assert.equal(config.authHeader, true);
    assert.equal(config.models?.length, 5);
    assert.equal(findChatModel(config.models, "Muse-Glimmer-1.5-30B")?.contextWindow, 256_000);
    assert.equal(handle.getState("llama-swap")?.lastError, null);
    assert.equal(handle.getState("llama-swap")?.lastModelCount, 5);
  } finally {
    restore();
  }
});

test("refreshModels with allowNetwork: false serves the last good catalog", async () => {
  const restore = stubFetch(() => jsonResponse(FIXTURE));
  try {
    const { pi, registrations } = fakePi();
    await registerProviders(pi, CONFIG);
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    const models = await refresh(refreshContext(false));
    assert.equal(models.length, 5);
  } finally {
    restore();
  }
});

test("live refresh detects new model IDs and records pending new IDs", async () => {
  let payload: unknown = FIXTURE;
  const restore = stubFetch(() => jsonResponse(payload));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    // The fixture itself carries three bare models (no context, no
    // efforts); the baseline refresh already queues them for an offer.
    assert.deepEqual([...(handle.getState("llama-swap")?.pendingOfferIds ?? [])].sort(), [
      "NemoChonk-Nano-95B-test",
      "Qwen3.8-Flash-Next",
      "Qwen4-35b-3a",
    ]);
    const fixtureData = (FIXTURE as { data: unknown[] }).data;
    payload = { data: [...fixtureData, { id: "Brand-New-Model", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } }] };
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    const models = await refresh(refreshContext(true));
    assert.equal(models.length, 6);
    assert.ok(models.some((model) => model.id === "Brand-New-Model"));
    assert.deepEqual([...(handle.getState("llama-swap")?.pendingOfferIds ?? [])].sort(), [
      "Brand-New-Model",
      "NemoChonk-Nano-95B-test",
      "Qwen3.8-Flash-Next",
      "Qwen4-35b-3a",
    ]);
  } finally {
    restore();
  }
});

test("baseline refresh queues bare models for the session_start offer", async () => {
  // After a llama-swap restart the detection cache is gone: IDs are
  // unchanged but entries are bare. The first (baseline) refresh must
  // still queue them — prompting is gated by promptedIds, not by
  // "newness". Excluded bare models are not offered.
  const payload = {
    data: [
      { id: "Bare-1B", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } },
      { id: "Enriched-8B", context_length: 131072, reasoning: { supported_efforts: ["low", "high"] } },
      { id: "embedding-bare", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } },
    ],
  };
  const restore = stubFetch(() => jsonResponse(payload));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, { ...CONFIG, excludePattern: "embedding-.*" });
    assert.deepEqual([...(handle.getState("llama-swap")?.pendingOfferIds ?? [])], ["Bare-1B"]);
  } finally {
    restore();
  }
});

test("a known model that goes bare again is re-queued for the offer", async () => {
  let payload: unknown = {
    data: [
      { id: "Enriched-8B", context_length: 131072, reasoning: { supported_efforts: ["low", "high"] } },
    ],
  };
  const restore = stubFetch(() => jsonResponse(payload));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    assert.deepEqual([...(handle.getState("llama-swap")?.pendingOfferIds ?? [])], []);
    // llama-swap restart: same ID, metadata lost.
    payload = { data: [{ id: "Enriched-8B", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } }] };
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    await refresh(refreshContext(true));
    assert.deepEqual([...(handle.getState("llama-swap")?.pendingOfferIds ?? [])], ["Enriched-8B"]);
  } finally {
    restore();
  }
});

test("refreshInstance detects effort changes for a known model", async () => {
  let payload: unknown = FIXTURE;
  const restore = stubFetch(() => jsonResponse(payload));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    const fixtureData = (FIXTURE as { data: Array<Record<string, unknown>> }).data;
    const changed = fixtureData.map((entry) =>
      entry.id === "NemoChonk-Nano-95B"
        ? { ...entry, reasoning: { mandatory: false, supported_efforts: ["low", "high"] } }
        : entry,
    );
    payload = { data: changed };
    const outcome = await handle.refreshInstance(CONFIG.instances[0]);
    assert.equal(outcome.error, null);
    assert.equal(outcome.changes.length, 1);
    assert.equal(outcome.changes[0].id, "NemoChonk-Nano-95B");
    assert.deepEqual(outcome.changes[0].oldEfforts, ["high", "low", "max"]);
    assert.deepEqual(outcome.changes[0].newEfforts, ["high", "low"]);
    assert.equal(handle.getState("llama-swap")?.pendingChanges.length, 1);
  } finally {
    restore();
  }
});

test("refreshModels serves the last good catalog when a later discovery fails", async () => {
  let failing = false;
  const restore = stubFetch(() => {
    if (failing) throw new Error("connection refused");
    return jsonResponse(FIXTURE);
  });
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    assert.equal(registrations[0].config.models?.length, 5);
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    failing = true;
    const models = await refresh(refreshContext(true));
    assert.equal(models.length, 5);
    assert.deepEqual(
      models.map((model) => model.id).sort(),
      ["Muse-Glimmer-1.5-30B", "NemoChonk-Nano-95B", "NemoChonk-Nano-95B-test", "Qwen3.8-Flash-Next", "Qwen4-35b-3a"],
    );
    assert.notEqual(handle.getState("llama-swap")?.lastError, null);
    // The command path still reports the failure (and does not re-register).
    const outcome = await handle.refreshInstance(CONFIG.instances[0]);
    assert.notEqual(outcome.error, null);
    assert.equal(outcome.registered, false);
  } finally {
    restore();
  }
});

test("refreshModels returns [] and records the error when discovery fails", async () => {
  const restore = stubFetch(() => {
    throw new Error("connection refused");
  });
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].config.models?.length, 0);
    assert.notEqual(handle.getState("llama-swap")?.lastError, null);
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    // allowNetwork: false serves the (empty) last good catalog; live refresh
    // fails and returns [] without throwing.
    assert.deepEqual(await refresh(refreshContext(false)), []);
    assert.deepEqual(await refresh(refreshContext(true)), []);
  } finally {
    restore();
  }
});

test("refreshAll re-registers with fresh models on success", async () => {
  let payload: unknown = FIXTURE;
  const restore = stubFetch(() => jsonResponse(payload));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    payload = { data: [{ id: "Only-Model", context_length: 999 }] };
    const outcomes = await handle.refreshAll();
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].error, null);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[1].config.models?.length, 1);
    assert.equal(findChatModel(registrations[1].config.models, "Only-Model")?.contextWindow, 999);
    assert.equal(handle.getState("llama-swap")?.lastModelCount, 1);
  } finally {
    restore();
  }
});

test("refreshInstance reports unknown providers without throwing", async () => {
  const restore = stubFetch(() => jsonResponse(FIXTURE));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    const outcome = await handle.refreshInstance({
      kind: "llama-swap",
      baseUrl: "http://localhost:8080",
      provider: "nope",
      apiKey: "k",
    });
    assert.notEqual(outcome.error, null);
    assert.equal(outcome.registered, false);
  } finally {
    restore();
  }
});

test("concurrent refreshInstance calls are serialized per instance", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const restore = stubFetch(async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    inFlight -= 1;
    return jsonResponse(FIXTURE);
  });
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, CONFIG);
    maxInFlight = 0; // ignore the initial discovery
    const [first, second] = await Promise.all([
      handle.refreshInstance(CONFIG.instances[0]),
      handle.refreshInstance(CONFIG.instances[0]),
    ]);
    // Without serialization both discoveries overlap and both diff
    // against the same stale signatures.
    assert.equal(maxInFlight, 1);
    assert.equal(first.error, null);
    assert.equal(second.error, null);
    assert.equal(first.models.length, 5);
    assert.equal(second.models.length, 5);
    assert.equal(registrations.length, 3); // initial + one re-registration each
  } finally {
    restore();
  }
});

test("multi-instance state is independent when one instance is down", async () => {
  const restore = stubFetch((url) =>
    url.includes("down.example") ? new Response("down", { status: 503 }) : jsonResponse(FIXTURE),
  );
  try {
    const config: ResolvedConfig = {
      ...CONFIG,
      instances: [
        CONFIG.instances[0],
        { kind: "llama-swap", baseUrl: "http://down.example:9000", provider: "llama-swap-2", apiKey: "k" },
      ],
    };
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, config);
    assert.equal(registrations.length, 2);
    assert.equal(registrations[0].config.models?.length, 5);
    assert.deepEqual(registrations[1].config.models, []);
    assert.equal(handle.getState("llama-swap")?.lastError, null);
    assert.notEqual(handle.getState("llama-swap-2")?.lastError, null);

    const outcomes = await handle.refreshAll();
    assert.equal(outcomes.length, 2);
    assert.equal(outcomes[0].error, null);
    assert.notEqual(outcomes[1].error, null);
    // Only the healthy instance re-registers on refresh.
    assert.equal(registrations.length, 3);
    assert.equal(registrations[2].name, "llama-swap");
  } finally {
    restore();
  }
});

test("registerProviders keeps an empty provider when the server is down", async () => {
  const restore = stubFetch(() => new Response("down", { status: 503 }));
  try {
    const { pi, registrations } = fakePi();
    await registerProviders(pi, CONFIG);
    assert.equal(registrations.length, 1);
    assert.deepEqual(registrations[0].config.models, []);
  } finally {
    restore();
  }
});

// --- Persistent cache ---

function configWithCache(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), "pi-better-register-cache-"));
  return {
    ...CONFIG,
    persistCache: true,
    cacheFile: join(dir, "cache.json"),
    stateFile: join(dir, "state.json"),
    ...overrides,
  };
}

const enriched = (id: string, context: number, efforts: string[]) => ({
  id,
  context_length: context,
  reasoning: { supported_efforts: efforts },
});
const bare = (id: string) => ({ id });

function payload(entries: unknown[]): unknown {
  return { data: entries };
}

test("successful discovery writes the cache snapshot", async () => {
  const config = configWithCache();
  const restore = stubFetch(() => jsonResponse(payload([enriched("M1", 65536, ["low", "high"])])));
  try {
    const { pi } = fakePi();
    await registerProviders(pi, config);
    const snap = loadCacheSnapshot(config.cacheFile, "http://localhost:8080");
    assert.deepEqual(snap?.entries.map((e) => e.id), ["M1"]);
    assert.ok((snap?.discoveredAt ?? 0) > 0);
  } finally {
    restore();
  }
});

test("persistCache: false writes no cache file", async () => {
  const config = configWithCache({ persistCache: false });
  const restore = stubFetch(() => jsonResponse(payload([enriched("M1", 65536, ["low"])])));
  try {
    const { pi } = fakePi();
    await registerProviders(pi, config);
    assert.equal(loadCacheSnapshot(config.cacheFile, "http://localhost:8080"), null);
  } finally {
    restore();
  }
});

test("failed discovery restores the persisted snapshot into the registration", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low", "high"])], Date.now());
  const restore = stubFetch(() => new Response("down", { status: 503 }));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, config);
    assert.equal(registrations[0].config.models?.length, 1);
    assert.equal((registrations[0].config.models?.[0] as { contextWindow: number }).contextWindow, 65536);
    assert.equal(handle.getState("llama-swap")?.servedFromCache, true);
    assert.notEqual(handle.getState("llama-swap")?.lastError, null);
  } finally {
    restore();
  }
});

test("metadata mismatch against the cache holds live until approved", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low", "high"])], Date.now());
  const restore = stubFetch(() =>
    jsonResponse(payload([enriched("M1", 32768, ["low", "medium", "high"])])),
  );
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.holdLive, true);
    assert.equal(state?.models[0].contextWindow, 65536); // cached, not live
    assert.equal((registrations[0].config.models?.[0] as { contextWindow: number }).contextWindow, 65536);
    assert.equal(state?.pendingMismatch.length, 1);

    // A plain refresh keeps holding.
    const held = await handle.refreshInstance(config.instances[0]);
    assert.equal(held.held, true);
    assert.equal(held.models[0].contextWindow, 65536);

    // Explicit approval applies live and rewrites the cache.
    const applied = await handle.refreshInstance(config.instances[0], undefined, { forceLive: true });
    assert.equal(applied.held, false);
    assert.equal(applied.models[0].contextWindow, 32768);
    assert.equal(state?.holdLive, false);
    assert.equal(loadCacheSnapshot(config.cacheFile, "http://localhost:8080")?.entries[0].context_length, 32768);
  } finally {
    restore();
  }
});

test("all previously-enriched models bare again is a restart notice, not a prompt", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low", "high"])], Date.now());
  const restore = stubFetch(() => jsonResponse(payload([bare("M1")])));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.pendingRestartNotice, true);
    assert.equal(state?.holdLive, false);
    assert.equal(state?.models[0].contextWindow, 65_536);
    assert.equal(state?.models[0].thinkingLevelMap?.low, "low");
    assert.equal(state?.models[0].thinkingLevelMap?.high, "high");
    assert.equal(
      (registrations[0].config.models?.[0] as { contextWindow: number }).contextWindow,
      65_536,
    );
    assert.equal(
      loadCacheSnapshot(config.cacheFile, "http://localhost:8080")?.entries[0].context_length,
      65_536,
    );
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], []);
  } finally {
    restore();
  }
});

test("first refresh with a cache queues only new bare IDs", async () => {
  const config = configWithCache();
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("M1", 65536, ["low", "high"]), bare("Old-Bare")],
    Date.now(),
  );
  const restore = stubFetch(() =>
    jsonResponse(
      payload([enriched("M1", 65536, ["low", "high"]), bare("Old-Bare"), bare("New-Bare")]),
    ),
  );
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    // Old-Bare was already bare in the snapshot; only the new one queues.
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], ["New-Bare"]);
    assert.equal(state?.pendingRestartNotice, false);
  } finally {
    restore();
  }
});

test("successful refresh prunes dropped models from the cache", async () => {
  const config = configWithCache();
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("M1", 65536, ["low"]), enriched("Gone", 32768, ["low"])],
    Date.now(),
  );
  const restore = stubFetch(() => jsonResponse(payload([enriched("M1", 65536, ["low"])])));
  try {
    const { pi } = fakePi();
    await registerProviders(pi, config);
    assert.deepEqual(
      loadCacheSnapshot(config.cacheFile, "http://localhost:8080")?.entries.map((e) => e.id),
      ["M1"],
    );
  } finally {
    restore();
  }
});

test("restart notice does not fire when only some previously-enriched models go bare", async () => {
  const config = configWithCache();
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("M1", 65536, ["low"]), enriched("M2", 65536, ["low"])],
    Date.now(),
  );
  const restore = stubFetch(() =>
    jsonResponse(payload([bare("M1"), enriched("M2", 65536, ["low"])])),
  );
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.pendingRestartNotice, false);
    // M1 was already known; first refresh with a snapshot queues only new bare IDs.
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], []);
  } finally {
    restore();
  }
});

test("restart notice does not fire when the ID set changed", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low"])], Date.now());
  const restore = stubFetch(() => jsonResponse(payload([bare("M1"), bare("M2")])));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.pendingRestartNotice, false);
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], ["M2"]);
  } finally {
    restore();
  }
});

test("a model that went bare produces no signature change; a changed enriched one still holds", async () => {
  const config = configWithCache();
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("M1", 65536, ["low"]), enriched("M2", 65536, ["low"])],
    Date.now(),
  );
  const restore = stubFetch(() =>
    jsonResponse(payload([bare("M1"), enriched("M2", 32768, ["low", "high"])])),
  );
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.holdLive, true);
    assert.deepEqual(state?.pendingMismatch.map((change) => change.id), ["M2"]);
    // Cached catalog still served, including M1's enriched values.
    assert.equal(state?.models.find((model) => model.id === "M1")?.contextWindow, 65536);
  } finally {
    restore();
  }
});

test("held live discovery does not re-fetch on plain refreshes", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low"])], Date.now());
  let fetches = 0;
  const restore = stubFetch(() => {
    fetches += 1;
    return jsonResponse(payload([enriched("M1", 32768, ["low", "high"])]));
  });
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    assert.equal(fetches, 1);
    const held = await handle.refreshInstance(config.instances[0]);
    assert.equal(held.held, true);
    assert.equal(fetches, 1);
    await handle.refreshInstance(config.instances[0], undefined, { forceLive: true });
    assert.equal(fetches, 2);
  } finally {
    restore();
  }
});

test("failed initial discovery seeds from cache; a later live refresh diffs and holds", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low"])], Date.now());
  let calls = 0;
  const restore = stubFetch(() => {
    calls += 1;
    return calls === 1
      ? new Response("down", { status: 503 })
      : jsonResponse(payload([enriched("M1", 32768, ["low", "high"])]));
  });
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.servedFromCache, true);
    assert.equal(state?.holdLive, false);
    const outcome = await handle.refreshInstance(config.instances[0]);
    assert.equal(outcome.held, true);
    assert.equal(state?.holdLive, true);
    assert.equal(state?.models[0].contextWindow, 65536);
  } finally {
    restore();
  }
});

test("an empty cache snapshot makes the first live refresh treat every model as new", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [], Date.now());
  const restore = stubFetch(() =>
    jsonResponse(payload([enriched("M1", 65536, ["low"]), bare("M2")])),
  );
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.hasBaseline, true);
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], ["M2"]);
  } finally {
    restore();
  }
});

test("an excluded enriched model does not block restart detection", async () => {
  const config = configWithCache({ excludePattern: "Excluded-.*" });
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("M1", 65536, ["low"]), enriched("Excluded-1", 65536, ["low"])],
    Date.now(),
  );
  const restore = stubFetch(() =>
    jsonResponse(payload([bare("M1"), enriched("Excluded-1", 65536, ["low"])])),
  );
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    assert.equal(handle.getState("llama-swap")?.pendingRestartNotice, true);
  } finally {
    restore();
  }
});

test("restart case stays prompt-free on later in-process refreshes", async () => {
  const config = configWithCache();
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("M1", 65536, ["low"]), bare("M2")],
    Date.now(),
  );
  const restore = stubFetch(() => jsonResponse(payload([bare("M1"), bare("M2")])));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.pendingRestartNotice, true);
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], []);
    // The session_start refresh is a later refresh; it must not re-queue
    // the model that was enriched in the snapshot and went bare. M2 was
    // bare in the snapshot, so later-refresh queueing may include it —
    // promptedIds / askedIds gate the actual prompt.
    await handle.refreshInstance(config.instances[0]);
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], ["M2"]);
  } finally {
    restore();
  }
});

test("mixed live and cached entries retain enrichment without hiding new bare models", async () => {
  const config = configWithCache();
  saveCacheSnapshot(
    config.cacheFile,
    "http://localhost:8080",
    [enriched("Cached", 65_536, ["low", "high"]), enriched("Live", 32_768, ["medium"])],
    Date.now(),
  );
  const restore = stubFetch(() =>
    jsonResponse(
      payload([
        bare("Cached"),
        enriched("Live", 32_768, ["medium"]),
        bare("New-Bare"),
      ]),
    ),
  );
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.models.find((model) => model.id === "Cached")?.contextWindow, 65_536);
    assert.equal(state?.models.find((model) => model.id === "Live")?.contextWindow, 32_768);
    assert.equal(state?.models.find((model) => model.id === "New-Bare")?.contextWindow, 128_000);
    assert.deepEqual([...(state?.pendingOfferIds ?? [])], ["New-Bare"]);
    assert.equal(state?.pendingRestartNotice, false);
    assert.equal(
      loadCacheSnapshot(config.cacheFile, "http://localhost:8080")?.entries
        .find((entry) => entry.id === "Cached")?.context_length,
      65_536,
    );
    assert.equal(registrations[0].config.models?.length, 3);
  } finally {
    restore();
  }
});

test("a later bare response retains the latest enriched metadata", async () => {
  const config = configWithCache();
  let livePayload = payload([enriched("M1", 32_768, ["high"])]);
  const restore = stubFetch(() => jsonResponse(livePayload));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    livePayload = payload([enriched("M1", 65_536, ["medium"])]);
    const updated = await handle.refreshInstance(config.instances[0]);
    assert.equal(updated.models[0].contextWindow, 65_536);
    livePayload = payload([bare("M1")]);
    const outcome = await handle.refreshInstance(config.instances[0]);
    assert.equal(outcome.models[0].contextWindow, 65_536);
    assert.equal(outcome.models[0].thinkingLevelMap?.medium, "medium");
    assert.equal(
      loadCacheSnapshot(config.cacheFile, "http://localhost:8080")?.entries[0].context_length,
      65_536,
    );
  } finally {
    restore();
  }
});

test("in-memory last-good metadata survives a bare response without disk cache", async () => {
  const config = configWithCache({ persistCache: false });
  let livePayload = payload([enriched("M1", 32_768, ["high"])]);
  const restore = stubFetch(() => jsonResponse(livePayload));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    livePayload = payload([bare("M1")]);
    const outcome = await handle.refreshInstance(config.instances[0]);
    assert.equal(outcome.models[0].contextWindow, 32_768);
    assert.equal(outcome.models[0].thinkingLevelMap?.high, "high");
    assert.equal(loadCacheSnapshot(config.cacheFile, "http://localhost:8080"), null);
  } finally {
    restore();
  }
});

test("duplicate IDs use the first occurrence for enrichment decisions", async () => {
  const config = configWithCache();
  saveCacheSnapshot(config.cacheFile, "http://localhost:8080", [enriched("M1", 65536, ["low"])], Date.now());
  // First occurrence is bare (what toPiModels keeps); the duplicate is enriched.
  const restore = stubFetch(() =>
    jsonResponse(payload([bare("M1"), enriched("M1", 65536, ["low"])])),
  );
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("llama-swap");
    assert.equal(state?.pendingRestartNotice, true);
    assert.equal(state?.models[0].contextWindow, 65_536); // cached entry fills the bare first occurrence
  } finally {
    restore();
  }
});

const RADIANCE_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/radiance-models.json", import.meta.url), "utf8"),
) as unknown;

const RADIANCE_CONFIG: ResolvedConfig = {
  ...CONFIG,
  instances: [{ kind: "radiance", baseUrl: "http://localhost:8181", provider: "radiance", apiKey: "radiance", maxTokens: 16384 }],
};

test("Radiance registration maps max_model_len, efforts, and input", async () => {
  const restore = stubFetch(() => jsonResponse(RADIANCE_FIXTURE));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, RADIANCE_CONFIG);
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0].name, "radiance");
    assert.equal(registrations[0].config.baseUrl, "http://localhost:8181/v1");
    const models = registrations[0].config.models as Array<{
      contextWindow: number;
      maxTokens: number;
      thinkingLevelMap?: Record<string, string | null>;
    }>;
    assert.equal(models.length, 1);
    assert.equal(models[0].contextWindow, 262144);
    assert.equal(models[0].maxTokens, 16384);
    assert.deepEqual(models[0].thinkingLevelMap, {
      off: "none",
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    });
    const state = handle.getState("radiance");
    assert.equal(state?.pendingOfferIds.size, 0);
    assert.equal(state?.hasBaseline, true);
  } finally {
    restore();
  }
});

test("Radiance registration does not apply the llama-swap exclude pattern", async () => {
  const payload = JSON.parse(JSON.stringify(RADIANCE_FIXTURE)) as { data: Array<Record<string, unknown>> };
  payload.data[0].id = "image-model-1";
  const restore = stubFetch(() => jsonResponse(payload));
  try {
    // A config whose exclude pattern would hide this ID for llama-swap:
    // Radiance deliberately bypasses the global exclude.
    const { pi, registrations } = fakePi();
    await registerProviders(pi, { ...RADIANCE_CONFIG, excludePattern: "image-.*" });
    const models = registrations[0].config.models as Array<{ id: string }>;
    assert.deepEqual(models.map((model) => model.id), ["image-model-1"]);
    // Control: the same pattern excludes a llama-swap model.
    const llamaPi = fakePi();
    await registerProviders(llamaPi.pi, { ...CONFIG, excludePattern: "image-.*" });
    const llamaModels = llamaPi.registrations[0].config.models as Array<{ id: string }>;
    assert.equal(llamaModels.some((model) => model.id.startsWith("image-")), false);
  } finally {
    restore();
  }
});

function radianceConfigWithCache(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return configWithCache({
    instances: [{ kind: "radiance", baseUrl: "http://localhost:8181", provider: "radiance", apiKey: "radiance", maxTokens: 16384 }],
    ...overrides,
  });
}

test("Radiance successful discovery writes a Radiance cache snapshot", async () => {
  const config = radianceConfigWithCache();
  const restore = stubFetch(() => jsonResponse(RADIANCE_FIXTURE));
  try {
    const { pi } = fakePi();
    await registerProviders(pi, config);
    const snap = loadRadianceCacheSnapshot(config.cacheFile, "http://localhost:8181");
    assert.deepEqual(snap?.entries.map((e) => e.id), ["Muse-Glimmer-1.5-30B"]);
    assert.ok((snap?.discoveredAt ?? 0) > 0);
  } finally {
    restore();
  }
});

test("Radiance failed discovery restores the persisted snapshot", async () => {
  const config = radianceConfigWithCache();
  saveRadianceCacheSnapshot(
    config.cacheFile,
    "http://localhost:8181",
    [{ id: "Cached-1", max_model_len: 131072, capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] } }],
    Date.now(),
  );
  const restore = stubFetch(() => new Response("down", { status: 500 }));
  try {
    const { pi, registrations } = fakePi();
    const handle = await registerProviders(pi, config);
    assert.equal(registrations.length, 1);
    const models = registrations[0].config.models as Array<{ id: string; contextWindow: number }>;
    assert.deepEqual(models.map((m) => m.id), ["Cached-1"]);
    assert.equal(models[0].contextWindow, 131072);
    assert.equal(handle.getState("radiance")?.servedFromCache, true);
  } finally {
    restore();
  }
});

test("Radiance bare live entry fills capabilities from cache but keeps live max_model_len", async () => {
  const config = radianceConfigWithCache();
  saveRadianceCacheSnapshot(
    config.cacheFile,
    "http://localhost:8181",
    [{ id: "M1", max_model_len: 65536, capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] } }],
    Date.now(),
  );
  const restore = stubFetch(() => jsonResponse({ data: [{ id: "M1", max_model_len: 131072 }] }));
  try {
    const { pi, registrations } = fakePi();
    await registerProviders(pi, config);
    const models = registrations[0].config.models as Array<{
      id: string;
      contextWindow: number;
      thinkingLevelMap?: Record<string, string | null>;
    }>;
    assert.equal(models[0].contextWindow, 131072);
    assert.equal(models[0].thinkingLevelMap?.low, "low");
    assert.equal(models[0].thinkingLevelMap?.high, "high");
  } finally {
    restore();
  }
});

test("Radiance persistCache: false writes no Radiance cache", async () => {
  const config = radianceConfigWithCache({ persistCache: false });
  const restore = stubFetch(() => jsonResponse(RADIANCE_FIXTURE));
  try {
    const { pi } = fakePi();
    await registerProviders(pi, config);
    assert.equal(loadRadianceCacheSnapshot(config.cacheFile, "http://localhost:8181"), null);
  } finally {
    restore();
  }
});

test("Radiance refresh queues bare models for the load offer and reports new IDs", async () => {
  const config = radianceConfigWithCache();
  const restore = stubFetch(() => jsonResponse({
    data: [
      { id: "Enriched-1", max_model_len: 65536, capabilities: { reasoning: true, reasoning_efforts: ["low"] } },
      { id: "Cold-1", max_model_len: 131072 },
    ],
  }));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const state = handle.getState("radiance");
    assert.deepEqual([...(state?.pendingOfferIds ?? [])].sort(), ["Cold-1"]);
  } finally {
    restore();
  }
});

test("Radiance first refresh seeded from cache queues only newly-seen bare IDs", async () => {
  const config = radianceConfigWithCache();
  saveRadianceCacheSnapshot(
    config.cacheFile,
    "http://localhost:8181",
    [{ id: "Known-Bare", max_model_len: 65536 }],
    Date.now(),
  );
  const restore = stubFetch(() => jsonResponse({
    data: [
      { id: "Known-Bare", max_model_len: 65536 },
      { id: "New-Bare", max_model_len: 131072 },
    ],
  }));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    assert.deepEqual([...(handle.getState("radiance")?.pendingOfferIds ?? [])], ["New-Bare"]);
  } finally {
    restore();
  }
});

test("Radiance second refresh does not re-queue a snapshot-enriched bare ID", async () => {
  const config = radianceConfigWithCache();
  saveRadianceCacheSnapshot(
    config.cacheFile,
    "http://localhost:8181",
    [{ id: "Known", max_model_len: 262144, capabilities: { reasoning_efforts: ["low", "high"] } }],
    Date.now(),
  );
  const restore = stubFetch(() => jsonResponse({ data: [{ id: "Known", max_model_len: 262144 }] }));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    // Second refresh in the same process: the known bare ID is served
    // from the cache fill and must not be re-offered a load prompt.
    await handle.refreshAll();
    assert.deepEqual([...(handle.getState("radiance")?.pendingOfferIds ?? [])], []);
  } finally {
    restore();
  }
});

test("Radiance discovery sends the configured API key", async () => {
  let authorization: string | null = null;
  const restore = stubFetch((_url, init) => {
    authorization = new Headers(init?.headers).get("authorization");
    return jsonResponse(RADIANCE_FIXTURE);
  });
  try {
    const { pi } = fakePi();
    await registerProviders(pi, RADIANCE_CONFIG);
    assert.equal(authorization, "Bearer radiance");
  } finally {
    restore();
  }
});

test("Radiance live refresh applies changed metadata immediately without a hold", async () => {
  let live = RADIANCE_FIXTURE;
  const restore = stubFetch(() => jsonResponse(live));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, RADIANCE_CONFIG);
    const changed = JSON.parse(JSON.stringify(RADIANCE_FIXTURE)) as { data: Array<Record<string, unknown>> };
    changed.data[0].max_model_len = 131072;
    (changed.data[0].capabilities as Record<string, unknown>).reasoning_efforts = ["low", "high"];
    live = changed;
    const outcome = await handle.refreshInstance(RADIANCE_CONFIG.instances[0]);
    assert.equal(outcome.held, false);
    assert.equal(outcome.mismatchPending, false);
    assert.equal(outcome.error, null);
    assert.equal(outcome.models[0].contextWindow, 131072);
    assert.deepEqual(outcome.models[0].thinkingLevelMap, {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
    });
    const state = handle.getState("radiance");
    assert.equal(state?.pendingOfferIds.size, 0);
  } finally {
    restore();
  }
});

test("Radiance discovery failure serves the last good catalog", async () => {
  let failing = false;
  const restore = stubFetch(() => (failing ? new Response("down", { status: 500 }) : jsonResponse(RADIANCE_FIXTURE)));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, RADIANCE_CONFIG);
    failing = true;
    const outcome = await handle.refreshInstance(RADIANCE_CONFIG.instances[0]);
    assert.notEqual(outcome.error, null);
    assert.equal(outcome.models.length, 0);
    const state = handle.getState("radiance");
    assert.equal(state?.models.length, 1);
    assert.equal(state?.lastError, outcome.error);
  } finally {
    restore();
  }
});

test("Radiance refreshModels with allowNetwork: false restores the persisted snapshot", async () => {
  const config = radianceConfigWithCache();
  // Seed the sidecar with a snapshot, then fail all network discovery.
  saveRadianceCacheSnapshot(config.cacheFile, "http://localhost:8181", [
    { id: "Cached-7B", max_model_len: 131072, capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] } },
  ], Date.now());
  const restore = stubFetch(() => new Response("down", { status: 500 }));
  try {
    const { pi, registrations } = fakePi();
    await registerProviders(pi, config);
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    const models = await refresh(refreshContext(false));
    assert.deepEqual(models.map((model) => model.id), ["Cached-7B"]);
  } finally {
    restore();
  }
});

test("Radiance seeded-cache metadata change applies immediately without a hold", async () => {
  const config = radianceConfigWithCache();
  saveRadianceCacheSnapshot(config.cacheFile, "http://localhost:8181", [
    { id: "Glimmer-1.5-30B", max_model_len: 131072, capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] } },
  ], Date.now());
  const live = JSON.parse(JSON.stringify(RADIANCE_FIXTURE)) as { data: Array<Record<string, unknown>> };
  live.data[0].id = "Glimmer-1.5-30B";
  const restore = stubFetch(() => jsonResponse(live));
  try {
    const { pi } = fakePi();
    const handle = await registerProviders(pi, config);
    const outcome = await handle.refreshInstance(config.instances[0]);
    assert.equal(outcome.error, null);
    assert.equal(outcome.held, false);
    assert.equal(outcome.mismatchPending, false);
    assert.equal(outcome.models.length, 1);
    assert.equal(outcome.models[0].contextWindow, 262144);
  } finally {
    restore();
  }
});
