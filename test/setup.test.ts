import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  loadSetupState,
  markSetupDismissed,
  pruneAskedIds,
  recordAskedIds,
  writeSettingsSectionUrl,
  writeSettingsUrl,
} from "../src/setup.ts";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-better-setup-"));
}

function tmpStateFile(): string {
  return join(tmpDir(), "state.json");
}

test("loadSetupState returns defaults for missing or corrupt files", () => {
  const missing = loadSetupState(tmpStateFile());
  assert.deepEqual(missing, { version: 1, setupDismissed: false, askedIds: {} });

  const corrupt = tmpStateFile();
  writeFileSync(corrupt, "not json", "utf8");
  assert.deepEqual(loadSetupState(corrupt), { version: 1, setupDismissed: false, askedIds: {} });
});

test("markSetupDismissed persists and is idempotent", () => {
  const file = tmpStateFile();
  assert.equal(markSetupDismissed(file), true);
  assert.equal(loadSetupState(file).setupDismissed, true);
  assert.equal(markSetupDismissed(file), true);
});

test("recordAskedIds merges and dedupes per baseUrl", () => {
  const file = tmpStateFile();
  recordAskedIds(file, "http://a:8080", ["M1", "M2"]);
  recordAskedIds(file, "http://a:8080", ["M2", "M3"]);
  recordAskedIds(file, "http://b:8080", ["X1"]);
  assert.deepEqual(loadSetupState(file).askedIds, {
    "http://a:8080": ["M1", "M2", "M3"],
    "http://b:8080": ["X1"],
  });
});

test("pruneAskedIds drops IDs no longer live and only writes on change", () => {
  const file = tmpStateFile();
  recordAskedIds(file, "http://a:8080", ["Keep", "Drop"]);
  assert.equal(pruneAskedIds(file, "http://a:8080", new Set(["Keep", "Other"])), true);
  assert.deepEqual(loadSetupState(file).askedIds, { "http://a:8080": ["Keep"] });
  // Nothing to prune: state is unchanged.
  assert.equal(pruneAskedIds(file, "http://a:8080", new Set(["Keep"])), true);
  assert.deepEqual(loadSetupState(file).askedIds, { "http://a:8080": ["Keep"] });
  // Pruning everything removes the baseUrl key.
  assert.equal(pruneAskedIds(file, "http://a:8080", new Set()), true);
  assert.deepEqual(loadSetupState(file).askedIds, {});
});

test("writeSettingsUrl creates a missing agent dir before writing", () => {
  const dir = join(tmpDir(), "nested", "agent");
  assert.equal(existsSync(dir), false);
  const result = writeSettingsUrl(dir, "http://localhost:8080");
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), {
    "llama-swap": { url: "http://localhost:8080" },
  });
});

test("writeSettingsUrl creates settings.json when missing", () => {
  const dir = tmpDir();
  const result = writeSettingsUrl(dir, "http://100.113.199.63:8080");
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), {
    "llama-swap": { url: "http://100.113.199.63:8080" },
  });
});

test("writeSettingsUrl preserves other keys and the rest of the section", () => {
  const dir = tmpDir();
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ theme: "dark", "llama-swap": { provider: "ls", promptLoad: false } }),
    "utf8",
  );
  assert.deepEqual(writeSettingsUrl(dir, "http://new:8080"), { ok: true });
  const parsed = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(parsed.theme, "dark");
  assert.deepEqual(parsed["llama-swap"], { provider: "ls", promptLoad: false, url: "http://new:8080" });
});

test("writeSettingsUrl takes a timestamped backup of an existing file", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages: ["x"] }), "utf8");
  assert.deepEqual(writeSettingsUrl(dir, "http://new:8080"), { ok: true });
  const backups = existsSync(join(dir, "settings.json")) ? true : false;
  assert.equal(backups, true);
  const files = readdirSync(dir);
  assert.ok(files.some((name) => name.startsWith("settings.json.") && name.endsWith(".bak")));
});

test("writeSettingsSectionUrl writes the radiance section without touching llama-swap", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-setup-"));
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ "llama-swap": { url: "http://swap:8080", provider: "llama-swap" } }),
  );
  assert.equal(writeSettingsSectionUrl(dir, "radiance", "http://radiance:8181").ok, true);
  const parsed = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(parsed["llama-swap"], { url: "http://swap:8080", provider: "llama-swap" });
  assert.deepEqual(parsed["radiance"], { url: "http://radiance:8181" });
});

test("writeSettingsUrl refuses malformed JSON and a non-object section", () => {
  const dir = tmpDir();
  writeFileSync(join(dir, "settings.json"), "{broken", "utf8");
  assert.equal(writeSettingsUrl(dir, "http://new:8080").ok, false);
  assert.equal(readFileSync(join(dir, "settings.json"), "utf8"), "{broken");

  writeFileSync(join(dir, "settings.json"), JSON.stringify({ "llama-swap": "oops" }), "utf8");
  assert.equal(writeSettingsUrl(dir, "http://new:8080").ok, false);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), {
    "llama-swap": "oops",
  });
});
