import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  loadCacheSnapshot,
  loadRadianceCacheSnapshot,
  mergeBareEntriesWithSnapshot,
  mergeBareRadianceEntriesWithSnapshot,
  saveCacheSnapshot,
  saveRadianceCacheSnapshot,
} from "../src/cache.ts";
import type { LlamaSwapModelEntry } from "../src/types.ts";

function tmpCacheFile(): string {
  return join(mkdtempSync(join(tmpdir(), "pi-better-cache-")), "cache.json");
}

const entry = (id: string, extra: Partial<LlamaSwapModelEntry> = {}): LlamaSwapModelEntry => ({
  id,
  ...extra,
});

test("save then load round-trips entries and timestamp", () => {
  const file = tmpCacheFile();
  assert.equal(saveCacheSnapshot(file, "http://localhost:8080", [entry("A"), entry("B")], 1_700_000_000), true);
  const snap = loadCacheSnapshot(file, "http://localhost:8080");
  assert.equal(snap?.discoveredAt, 1_700_000_000);
  assert.deepEqual(snap?.entries.map((e) => e.id), ["A", "B"]);
});

test("load returns null when the file is missing", () => {
  assert.equal(loadCacheSnapshot(tmpCacheFile(), "http://localhost:8080"), null);
});

test("load returns null for corrupt JSON and wrong version", () => {
  const corrupt = tmpCacheFile();
  writeFileSync(corrupt, "{not json", "utf8");
  assert.equal(loadCacheSnapshot(corrupt, "http://localhost:8080"), null);

  const wrongVersion = tmpCacheFile();
  writeFileSync(
    wrongVersion,
    JSON.stringify({ version: 99, providers: { "http://x": { discoveredAt: 1, entries: [] } } }),
    "utf8",
  );
  assert.equal(loadCacheSnapshot(wrongVersion, "http://x"), null);
});

test("load returns null for an unknown baseUrl and drops malformed entries", () => {
  const file = tmpCacheFile();
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      providers: {
        "http://localhost:8080": {
          discoveredAt: 42,
          entries: [{ id: "Good" }, { noId: true }, "junk", { id: "Also-Good" }],
        },
      },
    }),
    "utf8",
  );
  assert.equal(loadCacheSnapshot(file, "http://other:8080"), null);
  assert.deepEqual(loadCacheSnapshot(file, "http://localhost:8080")?.entries.map((e) => e.id), [
    "Good",
    "Also-Good",
  ]);
});

test("load returns null for a snapshot without a valid discoveredAt", () => {
  const file = tmpCacheFile();
  writeFileSync(
    file,
    JSON.stringify({ version: 1, providers: { "http://x": { discoveredAt: -1, entries: [] } } }),
    "utf8",
  );
  assert.equal(loadCacheSnapshot(file, "http://x"), null);
});

test("saving one baseUrl preserves other providers' snapshots", () => {
  const file = tmpCacheFile();
  saveCacheSnapshot(file, "http://a:8080", [entry("A1")], 10);
  saveCacheSnapshot(file, "http://b:8080", [entry("B1")], 20);
  assert.deepEqual(loadCacheSnapshot(file, "http://a:8080")?.entries.map((e) => e.id), ["A1"]);
  assert.deepEqual(loadCacheSnapshot(file, "http://b:8080")?.entries.map((e) => e.id), ["B1"]);
});

test("saving the same baseUrl replaces its snapshot", () => {
  const file = tmpCacheFile();
  saveCacheSnapshot(file, "http://x:8080", [entry("Old")], 10);
  saveCacheSnapshot(file, "http://x:8080", [entry("New")], 20);
  const snap = loadCacheSnapshot(file, "http://x:8080");
  assert.equal(snap?.discoveredAt, 20);
  assert.deepEqual(snap?.entries.map((e) => e.id), ["New"]);
});

test("an empty snapshot (valid empty catalog) is stored and loaded", () => {
  const file = tmpCacheFile();
  assert.equal(saveCacheSnapshot(file, "http://x:8080", [], 30), true);
  const snap = loadCacheSnapshot(file, "http://x:8080");
  assert.equal(snap?.discoveredAt, 30);
  assert.deepEqual(snap?.entries, []);
});

test("save recovers from a corrupt existing file and returns false on unwritable paths", () => {
  const corrupt = tmpCacheFile();
  writeFileSync(corrupt, "garbage", "utf8");
  assert.equal(saveCacheSnapshot(corrupt, "http://x:8080", [entry("A")], 1), true);
  assert.deepEqual(loadCacheSnapshot(corrupt, "http://x:8080")?.entries.map((e) => e.id), ["A"]);

  // A path whose parent is a file cannot be written.
  const dir = mkdtempSync(join(tmpdir(), "pi-better-cache-"));
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "x", "utf8");
  assert.equal(saveCacheSnapshot(join(blocker, "cache.json"), "http://x", [], 1), false);
});

