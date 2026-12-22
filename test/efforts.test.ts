/**
 * Tests for src/efforts.ts — pure effort extraction and thinkingLevelMap
 * construction. Run with: npm test  (node --experimental-strip-types --test test/)
 *
 * Cases to cover (from AGENTS.md "Testing"):
 *  - each of the four effort sources, in priority order
 *  - capabilities.effort with supported: false entries (must be excluded)
 *  - no effort data at all (Strata) → extractEfforts returns null
 *  - identity mapping only; xhigh/max opt-in
 *  - off mapping only when thinking disableable is verified
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildThinkingLevelMap, extractEfforts } from "../src/efforts.ts";
import type { LlamaSwapModelEntry } from "../src/types.ts";

test("extractEfforts prefers reasoning.supported_efforts", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    reasoning: { supported_efforts: ["low", "high"] },
    capabilities: { effort: { medium: { supported: true } } },
    meta: { llamaswap: { reasoning: { efforts: ["medium"] } } },
  };
  assert.deepEqual(extractEfforts(entry)?.supported, ["low", "high"]);
});

test("extractEfforts falls back to capabilities.effort (supported only)", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    capabilities: {
      effort: {
        low: { supported: true },
        medium: { supported: false },
        high: { supported: true },
        supported: true,
      },
    },
  };
  assert.deepEqual(extractEfforts(entry)?.supported.sort(), ["high", "low"]);
});

test("extractEfforts falls back to meta.llamaswap.reasoning.efforts", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    meta: { llamaswap: { reasoning: { efforts: ["low", "xhigh"], supported: true } } },
  };
  assert.deepEqual(extractEfforts(entry)?.supported, ["low", "xhigh"]);
});

test("extractEfforts falls back to reasoning_options", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    reasoning_options: [
      { type: "effort", values: ["medium", "high"] },
      { type: "other", values: ["low"] },
    ],
  };
  assert.deepEqual(extractEfforts(entry)?.supported, ["medium", "high"]);
});

test("extractEfforts returns null when no effort data is present", () => {
  assert.equal(extractEfforts({ id: "strata-model" }), null);
  assert.equal(
    extractEfforts({ id: "m", capabilities: { effort: { supported: true } } }),
    null,
  );
});

test("extractEfforts reports thinkingDisableable from disabled type", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    reasoning: { supported_efforts: ["low"] },
    capabilities: { thinking: { supported: true, types: { disabled: { supported: true } } } },
  };
  assert.equal(extractEfforts(entry)?.thinkingDisableable, true);
});

test("buildThinkingLevelMap is identity and nulls unsupported base levels", () => {
  const map = buildThinkingLevelMap({ supported: ["low", "high"], thinkingDisableable: false });
  assert.deepEqual(map, { off: null, minimal: null, low: "low", medium: null, high: "high" });
});

test("buildThinkingLevelMap includes xhigh/max only when reported", () => {
  const withMax = buildThinkingLevelMap({ supported: ["low", "high", "max"], thinkingDisableable: false });
  assert.equal(withMax?.max, "max");
  assert.ok(!("xhigh" in (withMax ?? {})));
  const plain = buildThinkingLevelMap({ supported: ["low"], thinkingDisableable: false });
  assert.ok(!("xhigh" in (plain ?? {})));
  assert.ok(!("max" in (plain ?? {})));
});

test("buildThinkingLevelMap keeps off null even when thinking is disableable", () => {
  // No disabling value has been verified live yet; never guess one.
  const map = buildThinkingLevelMap({ supported: ["low", "high"], thinkingDisableable: true });
  assert.equal(map?.off, null);
});

test("buildThinkingLevelMap returns undefined for unrecognized efforts", () => {
  assert.equal(buildThinkingLevelMap({ supported: ["turbo"], thinkingDisableable: false }), undefined);
});

test("extractEfforts ignores boolean capabilities.effort entries", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    capabilities: { effort: { low: true as unknown as { supported: boolean }, high: { supported: true } } },
  };
  assert.deepEqual(extractEfforts(entry)?.supported, ["high"]);
});

test("extractEfforts ignores meta efforts when supported is false", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    meta: { llamaswap: { reasoning: { efforts: ["low", "high"], supported: false } } },
  };
  assert.equal(extractEfforts(entry), null);
});

test("extractEfforts filters non-string reasoning_option values", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    reasoning_options: [
      { type: "effort", values: ["low", 42 as unknown as string, "", "high"] },
    ],
  };
  assert.deepEqual(extractEfforts(entry)?.supported, ["low", "high"]);
});

test("extractEfforts deduplicates effort words", () => {
  const entry: LlamaSwapModelEntry = {
    id: "m",
    reasoning: { supported_efforts: ["low", "low", "high"] },
  };
  assert.deepEqual(extractEfforts(entry)?.supported, ["low", "high"]);
});
