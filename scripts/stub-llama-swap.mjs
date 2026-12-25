// Disposable stub llama-swap for isolated pi testing.
//
// Serves just enough of the llama-swap surface for the extension:
//   GET  /v1/models                    discovery (bare / enriched models)
//   POST /v1/chat/completions          triggers a load; bare models become
//                                        enriched (context + efforts cached)
//   POST /api/models/unload/{modelId}  marks the model unloaded, keeps metadata
//
// Control endpoints (not part of llama-swap, for tests only):
//   GET  /__state   current mode + models
//   GET  /__log     recorded requests
//   POST /__reset   restore the default model set
//   POST /__set-all-bare   strip enrichment from every model (llama-swap restart)
//   POST /__set-models { models: [...] }  replace the catalog for a scenario
//   POST /__add-bare { id }   add a never-loaded bare model
//   POST /__set-mode { mode } "ok" | "http500" | "malformed" | "slow" | "slow-load"
//
// Writes { port, baseUrl, pid } as JSON to STUB_INFO_FILE when listening.
// Node built-ins only; never run against a real server.

import http from "node:http";
import { writeFileSync } from "node:fs";

const infoFile = process.env.STUB_INFO_FILE;
const requestedPort = Number(process.env.STUB_PORT || 0);
// STUB_MODE=radiance serves a Radiance-shaped catalog (max_model_len,
// capabilities on load, state) instead of the llama-swap one. The
// admin load/unload routes below are shared by both modes.
const stubMode = process.env.STUB_MODE === "radiance" ? "radiance" : "llama-swap";

let mode = "ok";
let requests = [];
let models = stubMode === "radiance" ? radianceDefaultModels() : defaultModels();

function radianceDefaultModels() {
  return [
    // Cold: no capabilities until first load (admin load adds them).
    { id: "Radiance-7B", max_model_len: 131072, state: "cold" },
    {
      id: "Radiance-Vision-7B",
      max_model_len: 262144,
      state: "resident",
      capabilities: {
        chat: true,
        tools: true,
        reasoning: true,
        image: true,
        reasoning_efforts: ["none", "low", "high", "xhigh"],
      },
    },
  ];
}

function defaultModels() {
  return [
    {
      id: "Enriched-8B",
      architecture: { input_modalities: ["text"] },
      capabilities: { thinking: { supported: true } },
      context_length: 131072,
      context_window: 131072,
      reasoning: { supported_efforts: ["low", "high"] },
      meta: {
        llamaswap: { type: "model", n_ctx: 131072, reasoning: { efforts: ["low", "high"], supported: true } },
      },
      status: { value: "loaded" },
    },
    { id: "Bare-1B", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } },
    { id: "Bare-2B", meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } },
    {
      id: "Vision-7B",
      architecture: { input_modalities: ["text", "image"] },
      context_length: 32768,
      context_window: 32768,
      status: { value: "unloaded" },
    },
  ];
}

