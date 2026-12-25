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
import {
  defaultApiKeyReminder,
  formatAge,
  outcomeNotice,
  restartNotice,
  type DiscoveryOutcome,
} from "../src/notify.ts";

const BASE: DiscoveryOutcome = {
  provider: "llama-swap",
  baseUrl: "http://localhost:8080",
  lastError: null,
  lastModelCount: 3,
  hasBaseline: true,
};

test("radiance first-load failure names Radiance and RADIANCE_URL", () => {
  const notice = outcomeNotice({
    provider: "radiance",
    baseUrl: "http://localhost:8181",
    kind: "radiance",
    lastError: "Discovery failed: could not reach http://localhost:8181",
    lastModelCount: 0,
    hasBaseline: false,
    servedFromCache: false,
  });
  assert.equal(notice?.type, "warning");
  assert.match(notice?.message ?? "", /Radiance/);
  assert.match(notice?.message ?? "", /RADIANCE_URL/);
});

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

test("serving a restored cache names its age instead of first-load wording", () => {
  const notice = outcomeNotice({
    ...BASE,
    lastError: "Discovery failed: could not reach http://localhost:8080 (ECONNREFUSED)",
    hasBaseline: false,
    servedFromCache: true,
    cacheAgeMs: 3 * 3_600_000,
  });
  assert.deepEqual(notice, {
    message:
      "llama-swap: could not reach http://localhost:8080 — showing last known catalog from 3 h ago; check the llama-swap URL (LLAMA_SWAP_URL or settings.json) and that llama-swap is running.",
    type: "warning",
  });
});

test("formatAge buckets minutes, hours, and days", () => {
  assert.equal(formatAge(30_000), "less than a minute");
  assert.equal(formatAge(90_000), "2 min");
  assert.equal(formatAge(5 * 3_600_000), "5 h");
  assert.equal(formatAge(2 * 86_400_000), "2 d");
});

test("defaultApiKeyReminder names the provider's /login command for both kinds", () => {
  const swap = defaultApiKeyReminder("llama-swap", "llama-swap");
  assert.equal(swap.type, "info");
  assert.match(swap.message, /llama-swap: no API key configured/);
  assert.match(swap.message, /\/login llama-swap/);
  assert.match(swap.message, /local servers ignore it/);

  const radiance = defaultApiKeyReminder("radiance", "radiance");
  assert.equal(radiance.type, "info");
  assert.match(radiance.message, /radiance: no API key configured/);
  assert.match(radiance.message, /\/login radiance/);
  assert.match(radiance.message, /RADIANCE_API_KEY/);
  assert.match(radiance.message, /keyless discovery/);

  // A renamed provider ID flows into the command verbatim.
  assert.match(defaultApiKeyReminder("radiance-2", "radiance").message, /\/login radiance-2/);
});

test("restartNotice explains the lost detection cache and the remedies", () => {
  const notice = restartNotice("llama-swap");
  assert.equal(notice.type, "warning");
  assert.match(notice.message, /restarted/);
  assert.match(notice.message, /\/llama-swap-load/);
});
