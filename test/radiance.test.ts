import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  discoverRadianceModels,
  discoverRadianceModelsDetailed,
  isEnrichedRadianceEntry,
  parseRadianceEntry,
  toRadiancePiModels,
} from "../src/radiance.ts";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/radiance-models.json", import.meta.url), "utf8"),
) as { data: unknown[] };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("discoverRadianceModelsDetailed parses the live fixture with a single GET", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const result = await discoverRadianceModelsDetailed({
    baseUrl: "http://radiance:8181",
    timeoutMs: 5_000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init });
      return jsonResponse(FIXTURE);
    },
  });
  assert.equal(result.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://radiance:8181/v1/models");
  assert.equal(calls[0].init?.method, "GET");
  assert.equal(new Headers(calls[0].init?.headers).get("authorization"), null);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].id, "Muse-Glimmer-1.5-30B");
  assert.equal(result.entries[0].max_model_len, 262144);
  assert.equal(result.entries[0].state, "resident");
  assert.deepEqual(result.entries[0].capabilities?.reasoning_efforts, [
    "none", "minimal", "low", "medium", "high", "xhigh",
  ]);
  assert.equal(result.entries[0].capabilities?.image, true);
  assert.equal(result.entries[0].capabilities?.video, true);
  assert.equal(result.entries[0].capabilities?.audio, false);
});

test("discovery sends the configured bearer key without logging it", async () => {
  const logs: string[] = [];
  let authorization: string | null = null;
  const result = await discoverRadianceModelsDetailed({
    baseUrl: "http://radiance:8181",
    apiKey: "test-secret",
    log: (message) => logs.push(message),
    fetchImpl: async (_url, init) => {
      authorization = new Headers(init?.headers).get("authorization");
      return jsonResponse(FIXTURE);
    },
  });
  assert.equal(result.error, null);
  assert.equal(authorization, "Bearer test-secret");
  assert.equal(logs.some((message) => message.includes("test-secret")), false);
});

test("parseRadianceEntry skips malformed entries and cold entries map identically", () => {
  assert.equal(parseRadianceEntry({}), null);
  assert.equal(parseRadianceEntry({ id: "  " }), null);
  const cold = parseRadianceEntry({
    id: "cold-model",
    max_model_len: 131072,
    state: "cold",
    capabilities: { reasoning: true, reasoning_efforts: ["low", "high"] },
  });
  assert.equal(cold?.state, "cold");
  const [model] = toRadiancePiModels([cold!], {
    contextWindowFallback: 128000,
    maxTokensFallback: 16384,
    excludePattern: "",
  });
  assert.equal(model.contextWindow, 131072);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, {
    off: null,
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
  });
});

test("toRadiancePiModels maps the live fixture to a pi model", () => {
  const models = toRadiancePiModels(
    FIXTURE.data.map((raw) => parseRadianceEntry(raw)!),
    { contextWindowFallback: 128000, maxTokensFallback: 16384, excludePattern: "" },
  );
  assert.equal(models.length, 1);
  assert.equal(models[0].id, "Muse-Glimmer-1.5-30B");
  assert.equal(models[0].contextWindow, 262144);
  assert.equal(models[0].maxTokens, 16384);
  assert.deepEqual(models[0].input, ["text", "image"]);
  assert.equal(models[0].reasoning, true);
  assert.deepEqual(models[0].thinkingLevelMap, {
    off: "none",
    minimal: "minimal",
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
  });
});

test("toRadiancePiModels uses fallbacks and no reasoning without effort data", () => {
  const models = toRadiancePiModels(
    [parseRadianceEntry({ id: "plain", capabilities: { image: false } })!],
    { contextWindowFallback: 64000, maxTokensFallback: 16384, excludePattern: "" },
  );
  assert.equal(models[0].contextWindow, 64000);
  assert.deepEqual(models[0].input, ["text"]);
  assert.equal(models[0].reasoning, false);
  assert.equal(models[0].thinkingLevelMap, undefined);
});

test("discoverRadianceModels returns [] on HTTP errors and malformed envelopes", async () => {
  assert.deepEqual(
    await discoverRadianceModels({
      baseUrl: "http://radiance:8181",
      fetchImpl: async () => jsonResponse({ error: "boom" }, 500),
    }),
    [],
  );
  assert.deepEqual(
    await discoverRadianceModels({
      baseUrl: "http://radiance:8181",
      fetchImpl: async () => jsonResponse({ nope: true }),
    }),
    [],
  );
});

test("toRadiancePiModels deduplicates by first occurrence, excludes, and sorts", () => {
  const models = toRadiancePiModels(
    [
      parseRadianceEntry({ id: "b", max_model_len: 1000 })!,
      parseRadianceEntry({ id: "a", max_model_len: 2000 })!,
      parseRadianceEntry({ id: "b", max_model_len: 9999 })!,
      parseRadianceEntry({ id: "skip-me", max_model_len: 3000 })!,
    ],
    { contextWindowFallback: 128000, maxTokensFallback: 16384, excludePattern: "^skip" },
  );
  assert.deepEqual(models.map((model) => model.id), ["a", "b"]);
  assert.equal(models.find((model) => model.id === "b")?.contextWindow, 1000);
});
test("parseRadianceEntry treats empty or unknown-only capabilities as bare", () => {
  assert.equal(parseRadianceEntry({ id: "Cold-1B", capabilities: {} })?.capabilities, undefined);
  assert.equal(parseRadianceEntry({ id: "Cold-1B", capabilities: { unknownField: true } })?.capabilities, undefined);
  assert.equal(parseRadianceEntry({ id: "Cold-1B", capabilities: { chat: "yes" } })?.capabilities, undefined);
  assert.equal(isEnrichedRadianceEntry(parseRadianceEntry({ id: "Cold-1B", capabilities: {} })!), false);
  assert.equal(isEnrichedRadianceEntry(parseRadianceEntry({ id: "Cold-1B", capabilities: { reasoning: true } })!), true);
});