function enrich(model) {
  if (model.context_length) return;
  model.context_length = 65536;
  model.context_window = 65536;
  model.reasoning = { supported_efforts: ["low", "medium", "high"] };
  model.capabilities = { thinking: { supported: true } };
  model.meta = {
    ...(model.meta ?? {}),
    llamaswap: {
      ...(model.meta?.llamaswap ?? {}),
      type: "model",
      n_ctx: 65536,
      reasoning: { efforts: ["low", "medium", "high"], supported: true },
    },
  };
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({ __parseError: true });
      }
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const body = req.method === "POST" ? await readBody(req) : undefined;
  requests.push({ method: req.method, url: url.pathname, body: body ?? null });

  if (url.pathname === "/__state" && req.method === "GET") {
    return sendJson(res, 200, { mode, models: structuredClone(models) });
  }
  if (url.pathname === "/__log" && req.method === "GET") {
    return sendJson(res, 200, { requests });
  }
  if (url.pathname === "/__reset" && req.method === "POST") {
    mode = "ok";
    models = stubMode === "radiance" ? radianceDefaultModels() : defaultModels();
    requests = [];
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === "/__set-models" && req.method === "POST") {
    if (!Array.isArray(body?.models)) {
      return sendJson(res, 400, { error: "models array required" });
    }
    models = body.models;
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === "/__set-all-bare" && req.method === "POST") {
    if (stubMode === "radiance") {
      // Simulate a Radiance restart: capabilities lost, every model cold.
      models = models.map((model) => ({
        id: model.id,
        ...(model.max_model_len ? { max_model_len: model.max_model_len } : {}),
        state: "cold",
      }));
      return sendJson(res, 200, { ok: true });
    }
    // Simulate a llama-swap restart: detection cache lost, every model
    // reports only id, meta.llamaswap.type, and status.
    models = models.map((model) => ({
      id: model.id,
      meta: { llamaswap: { type: "model" } },
      status: { value: "unloaded" },
    }));
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === "/__add-bare" && req.method === "POST") {
    const id = body?.id;
    if (typeof id !== "string" || id.length === 0) return sendJson(res, 400, { error: "id required" });
    if (!models.some((m) => m.id === id)) {
      models.push({ id, meta: { llamaswap: { type: "model" } }, status: { value: "unloaded" } });
    }
    return sendJson(res, 200, { ok: true });
  }
  if (url.pathname === "/__set-mode" && req.method === "POST") {
    const allowed = ["ok", "http500", "malformed", "slow", "slow-load"];
    if (!allowed.includes(body?.mode)) return sendJson(res, 400, { error: `mode must be one of ${allowed.join(", ")}` });
    mode = body.mode;
    return sendJson(res, 200, { ok: true, mode });
  }

  if (url.pathname === "/v1/models" && req.method === "GET") {
    if (mode === "http500") return sendJson(res, 500, { error: "stub failure" });
    if (mode === "malformed") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end("this is not json");
    }
    // 2500ms exceeds the isolated harness timeoutMs (2000) so a refresh
    // under this mode exercises the real timeout path, not just latency.
    if (mode === "slow") await new Promise((r) => setTimeout(r, 2500));
    return sendJson(res, 200, { object: "list", data: structuredClone(models) });
  }

  if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
    if (mode === "slow-load") await new Promise((r) => setTimeout(r, 6000));
    const model = models.find((m) => m.id === body?.model);
    if (!model) return sendJson(res, 404, { error: `unknown model ${body?.model}` });
    model.status = { value: "loaded" };
    enrich(model);
    return sendJson(res, 200, {
      id: "chatcmpl-stub",
      object: "chat.completion",
      model: model.id,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }

  if (url.pathname.startsWith("/api/models/unload/") && req.method === "POST") {
    const id = decodeURIComponent(url.pathname.slice("/api/models/unload/".length));
    const model = models.find((m) => m.id === id);
    if (!model) return sendJson(res, 404, { error: `unknown model ${id}` });
    model.status = { value: "unloaded" };
    res.writeHead(204);
    return res.end();
  }

  // Radiance admin load (POST /admin/models/{id}/load → waits, 200).
  // Loading opens the model: it becomes resident and reports capabilities.
  if (url.pathname.startsWith("/admin/models/") && url.pathname.endsWith("/load") && req.method === "POST") {
    const id = decodeURIComponent(url.pathname.slice("/admin/models/".length, -"/load".length));
    const model = models.find((m) => m.id === id);
    if (!model) return sendJson(res, 404, { error: `unknown model ${id}` });
    model.state = "resident";
    model.capabilities = {
      ...(model.capabilities ?? {}),
      chat: true,
      reasoning: true,
      image: true,
      reasoning_efforts: ["none", "low", "high"],
    };
    return sendJson(res, 200, { ok: true, model: model.id });
  }

  // Radiance admin unload (POST /admin/models/{id}/unload → 202).
  if (url.pathname.startsWith("/admin/models/") && url.pathname.endsWith("/unload") && req.method === "POST") {
    const id = decodeURIComponent(url.pathname.slice("/admin/models/".length, -"/unload".length));
    const model = models.find((m) => m.id === id);
    if (!model) return sendJson(res, 404, { error: `unknown model ${id}` });
    if (stubMode === "radiance") {
      // Parked: capabilities persist while unloaded (Radiance behavior).
      model.state = "cold";
    } else {
      model.status = { value: "unloaded" };
    }
    res.writeHead(202);
    return res.end();
  }

  return sendJson(res, 404, { error: `stub: no route ${req.method} ${url.pathname}` });
});

server.listen(requestedPort, "127.0.0.1", () => {
  const { port } = server.address();
  const info = { port, baseUrl: `http://127.0.0.1:${port}`, pid: process.pid };
  if (infoFile) writeFileSync(infoFile, JSON.stringify(info));
  console.error(`stub-llama-swap listening on ${info.baseUrl}`);
});
