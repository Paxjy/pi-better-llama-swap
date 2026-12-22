/**
 * Tests for src/notify.ts — outcome-notice wording.
 *
 * Cases:
 *  - first-ever failure (no baseline) → config hint, not the raw error
 *  - later failure (baseline exists) → raw error passed through
 *  - first-load abort → raw error (an abort is not a wrong host)
 *  - success with zero models → "no models discovered" with the baseUrl
 *  - success with models → null (healthy, no notice)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomeNotice, type DiscoveryOutcome } from "../src/notify.ts";

const BASE: DiscoveryOutcome = {
  provider: "llama-swap",
  baseUrl: "http://localhost:8080",
  lastError: null,
  lastModelCount: 3,
  hasBaseline: true,
};

test("first-load failure points at the config, not the raw fetch error", () => {
  const notice = outcomeNotice({
    ...BASE,
    lastError: "Discovery failed: could not reach http://100.113.199.63:8080 (ECONNREFUSED)",
    hasBaseline: false,
  });
  assert.deepEqual(notice, {
    message:
      "llama-swap: could not reach http://localhost:8080 on first load — check the llama-swap URL (LLAMA_SWAP_URL or settings.json) and that llama-swap is running.",
    type: "warning",
  });
});

test("later failure keeps the detailed error", () => {
  const notice = outcomeNotice({
    ...BASE,
    lastError: "Discovery failed: HTTP 500 from llama-swap",
  });
  assert.deepEqual(notice, {
    message: "llama-swap: Discovery failed: HTTP 500 from llama-swap",
    type: "warning",
  });
});

test("first-load abort passes the raw error through", () => {
  const notice = outcomeNotice({
    ...BASE,
    lastError: "Discovery aborted",
    hasBaseline: false,
  });
  assert.deepEqual(notice, {
    message: "llama-swap: Discovery aborted",
    type: "warning",
  });
});

test("successful discovery with zero models warns with the baseUrl", () => {
  const notice = outcomeNotice({ ...BASE, lastModelCount: 0 });
  assert.deepEqual(notice, {
    message:
      "llama-swap: no models discovered at http://localhost:8080 — check llama-swap has models configured.",
    type: "warning",
  });
});

test("healthy outcome produces no notice", () => {
  assert.equal(outcomeNotice(BASE), null);
});
