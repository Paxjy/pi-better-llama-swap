// Disposable end-to-end cache lifecycle test.
// Runs real pi in tmux against the disposable stub; never touches ~/.pi/agent.
// Run with: node scripts/cache-lifecycle-test.mjs

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createPiHarness } from "./cache-lifecycle-harness.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pi-cache-lifecycle-"));
const agentDir = join(root, "agent");
const cacheFile = join(agentDir, "pi-better-llama-swap-cache.json");
const stateFile = join(agentDir, "pi-better-llama-swap-state.json");
const session = `pi-cache-${process.pid}`;
const piFlags = [
  "--agent-dir", agentDir,
  "--no-session", "--no-context-files", "--no-skills",
  "--no-prompt-templates", "--no-themes", "--no-mcp",
  "--no-extensions", "-e", repo,
];

mkdirSync(agentDir, { recursive: true });
const {
  waitFor, waitPane, waitVisible, chooseOption, startPi, stopPi,
  visible, flatVisible, flatHistory, send,
} = createPiHarness({ repo, agentDir, session });
let stub = null;
let stubInfo = null;
let baseUrl = "";
let stubGeneration = 0;
async function startStub(port = 0) {
  const infoFile = join(root, `stub-${++stubGeneration}.json`);
  stub = spawn(process.execPath, [join(repo, "scripts/stub-llama-swap.mjs")], {
    env: { ...process.env, STUB_PORT: String(port), STUB_INFO_FILE: infoFile },
    stdio: "ignore",
  });
  await waitFor(() => existsSync(infoFile), "stub startup");
  stubInfo = JSON.parse(readFileSync(infoFile, "utf8"));
  baseUrl = stubInfo.baseUrl;
}

async function stopStub() {
  if (!stub || stub.exitCode !== null || stub.signalCode !== null) return;
  const exited = once(stub, "exit");
  stub.kill();
  await exited;
}

async function control(path, body) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, 200, `${path}: HTTP ${response.status}`);
  return response.json();
}

const setModels = (models) => control("/__set-models", { models });
const requests = async () => (await control("/__log")).requests;

