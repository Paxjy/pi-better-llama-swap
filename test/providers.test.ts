/**
 * Tests for src/providers.ts — the kind-behavior descriptor table.
 * Both kinds queue bare entries for a load offer; only llama-swap has
 * an approval hold and a reprobe cycle, and each kind persists into
 * its own cache section. The descriptor is the single source of truth
 * for network facts and config defaults.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { PROVIDER_KINDS } from "../src/providers.ts";

test("both kinds have a descriptor with matching kind and label", () => {
  assert.equal(PROVIDER_KINDS["llama-swap"].kind, "llama-swap");
  assert.equal(PROVIDER_KINDS["llama-swap"].label, "llama-swap");
  assert.equal(PROVIDER_KINDS.radiance.kind, "radiance");
  assert.equal(PROVIDER_KINDS.radiance.label, "radiance");
});

test("both kinds offer loads; only llama-swap has an approval hold or reprobe", () => {
  assert.equal(PROVIDER_KINDS["llama-swap"].loadOffer, true);
  assert.equal(PROVIDER_KINDS.radiance.loadOffer, true);
  assert.equal(PROVIDER_KINDS["llama-swap"].approvalHold, true);
  assert.equal(PROVIDER_KINDS.radiance.approvalHold, false);
  assert.equal(PROVIDER_KINDS["llama-swap"].reprobe, true);
  assert.equal(PROVIDER_KINDS.radiance.reprobe, false);
});

test("each kind persists into its own stable cache section", () => {
  assert.equal(PROVIDER_KINDS["llama-swap"].cacheSection, "providers");
  assert.equal(PROVIDER_KINDS.radiance.cacheSection, "radianceProviders");
});

test("descriptor network facts match each kind's routes and auth policy", () => {
  const llama = PROVIDER_KINDS["llama-swap"];
  assert.equal(llama.discoverAuth, "none");
  assert.equal(llama.loadRequest?.path("M-1B"), "/v1/chat/completions");
  assert.deepEqual(JSON.parse(llama.loadRequest?.body?.("M-1B") ?? "{}"), {
    model: "M-1B",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
    stream: false,
  });
  assert.equal(llama.unloadPath("M-1B"), "/api/models/unload/M-1B");
  assert.equal(llama.unloadPath(".."), "/api/models/unload/%2E%2E");

  const radiance = PROVIDER_KINDS.radiance;
  assert.equal(radiance.discoverAuth, "bearer-if-present");
  assert.equal(radiance.loadRequest?.path("M-1B"), "/admin/models/M-1B/load");
  assert.equal(radiance.loadRequest?.body, undefined);
  assert.equal(radiance.unloadPath("M-1B"), "/admin/models/M-1B/unload");
});

test("descriptor config defaults are the per-kind sources of truth", () => {
  assert.equal(PROVIDER_KINDS["llama-swap"].settingsSection, "llama-swap");
  assert.equal(PROVIDER_KINDS["llama-swap"].envPrefix, "LLAMA_SWAP");
  assert.equal(PROVIDER_KINDS["llama-swap"].defaultBaseUrl, "http://localhost:8080");
  assert.equal(PROVIDER_KINDS["llama-swap"].defaultApiKey, "llama-server");
  assert.equal(PROVIDER_KINDS["llama-swap"].defaultMaxTokens, 32_768);
  assert.equal(PROVIDER_KINDS["llama-swap"].implicitDefault, true);

  assert.equal(PROVIDER_KINDS.radiance.settingsSection, "radiance");
  assert.equal(PROVIDER_KINDS.radiance.envPrefix, "RADIANCE");
  assert.equal(PROVIDER_KINDS.radiance.defaultBaseUrl, "http://localhost:8181");
  assert.equal(PROVIDER_KINDS.radiance.defaultApiKey, "radiance");
  assert.equal(PROVIDER_KINDS.radiance.defaultMaxTokens, 16_384);
  assert.equal(PROVIDER_KINDS.radiance.implicitDefault, false);
});
