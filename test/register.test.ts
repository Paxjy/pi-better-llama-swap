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
import { readFileSync } from "node:fs";
import type { ExtensionAPI, ProviderConfig, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { registerProviders, type ProvidersHandle } from "../src/register.ts";
import type { ResolvedConfig } from "../src/types.ts";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/models-live.json", import.meta.url), "utf8"),
) as unknown;

const CONFIG: ResolvedConfig = {
  instances: [{ baseUrl: "http://localhost:8080", provider: "llama-swap", apiKey: "llama-server" }],
  contextWindowFallback: 128_000,
  maxTokensFallback: 32_768,
  excludePattern: "",
  fetchTimeoutMs: 10_000,
  loadTimeoutMs: 300_000,
  maxParallelLoads: 1,
  verbose: false,
  promptLoad: true,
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

function stubFetch(handler: (url: string) => Response | Promise<Response>): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => handler(String(input))) as typeof fetch;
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
    const fixtureData = (FIXTURE as { data: unknown[] }).data;
    payload = { data: [...fixtureData, { id: "Brand-New-Model", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } }] };
    const refresh = registrations[0].config.refreshModels;
    assert.ok(refresh);
    const models = await refresh(refreshContext(true));
    assert.equal(models.length, 6);
    assert.ok(models.some((model) => model.id === "Brand-New-Model"));
    assert.deepEqual([...(handle.getState("llama-swap")?.pendingNewIds ?? [])], ["Brand-New-Model"]);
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
        { baseUrl: "http://down.example:9000", provider: "llama-swap-2", apiKey: "k" },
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
