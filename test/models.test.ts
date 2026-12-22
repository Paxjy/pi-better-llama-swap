/**
 * Tests for src/models.ts — raw entry → pi-ai Model.
 *
 * Cases to cover (from AGENTS.md "Testing"):
 *  - context window fallback chain: context_length → context_window →
 *    meta.llamaswap.n_ctx → configured fallback
 *  - input modalities: text only, text+image, missing → ["text"]
 *  - reasoning + thinkingLevelMap wired from efforts.ts; no-data → reasoning false
 *  - exclude regex filters IDs; output sorted deterministically by id
 *  - cost all zeros; maxTokens from fallback
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isEnrichedEntry, toPiModel, toPiModels } from "../src/models.ts";
import { parseModelEntry } from "../src/discover.ts";
import type { LlamaSwapModelEntry } from "../src/types.ts";

const OPTIONS = { contextWindowFallback: 64_000, maxTokensFallback: 32_768 };

test("isEnrichedEntry ignores empty metadata and accepts usable data", () => {
  // Never-loaded shape: id, meta.llamaswap.type, status only.
  assert.equal(isEnrichedEntry({ id: "a", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } }), false);
  assert.equal(isEnrichedEntry({ id: "a" }), false);
  assert.equal(isEnrichedEntry({ id: "a", context_length: 0 }), false);
  assert.equal(isEnrichedEntry({ id: "a", context_window: 0 }), false);
  assert.equal(isEnrichedEntry({ id: "a", meta: { n_ctx: 0 } }), false);
  assert.equal(isEnrichedEntry({ id: "a", capabilities: {} }), false);
  assert.equal(isEnrichedEntry({ id: "a", reasoning: {} }), false);
  assert.equal(isEnrichedEntry({ id: "a", reasoning: { supported_efforts: [] } }), false);
  assert.equal(isEnrichedEntry({ id: "a", reasoning_options: [] }), false);

  assert.equal(isEnrichedEntry({ id: "a", context_length: 256_000 }), true);
  assert.equal(isEnrichedEntry({ id: "a", context_window: 256_000 }), true);
  assert.equal(isEnrichedEntry({ id: "a", meta: { n_ctx: 65_536 } }), true);
  assert.equal(isEnrichedEntry({ id: "a", reasoning: { supported_efforts: ["low"] } }), true);
  assert.equal(isEnrichedEntry({ id: "a", capabilities: { effort: { low: { supported: true } } } }), true);
  assert.equal(isEnrichedEntry({ id: "a", capabilities: { thinking: { supported: true } } }), true);
  assert.equal(isEnrichedEntry({ id: "a", meta: { llamaswap: { reasoning: { efforts: ["high"] } } } }), true);
  assert.equal(isEnrichedEntry({ id: "a", reasoning_options: [{ type: "effort", values: ["low"] }] }), true);
});

test("toPiModel uses context_length first, then fallbacks", () => {
  assert.equal(toPiModel({ id: "a", context_length: 256_000, context_window: 1 }, OPTIONS).contextWindow, 256_000);
  assert.equal(toPiModel({ id: "a", context_window: 131_072 }, OPTIONS).contextWindow, 131_072);
  assert.equal(toPiModel({ id: "a", meta: { n_ctx: 65_536 } }, OPTIONS).contextWindow, 65_536);
  assert.equal(toPiModel({ id: "a", context_length: 0 }, OPTIONS).contextWindow, 64_000);
  assert.equal(toPiModel({ id: "a" }, OPTIONS).contextWindow, 64_000);
});

test("toPiModel falls through zero, negative, and non-numeric context values", () => {
  assert.equal(toPiModel({ id: "a", context_length: 0, context_window: 131_072 }, OPTIONS).contextWindow, 131_072);
  assert.equal(toPiModel({ id: "a", context_length: -1, context_window: 131_072 }, OPTIONS).contextWindow, 131_072);
  assert.equal(toPiModel({ id: "a", context_length: 0, context_window: -5, meta: { n_ctx: 65_536 } }, OPTIONS).contextWindow, 65_536);
  assert.equal(toPiModel({ id: "a", meta: { n_ctx: 0 } }, OPTIONS).contextWindow, 64_000);
  assert.equal(toPiModel({ id: "a", meta: { n_ctx: -100 } }, OPTIONS).contextWindow, 64_000);
  assert.equal(toPiModel({ id: "a", context_length: "256000" as never }, OPTIONS).contextWindow, 64_000);
});

test("toPiModels deduplicates duplicate ids, first occurrence wins", () => {
  const entries: LlamaSwapModelEntry[] = [
    { id: "dup", context_length: 65_536 },
    { id: "dup", context_length: 256_000 },
    { id: "other" },
  ];
  const models = toPiModels(entries, { ...OPTIONS, excludePattern: "" });
  assert.deepEqual(models.map((model) => model.id), ["dup", "other"]);
  assert.equal(models[0]?.contextWindow, 65_536);
});

test("toPiModel maps input_modalities and defaults to text", () => {
  assert.deepEqual(
    toPiModel({ id: "a", architecture: { input_modalities: ["text", "image"] } }, OPTIONS).input,
    ["text", "image"],
  );
  assert.deepEqual(toPiModel({ id: "a" }, OPTIONS).input, ["text"]);
  assert.deepEqual(toPiModel({ id: "a", architecture: { input_modalities: ["audio"] } }, OPTIONS).input, ["text"]);
});

test("toPiModel sets reasoning and thinkingLevelMap from effort data", () => {
  const model = toPiModel(
    { id: "a", reasoning: { supported_efforts: ["low", "high"] } },
    OPTIONS,
  );
  assert.equal(model.reasoning, true);
  assert.equal(model.thinkingLevelMap?.low, "low");
  assert.equal(model.thinkingLevelMap?.high, "high");
  assert.equal(model.thinkingLevelMap?.off, null);
  assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(model.maxTokens, 32_768);
  assert.equal(model.name, "a");
});

test("toPiModel disables reasoning when the server reports no efforts", () => {
  const model = toPiModel({ id: "strata" }, OPTIONS);
  assert.equal(model.reasoning, false);
  assert.ok(!("thinkingLevelMap" in model));
});

test("toPiModel disables reasoning when efforts have no pi levels", () => {
  // "auto" is a real effort word, but with no pi level there is no
  // thinkingLevelMap for /thinking to use — reasoning must stay off.
  const model = toPiModel(
    { id: "a", reasoning: { supported_efforts: ["auto"] } },
    OPTIONS,
  );
  assert.equal(model.reasoning, false);
  assert.ok(!("thinkingLevelMap" in model));
});

test("toPiModel enables reasoning from capabilities.thinking without a map", () => {
  const model = toPiModel({ id: "a", capabilities: { thinking: { supported: true } } }, OPTIONS);
  assert.equal(model.reasoning, true);
  assert.ok(!("thinkingLevelMap" in model));
});

test("toPiModels applies exclude and sorts by id", () => {
  const entries: LlamaSwapModelEntry[] = [
    { id: "z-model" },
    { id: "embedding-x" },
    { id: "a-model" },
  ];
  const models = toPiModels(entries, { ...OPTIONS, excludePattern: "embedding" });
  assert.deepEqual(models.map((model) => model.id), ["a-model", "z-model"]);
});

test("toPiModels tolerates an invalid exclude regex", () => {
  const models = toPiModels([{ id: "a" }], { ...OPTIONS, excludePattern: "(" });
  assert.deepEqual(models.map((model) => model.id), ["a"]);
});

test("toPiModel deduplicates input modalities", () => {
  assert.deepEqual(
    toPiModel({ id: "a", architecture: { input_modalities: ["text", "text", "image", "image"] } }, OPTIONS).input,
    ["text", "image"],
  );
});

test("fixture end-to-end: live payload maps to enriched and bare models", () => {
  const payload = JSON.parse(
    readFileSync(new URL("./fixtures/models-live.json", import.meta.url), "utf8"),
  ) as { data: unknown[] };
  const entries = payload.data
    .map((raw) => parseModelEntry(raw))
    .filter((entry): entry is LlamaSwapModelEntry => entry !== null);
  const models = toPiModels(entries, {
    contextWindowFallback: 128_000,
    maxTokensFallback: 32_768,
    excludePattern: "",
  });
  assert.equal(models.length, 5);
  assert.deepEqual(
    models.map((model) => model.id),
    [...models.map((model) => model.id)].sort(),
  );
  const claude = models.find((model) => model.id === "Muse-Glimmer-1.5-30B");
  assert.equal(claude?.contextWindow, 256_000);
  assert.equal(claude?.reasoning, true);
  assert.equal(claude?.thinkingLevelMap?.xhigh, "xhigh");
  assert.equal(claude?.thinkingLevelMap?.max, undefined);
  const nemo = models.find((model) => model.id === "NemoChonk-Nano-95B");
  assert.equal(nemo?.thinkingLevelMap?.max, "max");
  assert.equal(nemo?.thinkingLevelMap?.medium, null);
  const bare = models.find((model) => model.id === "Qwen4-35b-3a");
  assert.equal(bare?.contextWindow, 128_000);
  assert.equal(bare?.reasoning, false);
  assert.ok(!("thinkingLevelMap" in (bare ?? {})));
});