test("mergeBareEntriesWithSnapshot keeps cached enrichment only for bare live entries", () => {
  const snapshot = {
    discoveredAt: 1,
    entries: [
      entry("Cached", { context_length: 65_536, reasoning: { supported_efforts: ["low"] } }),
      entry("Cached-Bare"),
    ],
  };
  const live = [
    entry("Cached"),
    entry("Live", { context_length: 32_768, reasoning: { supported_efforts: ["high"] } }),
    entry("Cached-Bare"),
    entry("New-Bare"),
  ];
  const merged = mergeBareEntriesWithSnapshot(live, snapshot);
  assert.equal(merged.find((entry) => entry.id === "Cached")?.context_length, 65_536);
  assert.equal(merged.find((entry) => entry.id === "Live")?.context_length, 32_768);
  assert.equal(merged.find((entry) => entry.id === "Cached-Bare")?.context_length, undefined);
  assert.equal(merged.find((entry) => entry.id === "New-Bare")?.context_length, undefined);
});

test("mergeBareEntriesWithSnapshot preserves first-occurrence duplicate handling", () => {
  const snapshot = {
    discoveredAt: 1,
    entries: [entry("Duplicate", { context_length: 65_536 })],
  };
  const merged = mergeBareEntriesWithSnapshot(
    [entry("Duplicate"), entry("Duplicate", { context_length: 32_768 })],
    snapshot,
  );
  assert.equal(merged[0].context_length, 65_536);
  assert.equal(merged[1].context_length, 32_768);
});

test("Radiance save then load round-trips and preserves llama-swap snapshots", () => {
  const file = tmpCacheFile();
  saveCacheSnapshot(file, "http://localhost:8080", [entry("LS-1")], 10);
  assert.equal(
    saveRadianceCacheSnapshot(
      file,
      "http://localhost:8181",
      [{ id: "R1", max_model_len: 262144, capabilities: { reasoning: true, reasoning_efforts: ["low"] } }],
      20,
    ),
    true,
  );
  const snap = loadRadianceCacheSnapshot(file, "http://localhost:8181");
  assert.equal(snap?.discoveredAt, 20);
  assert.deepEqual(snap?.entries.map((e) => e.id), ["R1"]);
  assert.deepEqual(loadCacheSnapshot(file, "http://localhost:8080")?.entries.map((e) => e.id), ["LS-1"]);
  assert.equal(loadRadianceCacheSnapshot(file, "http://unknown:8181"), null);
});

test("Radiance load returns null for missing file and drops malformed entries", () => {
  assert.equal(loadRadianceCacheSnapshot(tmpCacheFile(), "http://localhost:8181"), null);
  const file = tmpCacheFile();
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      providers: {},
      radianceProviders: {
        "http://localhost:8181": {
          discoveredAt: 42,
          entries: [{ id: "Good" }, { noId: true }, "junk"],
        },
      },
    }),
    "utf8",
  );
  assert.deepEqual(loadRadianceCacheSnapshot(file, "http://localhost:8181")?.entries.map((e) => e.id), ["Good"]);
});

test("mergeBareRadianceEntriesWithSnapshot fills capabilities only, keeping live max_model_len", () => {
  const snapshot = {
    discoveredAt: 1,
    entries: [
      { id: "Cached", max_model_len: 65536, capabilities: { reasoning: true, reasoning_efforts: ["low"] } },
      { id: "Cached-Bare", max_model_len: 32768 },
    ],
  };
  const merged = mergeBareRadianceEntriesWithSnapshot(
    [
      { id: "Cached", max_model_len: 131072 },
      { id: "Live", max_model_len: 8192, capabilities: { reasoning: false } },
      { id: "Cached-Bare", max_model_len: 16384 },
      { id: "New-Bare", max_model_len: 4096 },
    ],
    snapshot,
  );
  const cached = merged.find((e) => e.id === "Cached");
  assert.equal(cached?.max_model_len, 131072);
  assert.deepEqual(cached?.capabilities?.reasoning_efforts, ["low"]);
  assert.deepEqual(merged.find((e) => e.id === "Live")?.capabilities, { reasoning: false });
  assert.equal(merged.find((e) => e.id === "Cached-Bare")?.capabilities, undefined);
  assert.equal(merged.find((e) => e.id === "New-Bare")?.capabilities, undefined);
});

test("no temp files are left behind after a successful save", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-better-cache-"));
  const cacheFile = join(dir, "cache.json");
  assert.equal(saveCacheSnapshot(cacheFile, "http://x", [{ id: "M-1B" }], 1), true);
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp-")), []);
});
