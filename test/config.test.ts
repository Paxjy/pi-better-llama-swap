/**
 * Tests for src/config.ts — env > config file > defaults, normalization.
 *
 * Cases to cover (from AGENTS.md "Pi API decisions" and docs/configuration.md):
 *  - env vars override the settings.json "llama-swap" section
 *  - baseUrl normalization: trailing slash stripped; trailing /v1 rejected
 *    (fall back to default, not guessed)
 *  - instances array in file defines structure; env vars do not apply then
 *  - missing/malformed settings.json → defaults, never throws
 *  - duplicate provider IDs rejected; one bad instance does not sink others
 *  - PI_CODING_AGENT_DIR honored when resolving settings.json
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_EXCLUDE_PATTERN,
  isLlamaSwapUrlConfigured,
  loadConfig,
  normalizeInstance,
  resolveRadianceProbeApiKey,
} from "../src/config.ts";

function tempAgentDir(settings?: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-local-llm-harbor-config-"));
  if (settings !== undefined) {
    writeFileSync(join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  return dir;
}

test("loadConfig falls back to defaults on missing settings", () => {
  const config = loadConfig({ env: {}, agentDir: tempAgentDir() });
  assert.equal(config.instances.length, 1);
  assert.equal(config.instances[0].baseUrl, "http://localhost:8080");
  assert.equal(config.instances[0].provider, "llama-swap");
  assert.equal(config.instances[0].apiKey, "llama-server");
  assert.equal(config.persistCache, true);
  assert.equal(config.explicitlyConfigured, false);
  assert.equal(config.hasInstances, false);
  assert.equal(config.cacheFile, join(dirname(config.stateFile), "pi-better-llama-swap-cache.json"));
  assert.ok(config.stateFile.endsWith("pi-better-llama-swap-state.json"));
  assert.equal(config.contextWindowFallback, 128_000);
  assert.equal(config.maxTokensFallback, 32_768);
  assert.equal(config.fetchTimeoutMs, 10_000);
  assert.equal(config.loadTimeoutMs, 300_000);
  assert.equal(config.promptLoad, true);
  assert.equal(config.verbose, false);
});

test("loadConfig falls back to defaults on malformed settings", () => {
  const config = loadConfig({ env: {}, agentDir: tempAgentDir("{ not json") });
  assert.equal(config.instances[0].baseUrl, "http://localhost:8080");
  assert.equal(config.contextWindowFallback, 128_000);
});

test("loadConfig reads flat fields from the settings file", () => {
  const config = loadConfig({
    env: {},
    agentDir: tempAgentDir({
      "llama-swap": { url: "http://file:9000/", provider: "file-prov", apiKey: "file-key", contextWindow: 111, maxTokens: 222 },
    }),
  });
  assert.equal(config.instances[0].baseUrl, "http://file:9000");
  assert.equal(config.instances[0].provider, "file-prov");
  assert.equal(config.instances[0].apiKey, "file-key");
  assert.equal(config.contextWindowFallback, 111);
  assert.equal(config.maxTokensFallback, 222);
});

test("loadConfig prefers env vars over the settings file", () => {
  const config = loadConfig({
    env: {
      LLAMA_SWAP_URL: "http://env:8000/",
      LLAMA_SWAP_PROVIDER: "env-prov",
      LLAMA_SWAP_API_KEY: "env-key",
      LLAMA_SWAP_CONTEXT_WINDOW: "999",
      LLAMA_SWAP_MAX_TOKENS: "888",
      LLAMA_SWAP_TIMEOUT_MS: "777",
      LLAMA_SWAP_LOAD_TIMEOUT_MS: "424242",
      LLAMA_SWAP_VERBOSE: "1",
      LLAMA_SWAP_PROMPT_LOAD: "0",
    },
    agentDir: tempAgentDir({
      "llama-swap": { url: "http://file:9000", provider: "file-prov", apiKey: "file-key", contextWindow: 111, maxTokens: 222, timeoutMs: 333, loadTimeoutMs: 123, promptLoad: true },
    }),
  });
  assert.equal(config.instances[0].baseUrl, "http://env:8000");
  assert.equal(config.instances[0].provider, "env-prov");
  assert.equal(config.instances[0].apiKey, "env-key");
  assert.equal(config.contextWindowFallback, 999);
  assert.equal(config.maxTokensFallback, 888);
  assert.equal(config.fetchTimeoutMs, 777);
  assert.equal(config.loadTimeoutMs, 424242);
  assert.equal(config.verbose, true);
  assert.equal(config.promptLoad, false);
});

test("normalizeInstance applies Radiance defaults for kind=radiance", () => {
  const instance = normalizeInstance({ kind: "radiance", url: "http://localhost:8181/" });
  assert.deepEqual(instance, {
    kind: "radiance",
    baseUrl: "http://localhost:8181",
    provider: "radiance",
    apiKey: "radiance",
    maxTokens: 16384,
  });
});

test("normalizeInstance rejects an unknown kind", () => {
  assert.equal(normalizeInstance({ kind: "vllm", url: "http://localhost:9000" }), null);
});

test("normalizeInstance strips trailing slash and rejects /v1 suffix", () => {
  assert.equal(normalizeInstance({ url: "http://localhost:8080/" })?.baseUrl, "http://localhost:8080");
  assert.equal(normalizeInstance({ url: "http://localhost:8080/v1" }), null);
  assert.equal(normalizeInstance({ url: "http://localhost:8080/v1/" }), null);
  assert.equal(normalizeInstance({ url: "not a url" }), null);
  assert.equal(normalizeInstance(null), null);
});

test("normalizeInstance rejects a missing url instead of defaulting", () => {
  assert.equal(normalizeInstance({ provider: "p" }), null);
  assert.equal(normalizeInstance({}), null);
});

test("an invalid LLAMA_SWAP_URL falls back to the settings.json url", () => {
  const warnings: string[] = [];
  const config = loadConfig({
    env: { LLAMA_SWAP_URL: "http://env:9000/v1" },
    agentDir: tempAgentDir({ "llama-swap": { url: "http://file:8080" } }),
    log: (message) => warnings.push(message),
  });
  assert.equal(config.instances[0].baseUrl, "http://file:8080");
  assert.ok(warnings.some((message) => message.includes("LLAMA_SWAP_URL")));
});

test("an invalid LLAMA_SWAP_URL and settings url fall back to the default", () => {
  const config = loadConfig({
    env: { LLAMA_SWAP_URL: "not a url" },
    agentDir: tempAgentDir({ "llama-swap": { url: "http://file:8080/v1" } }),
  });
  assert.equal(config.instances[0].baseUrl, "http://localhost:8080");
});

test("loadConfig uses instances from the file and ignores env vars", () => {
  const config = loadConfig({
    env: { LLAMA_SWAP_URL: "http://ignored:1", LLAMA_SWAP_PROVIDER: "ignored" },
    agentDir: tempAgentDir({
      "llama-swap": {
        instances: [
          { url: "http://a:1/", provider: "a" },
          { url: "http://b:2", provider: "b", apiKey: "k2" },
        ],
      },
    }),
  });
  assert.equal(config.instances.length, 2);
  assert.equal(config.instances[0].baseUrl, "http://a:1");
  assert.equal(config.instances[0].apiKey, "llama-server");
  assert.equal(config.instances[1].provider, "b");
  assert.equal(config.instances[1].apiKey, "k2");
});

test("loadConfig reads loadTimeoutMs from the file only when instances are present", () => {
  const config = loadConfig({
    env: { LLAMA_SWAP_LOAD_TIMEOUT_MS: "999999" },
    agentDir: tempAgentDir({
      "llama-swap": {
        instances: [{ url: "http://a:1", provider: "a" }],
        loadTimeoutMs: 60_000,
      },
    }),
  });
  assert.equal(config.loadTimeoutMs, 60_000);
});

test("loadConfig resolves maxParallelLoads with env > file > default, clamped to 1-4", () => {
  const defaults = loadConfig({ env: {}, agentDir: tempAgentDir({}) });
  assert.equal(defaults.maxParallelLoads, 1);

  const fromFile = loadConfig({
    env: {},
    agentDir: tempAgentDir({ "llama-swap": { maxParallelLoads: 3 } }),
  });
  assert.equal(fromFile.maxParallelLoads, 3);

  const envWins = loadConfig({
    env: { LLAMA_SWAP_MAX_PARALLEL_LOADS: "2" },
    agentDir: tempAgentDir({ "llama-swap": { maxParallelLoads: 3 } }),
  });
  assert.equal(envWins.maxParallelLoads, 2);

  const clamped = loadConfig({
    env: { LLAMA_SWAP_MAX_PARALLEL_LOADS: "99" },
    agentDir: tempAgentDir({}),
  });
  assert.equal(clamped.maxParallelLoads, 4);

  const invalid = loadConfig({
    env: { LLAMA_SWAP_MAX_PARALLEL_LOADS: "0" },
    agentDir: tempAgentDir({}),
  });
  assert.equal(invalid.maxParallelLoads, 1);
});

test("loadConfig reads maxParallelLoads from the file only when instances are present", () => {
  const config = loadConfig({
    env: { LLAMA_SWAP_MAX_PARALLEL_LOADS: "4" },
    agentDir: tempAgentDir({
      "llama-swap": {
        instances: [{ url: "http://a:1", provider: "a" }],
        maxParallelLoads: 2,
      },
    }),
  });
  assert.equal(config.maxParallelLoads, 2);
});

test("loadConfig rejects duplicate provider IDs without sinking others", () => {
  const config = loadConfig({
    env: {},
    agentDir: tempAgentDir({
      "llama-swap": {
        instances: [
          { url: "http://a:1", provider: "dup" },
          { url: "http://bad:1/v1", provider: "bad" },
          { url: "http://c:3", provider: "dup" },
          { url: "http://d:4", provider: "d" },
        ],
      },
    }),
  });
  assert.deepEqual(
    config.instances.map((instance) => instance.provider),
    ["dup", "d"],
  );
});

test("loadConfig adds a Radiance instance from the radiance settings section", () => {
  const config = loadConfig({
    env: {},
    agentDir: tempAgentDir({
      "llama-swap": { url: "http://swap:8080" },
      radiance: { url: "http://radiance:8181" },
    }),
  });
  assert.deepEqual(
    config.instances.map((instance) => [instance.kind, instance.baseUrl, instance.provider, instance.maxTokens]),
    [
      ["llama-swap", "http://swap:8080", "llama-swap", undefined],
      ["radiance", "http://radiance:8181", "radiance", 16384],
    ],
  );
  assert.equal(config.explicitlyConfigured, true);
});

test("RADIANCE_URL env overrides the radiance settings section", () => {
  const config = loadConfig({
    env: { RADIANCE_URL: "http://env-radiance:8181", RADIANCE_MAX_TOKENS: "4096" },
    agentDir: tempAgentDir({ radiance: { url: "http://file-radiance:8181" } }),
  });
  const radiance = config.instances.find((instance) => instance.kind === "radiance");
  assert.equal(radiance?.baseUrl, "http://env-radiance:8181");
  assert.equal(radiance?.maxTokens, 4096);
});

test("instances entries may declare kind=radiance", () => {
  const config = loadConfig({
    env: {},
    agentDir: tempAgentDir({
      "llama-swap": {
        instances: [
          { url: "http://swap:8080", provider: "llama-swap" },
          { kind: "radiance", url: "http://radiance:8181", provider: "radiance", maxTokens: 8192 },
        ],
      },
    }),
  });
  assert.equal(config.instances[1].kind, "radiance");
  assert.equal(config.instances[1].maxTokens, 8192);
});

test("loadConfig honors PI_CODING_AGENT_DIR", () => {
  const dir = tempAgentDir({ "llama-swap": { url: "http://via-env-dir:1234" } });
  const config = loadConfig({ env: { PI_CODING_AGENT_DIR: dir } });
  assert.equal(config.instances[0].baseUrl, "http://via-env-dir:1234");
});

test("loadConfig ignores invalid env numbers and falls back", () => {
  const config = loadConfig({
    env: { LLAMA_SWAP_CONTEXT_WINDOW: "not-a-number", LLAMA_SWAP_TIMEOUT_MS: "-5", LLAMA_SWAP_LOAD_TIMEOUT_MS: "-1" },
    agentDir: tempAgentDir({ "llama-swap": { contextWindow: 4242 } }),
  });
  assert.equal(config.contextWindowFallback, 4242);
  assert.equal(config.fetchTimeoutMs, 10_000);
  assert.equal(config.loadTimeoutMs, 300_000);
});

test("loadConfig rejects invalid timeout values without breaking precedence", () => {
  const flat = loadConfig({
    env: {
      LLAMA_SWAP_TIMEOUT_MS: "0.5",
      LLAMA_SWAP_LOAD_TIMEOUT_MS: "100000000000000000000",
    },
    agentDir: tempAgentDir({
      "llama-swap": { timeoutMs: 1234, loadTimeoutMs: 5678 },
    }),
  });
  assert.equal(flat.fetchTimeoutMs, 1234);
  assert.equal(flat.loadTimeoutMs, 5678);

  const instances = loadConfig({
    env: {},
    agentDir: tempAgentDir({
      "llama-swap": {
        instances: [{ url: "http://a:1" }],
        timeoutMs: 0.5,
        fetchTimeoutMs: 2_147_483_648,
        loadTimeoutMs: 1.5,
      },
    }),
  });
  assert.equal(instances.fetchTimeoutMs, 10_000);
  assert.equal(instances.loadTimeoutMs, 300_000);

  const boundary = loadConfig({
    env: { LLAMA_SWAP_TIMEOUT_MS: "2147483647" },
    agentDir: tempAgentDir(),
  });
  assert.equal(boundary.fetchTimeoutMs, 2_147_483_647);
});

test("loadConfig falls back to the default instance for a malformed instances list", () => {
  const config = loadConfig({
    env: {},
    agentDir: tempAgentDir({ "llama-swap": { instances: "nope" } }),
  });
  assert.equal(config.instances.length, 1);
  assert.equal(config.instances[0].baseUrl, "http://localhost:8080");
  const empty = loadConfig({
    env: {},
    agentDir: tempAgentDir({ "llama-swap": { instances: [] } }),
  });
  assert.equal(empty.instances.length, 1);
  assert.equal(empty.instances[0].provider, "llama-swap");
});

test("loadConfig ignores an invalid LLAMA_SWAP_EXCLUDE regex", () => {
  const config = loadConfig({
    env: { LLAMA_SWAP_EXCLUDE: "(" },
    agentDir: tempAgentDir(),
  });
  assert.equal(config.excludePattern, DEFAULT_EXCLUDE_PATTERN);
});

test("loadConfig parses boolean env flags and requires booleans in the file", () => {
  assert.equal(
    loadConfig({ env: { LLAMA_SWAP_PROMPT_LOAD: "false" }, agentDir: tempAgentDir() }).promptLoad,
    false,
  );
  assert.equal(
    loadConfig({ env: {}, agentDir: tempAgentDir({ "llama-swap": { promptLoad: "false" } }) }).promptLoad,
    true,
  );
});

test("persistCache resolves env > file > default, file-only under instances", () => {
  assert.equal(loadConfig({ env: {}, agentDir: tempAgentDir({}) }).persistCache, true);
  assert.equal(
    loadConfig({ env: {}, agentDir: tempAgentDir({ "llama-swap": { persistCache: false } }) }).persistCache,
    false,
  );
  assert.equal(
    loadConfig({
      env: { LLAMA_SWAP_PERSIST_CACHE: "1" },
      agentDir: tempAgentDir({ "llama-swap": { persistCache: false } }),
    }).persistCache,
    true,
  );
  const logged: string[] = [];
  assert.equal(
    loadConfig({
      env: { LLAMA_SWAP_PERSIST_CACHE: "maybe" },
      agentDir: tempAgentDir({}),
      log: (message) => logged.push(message),
    }).persistCache,
    true,
  );
  assert.ok(logged.some((message) => message.includes("LLAMA_SWAP_PERSIST_CACHE")));
  // Instances: env does not overlay.
  assert.equal(
    loadConfig({
      env: { LLAMA_SWAP_PERSIST_CACHE: "0" },
      agentDir: tempAgentDir({ "llama-swap": { instances: [{ url: "http://x:8080" }] } }),
    }).persistCache,
    true,
  );
});

test("explicitlyConfigured is true only for explicit baseUrl sources", () => {
  assert.equal(loadConfig({ env: {}, agentDir: tempAgentDir({}) }).explicitlyConfigured, false);
  assert.equal(
    loadConfig({ env: { LLAMA_SWAP_URL: "http://env:8080" }, agentDir: tempAgentDir({}) }).explicitlyConfigured,
    true,
  );
  assert.equal(
    loadConfig({ env: {}, agentDir: tempAgentDir({ "llama-swap": { url: "http://file:8080" } }) })
      .explicitlyConfigured,
    true,
  );
  const withInstances = loadConfig({
    env: {},
    agentDir: tempAgentDir({ "llama-swap": { instances: [{ url: "http://x:8080" }] } }),
  });
  assert.equal(withInstances.explicitlyConfigured, true);
  assert.equal(withInstances.hasInstances, true);
});

function tempAgentDirWithAuth(auth: unknown): string {
  const dir = tempAgentDir();
  writeFileSync(join(dir, "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth));
  return dir;
}

test("apiKey falls back to a literal auth.json entry for the provider", () => {
  const config = loadConfig({
    env: {},
    agentDir: tempAgentDirWithAuth({ "llama-swap": { type: "api_key", key: "from-auth" } }),
  });
  assert.equal(config.instances[0].apiKey, "from-auth");
});

test("auth.json reference keys and corrupt files are ignored", () => {
  for (const key of ["$LLAMA_KEY", "${LLAMA_KEY}", "!cat ~/.key"]) {
    const config = loadConfig({
      env: {},
      agentDir: tempAgentDirWithAuth({ "llama-swap": { type: "api_key", key } }),
    });
    assert.equal(config.instances[0].apiKey, "llama-server", `reference key ${key} must be ignored`);
  }
  assert.equal(
    loadConfig({ env: {}, agentDir: tempAgentDirWithAuth("{ broken") }).instances[0].apiKey,
    "llama-server",
  );
  assert.equal(
    loadConfig({
      env: {},
      agentDir: tempAgentDirWithAuth({ "llama-swap": { type: "oauth", access: "x" } }),
    }).instances[0].apiKey,
    "llama-server",
  );
});

test("env and settings apiKey win over auth.json", () => {
  const dir = tempAgentDirWithAuth({ "llama-swap": { type: "api_key", key: "from-auth" } });
  assert.equal(loadConfig({ env: { LLAMA_SWAP_API_KEY: "from-env" }, agentDir: dir }).instances[0].apiKey, "from-env");
  const dir2 = tempAgentDir({ "llama-swap": { apiKey: "from-settings" } });
  writeFileSync(join(dir2, "auth.json"), JSON.stringify({ "llama-swap": { type: "api_key", key: "from-auth" } }));
  assert.equal(loadConfig({ env: {}, agentDir: dir2 }).instances[0].apiKey, "from-settings");
});

test("resolveRadianceProbeApiKey resolves env > settings > auth.json before any instance exists", () => {
  const dir = tempAgentDir({ radiance: { apiKey: "from-settings" } });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ radiance: { type: "api_key", key: "from-auth" } }));
  assert.equal(resolveRadianceProbeApiKey(dir, { RADIANCE_API_KEY: "from-env" }), "from-env");
  assert.equal(resolveRadianceProbeApiKey(dir, {}), "from-settings");
  const authOnly = tempAgentDir();
  writeFileSync(join(authOnly, "auth.json"), JSON.stringify({ radiance: { type: "api_key", key: "from-auth" } }));
  assert.equal(resolveRadianceProbeApiKey(authOnly, {}), "from-auth");
  assert.equal(resolveRadianceProbeApiKey(tempAgentDir(), {}), undefined);
});

test("isLlamaSwapUrlConfigured ignores Radiance-only configuration", () => {
  assert.equal(isLlamaSwapUrlConfigured(tempAgentDir(), {}), false);
  assert.equal(isLlamaSwapUrlConfigured(tempAgentDir({ radiance: { url: "http://localhost:8181" } }), {}), false);
  assert.equal(isLlamaSwapUrlConfigured(tempAgentDir({ "llama-swap": { url: "http://localhost:8080" } }), {}), true);
  assert.equal(isLlamaSwapUrlConfigured(tempAgentDir(), { LLAMA_SWAP_URL: "http://localhost:8080" }), true);
});

test("instances without apiKey fall back to auth.json by provider ID", () => {
  const dir = tempAgentDirWithAuth({
    "llama-swap": { type: "api_key", key: "auth-a" },
    "llama-swap-2": { type: "api_key", key: "auth-b" },
  });
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      "llama-swap": {
        instances: [{ url: "http://a:8080", provider: "llama-swap" }, { url: "http://b:8080", provider: "llama-swap-2", apiKey: "explicit" }],
      },
    }),
  );
  const inst = loadConfig({ env: {}, agentDir: dir });
  assert.equal(inst.instances[0].apiKey, "auth-a");
  assert.equal(inst.instances[1].apiKey, "explicit");
});

test("Radiance flat config: invalid env URL falls back to settings url", () => {
  const config = loadConfig({
    env: { RADIANCE_URL: "not a url" },
    agentDir: tempAgentDir({ radiance: { url: "http://file-radiance:8181" } }),
  });
  assert.equal(config.instances.find((i) => i.kind === "radiance")?.baseUrl, "http://file-radiance:8181");
});

test("Radiance flat config: apiKey falls back to auth.json by provider", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-local-llm-harbor-config-"));
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ radiance: { type: "api_key", key: "from-auth" } }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ radiance: { url: "http://r:8181" } }));
  const config = loadConfig({ env: {}, agentDir: dir });
  assert.equal(config.instances.find((i) => i.kind === "radiance")?.apiKey, "from-auth");
});

test("Radiance flat config: provider and maxTokens precedence (env > file > default)", () => {
  const config = loadConfig({
    env: { RADIANCE_URL: "http://r:8181" },
    agentDir: tempAgentDir({ radiance: { provider: "file-prov", maxTokens: 8192 } }),
  });
  const radiance = config.instances.find((i) => i.kind === "radiance");
  assert.equal(radiance?.provider, "file-prov");
  assert.equal(radiance?.maxTokens, 8192);
  const defaulted = loadConfig({ env: { RADIANCE_URL: "http://r:8181" }, agentDir: tempAgentDir({}) });
  assert.equal(defaulted.instances.find((i) => i.kind === "radiance")?.maxTokens, 16384);
});

test("Radiance flat config: duplicate provider ID with llama-swap is ignored", () => {
  const config = loadConfig({
    env: { RADIANCE_URL: "http://r:8181", RADIANCE_PROVIDER: "llama-swap" },
    agentDir: tempAgentDir({ "llama-swap": { url: "http://l:8080" } }),
  });
  assert.equal(config.instances.filter((i) => i.provider === "llama-swap").length, 1);
  assert.equal(config.instances.find((i) => i.kind === "radiance"), undefined);
});

test("explicitlyConfigured is true for a Radiance-env-only configuration", () => {
  const config = loadConfig({ env: { RADIANCE_URL: "http://r:8181" }, agentDir: tempAgentDir({}) });
  assert.equal(config.explicitlyConfigured, true);
});
