// Isolated-pi scenario for Radiance load/discovery parity (test-matrix R14/R15).
//
// Starts the stub in Radiance mode, launches pi in tmux against a
// throwaway agent dir, accepts the session_start load offer for the
// cold model, and asserts the stub saw admin load → admin unload and
// the model ended cold with capabilities retained. No real server or
// real ~/.pi/agent is touched. Requires tmux and a `pi` on PATH.
//
//   node scripts/radiance-isolated-test.mjs

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { createPiHarness } from "./cache-lifecycle-harness.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const stub = join(repo, "scripts", "stub-llama-swap.mjs");
const tmp = mkdtempSync(join(tmpdir(), "pi-radiance-isolated."));
const agentDir = join(tmp, "agent");
const infoFile = join(tmp, "stub-info.json");
const session = `pi-radiance-${process.pid}`;

const stubProcess = spawn(process.execPath, [stub], {
  env: { ...process.env, STUB_MODE: "radiance", STUB_INFO_FILE: infoFile },
  stdio: ["ignore", "ignore", "inherit"],
});

async function waitForFile(path, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

const stubGet = async (path) => {
  const baseUrl = JSON.parse(readFileSync(infoFile, "utf8")).baseUrl;
  const res = await fetch(`${baseUrl}${path}`);
  return res.json();
};

let failed = false;
try {
  await waitForFile(infoFile);
  const baseUrl = JSON.parse(readFileSync(infoFile, "utf8")).baseUrl;
  writeFileSync(join(tmp, ".marker"), "");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify(
      {
        packages: [repo],
        defaultProvider: "radiance",
        // Default to the resident model so Radiance-7B (the cold one)
        // is not the active model and gets unloaded after enrichment.
        defaultModel: "Radiance-Vision-7B",
        // Dead llama-swap section: without it loadConfig adds a default
        // instance that discovers against whatever real server is local.
        "llama-swap": { url: "http://127.0.0.1:1" },
        radiance: { url: baseUrl, provider: "radiance", apiKey: "test-key", maxTokens: 16384 },
      },
      null,
      2,
    ) + "\n",
  );

  const harness = createPiHarness({ repo, agentDir, session });
  harness.startPi();

  // session_start offers the cold model for a discovery load.
  await harness.waitVisible("Load models to discover capabilities?", 30_000);
  await harness.chooseOption("Load all (1)");

  // The batch must issue admin load then admin unload, and finish.
  const deadline = Date.now() + 30_000;
  let log = [];
  while (Date.now() < deadline) {
    log = await stubGet("/__log");
    if (
      log.requests.some((r) => r.url === "/admin/models/Radiance-7B/load") &&
      log.requests.some((r) => r.url === "/admin/models/Radiance-7B/unload")
    ) {
      break;
    }
    await sleep(200);
  }
  const loaded = log.requests.some((r) => r.url === "/admin/models/Radiance-7B/load");
  const unloaded = log.requests.some((r) => r.url === "/admin/models/Radiance-7B/unload");
  const state = await stubGet("/__state");
  const model = state.models.find((m) => m.id === "Radiance-7B");
  const chatPosts = log.requests.filter((r) => r.url === "/v1/chat/completions").length;

  console.log(`admin load: ${loaded}, admin unload: ${unloaded}, chat probes: ${chatPosts}`);
  console.log(`Radiance-7B after batch: state=${model?.state}, capabilities=${model?.capabilities ? "present" : "missing"}`);

  if (!loaded || !unloaded) throw new Error("expected admin load followed by admin unload");
  const urls = log.requests.map((r) => r.url);
  const loadIndex = urls.indexOf("/admin/models/Radiance-7B/load");
  const unloadIndex = urls.indexOf("/admin/models/Radiance-7B/unload");
  const refreshIndex = urls.findIndex((url, i) => i > loadIndex && url === "/v1/models");
  if (!(loadIndex >= 0 && refreshIndex > loadIndex && unloadIndex > refreshIndex)) {
    throw new Error(`expected load → refresh → unload order, got: ${urls.join(", ")}`);
  }
  if (chatPosts !== 0) throw new Error("Radiance enrichment must not use a chat probe");
  if (model?.state !== "cold") throw new Error(`expected model cold after unload, got ${model?.state}`);
  if (!model?.capabilities?.reasoning_efforts) throw new Error("capabilities did not survive the unload");
  harness.stopPi();
  console.log("✓ Radiance load offer: admin load → refresh → admin unload, capabilities retained, no chat probe");
} catch (error) {
  failed = true;
  console.error(`FAIL: ${error.message}`);
} finally {
  try {
    const { execFileSync } = await import("node:child_process");
    execFileSync("tmux", ["kill-session", "-t", session], { stdio: "ignore" });
  } catch {
    // Session may already be gone.
  }
  stubProcess.kill();
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);