function writeSettings() {
  writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({
    defaultProvider: "llama-swap",
    "llama-swap": {
      url: baseUrl,
      provider: "llama-swap",
      apiKey: "test-key",
      contextWindow: 64_000,
      maxTokens: 32_768,
      promptLoad: true,
      persistCache: true,
      maxParallelLoads: 1,
      verbose: true,
    },
  }, null, 2)}\n`);
}

function listModels() {
  const result = spawnSync("pi", [...piFlags, "--list-models"], {
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

function cacheSnapshot() {
  const data = JSON.parse(readFileSync(cacheFile, "utf8"));
  return data.providers[baseUrl];
}

function cacheEntry(id) {
  return cacheSnapshot().entries.find((entry) => entry.id === id);
}

function assertCached(id, context, efforts) {
  const entry = cacheEntry(id);
  assert.ok(entry, `missing cached entry ${id}`);
  assert.equal(entry.context_length ?? entry.context_window ?? entry.meta?.n_ctx, context);
  assert.deepEqual(entry.reasoning?.supported_efforts ?? null, efforts ?? null);
}

function assertListed(output, id, context, thinking) {
  const line = output.split("\n").find(
    (candidate) => candidate.includes("llama-swap") && candidate.includes(id),
  );
  assert.ok(line, `missing listed model ${id}:\n${output}`);
  const cells = line.trim().split(/\s+/);
  assert.equal(cells[2], context, `${id} context`);
  assert.equal(cells[4], thinking, `${id} thinking`);
}

const bare = (id) => ({
  id,
  meta: { llamaswap: { type: "model" } },
  status: { value: "unloaded" },
});
const enriched = (id, context, efforts) => ({
  id,
  architecture: { input_modalities: ["text"] },
  capabilities: { thinking: { supported: true } },
  context_length: context,
  context_window: context,
  reasoning: { supported_efforts: efforts },
  meta: {
    llamaswap: {
      type: "model",
      n_ctx: context,
      reasoning: { efforts, supported: true },
    },
  },
  status: { value: "unloaded" },
});
const ids = ["Alpha", "Beta", "Gamma"];
const allBare = () => ids.map(bare);

async function waitForLoads(count) {
  await waitFor(async () => {
    const log = await requests();
    return log.filter((request) => request.url === "/v1/chat/completions").length === count;
  }, `${count} chat loads`);
  await waitFor(async () => {
    const log = await requests();
    return log.filter((request) => request.url.startsWith("/api/models/unload/")).length === count;
  }, `${count} cleanup unloads`);
}

try {
  // A. Fresh pi + all-bare catalog: consent, sequential loads, enriched cache.
  await startStub();
  await setModels(allBare());
  writeSettings();
  startPi();
  await waitVisible("Load models to discover context/efforts?");
  await chooseOption("Load all");
  await waitVisible("Load 3 models: how?");
  await chooseOption("Sequentially");
  await waitForLoads(3);
  await waitFor(() => ids.every((id) => cacheEntry(id)?.context_length === 65_536), "enriched cache");
  for (const id of ids) assertCached(id, 65_536, ["low", "medium", "high"]);
  console.log("✓ bare models loaded through consent; enriched cache written");

  // B. Restart both processes with the same agent dir and an all-bare catalog.
  stopPi();
  const port = stubInfo.port;
  await stopStub();
  await startStub(port);
  await setModels(allBare());
  startPi();
  await waitPane("llama-swap likely restarted");
  assert.ok(!flatVisible().includes("Load models to discover"), "restart must not prompt for cached IDs");
  stopPi();
  const restarted = listModels();
  for (const id of ids) assertListed(restarted, id, "65.5K", "yes");
  for (const id of ids) assertCached(id, 65_536, ["low", "medium", "high"]);
  assert.equal((await requests()).filter((request) => request.url.includes("chat") || request.url.includes("unload")).length, 0);
  console.log("✓ restart notice, cached registration, cache preservation, and no discovery loads");

  // C. One unchanged live entry, two bare entries, and one new bare ID.
  await setModels([
    enriched("Alpha", 65_536, ["low", "medium", "high"]),
    bare("Beta"),
    bare("Gamma"),
    bare("New-Bare"),
  ]);
  startPi();
  await waitVisible("Load models to discover context/efforts?");
  assert.ok(flatVisible().includes("Load all (1)"), "new bare ID should be offered");
  assert.ok(!flatHistory().includes("llama-swap likely restarted"));
  await chooseOption("Skip all");
  await waitPane("left models unloaded");
  stopPi();
  const partial = listModels();
  assertListed(partial, "Alpha", "65.5K", "yes");
  assertListed(partial, "Beta", "65.5K", "yes");
  assertListed(partial, "Gamma", "65.5K", "yes");
  assertListed(partial, "New-Bare", "64K", "no");
  assertCached("Beta", 65_536, ["low", "medium", "high"]);
  assertCached("Gamma", 65_536, ["low", "medium", "high"]);
  assertCached("New-Bare", undefined, undefined);
  const setupState = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.ok(setupState.askedIds[baseUrl].includes("New-Bare"));
  console.log("✓ per-model fill, new-bare fallback, skip notification, and askedIds");

  // A second start must not prompt again for the persisted skip.
  startPi();
  await sleep(2_000);
  assert.ok(!flatVisible().includes("Load models to discover"), "askedIds must suppress re-prompt");
  stopPi();
  console.log("✓ persisted skip suppresses another prompt");

  // D. Changed live metadata: No keeps cache; explicit refresh applies live.
  await setModels([
    enriched("Alpha", 100_000, ["high"]),
    bare("Beta"),
    bare("Gamma"),
    bare("New-Bare"),
  ]);
  startPi();
  await waitVisible("llama-swap metadata changed");
  await chooseOption("No");
  await waitPane("keeping last known metadata");
  assertCached("Alpha", 65_536, ["low", "medium", "high"]);
  send("/llama-swap-refresh");
  send("Enter");
  await waitFor(() => cacheEntry("Alpha")?.context_length === 100_000, "live refresh cache");
  assertCached("Alpha", 100_000, ["high"]);
  stopPi();
  const liveAfterRefresh = listModels();
  assertListed(liveAfterRefresh, "Alpha", "100K", "yes");
  assertListed(liveAfterRefresh, "Beta", "65.5K", "yes");
  console.log("✓ mismatch No keeps cache; /llama-swap-refresh applies live values");

  // E. A second changed value verifies the affirmative approval path.
  await setModels([
    enriched("Alpha", 200_000, ["low", "max"]),
    bare("Beta"),
    bare("Gamma"),
    bare("New-Bare"),
  ]);
  startPi();
  await waitVisible("llama-swap metadata changed");
  await chooseOption("Yes");
  await waitPane("refreshed to live metadata");
  await waitFor(() => cacheEntry("Alpha")?.context_length === 200_000, "approved live cache");
  assertCached("Alpha", 200_000, ["low", "max"]);
  stopPi();
  const approved = listModels();
  assertListed(approved, "Alpha", "200K", "yes");
  assertListed(approved, "Beta", "65.5K", "yes");
  console.log("✓ affirmative approval applies live values and updates cache");

  console.log("All cache lifecycle integration scenarios passed.");
} catch (error) {
  console.error(error);
  try {
    console.error(`pi pane:\n${visible()}`);
  } catch {
    // Best-effort diagnostics during cleanup.
  }
  process.exitCode = 1;
} finally {
  stopPi();
  if (stub) await stopStub();
  rmSync(root, { recursive: true, force: true });
}
