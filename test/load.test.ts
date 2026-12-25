/**
 * Tests for src/load.ts — consent-gated model load via one minimal chat
 * request. Injected fake fetch, no real network.
 *
 * Cases to cover (from AGENTS.md "New-model load prompt"):
 *  - POSTs once to {baseUrl}/v1/chat/completions with the model id,
 *    max_tokens: 1, stream: false, and the configured apiKey header
 *  - 2xx → { ok: true }; non-2xx / network error → reasoned failure
 *    (http / network / aborted / timeout), never throws
 *  - caller signal honored; timeout enforced and distinguished
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModel, localUnloadTargets, unloadModel } from "../src/load.ts";

interface CapturedCall {
  url: string;
  init: RequestInit;
}

function recordingFetch(handler: (call: CapturedCall) => Response | Promise<Response>) {
  const calls: CapturedCall[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit): Promise<Response> => {
    const call: CapturedCall = { url: String(url), init: init ?? {} };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

test("loadModel posts one minimal chat completion for the model", async () => {
  const { calls, fetchImpl } = recordingFetch(() => new Response("{}", { status: 200 }));
  const result = await loadModel({
    baseUrl: "http://localhost:8080/",
    apiKey: "secret-key",
    modelId: "Qwen4-35b-3a",
    fetchImpl,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://localhost:8080/v1/chat/completions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer secret-key");
  assert.equal((calls[0].init.headers as Record<string, string>)["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body as string), {
    model: "Qwen4-35b-3a",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
    stream: false,
  });
});

test("loadModel reports http/network reasons and never throws", async () => {
  assert.deepEqual(
    await loadModel({ baseUrl: "http://x", apiKey: "k", modelId: "m", fetchImpl: async () => new Response("{}", { status: 200 }) }),
    { ok: true },
  );
  assert.deepEqual(
    await loadModel({ baseUrl: "http://x", apiKey: "k", modelId: "m", fetchImpl: async () => new Response("no", { status: 500 }) }),
    { ok: false, reason: "http", status: 500 },
  );
  assert.deepEqual(
    await loadModel({
      baseUrl: "http://x",
      apiKey: "k",
      modelId: "m",
      fetchImpl: async () => {
        throw new Error("boom");
      },
    }),
    { ok: false, reason: "network" },
  );
});

test("loadModel reports aborted when the caller signal fires", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await loadModel({
    baseUrl: "http://x",
    apiKey: "k",
    modelId: "m",
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      return new Response("{}", { status: 200 });
    },
  });
  assert.deepEqual(result, { ok: false, reason: "aborted" });
});

test("unloadModel POSTs to /api/models/unload/{modelId}", async () => {
  const { calls, fetchImpl } = recordingFetch(() => new Response("{}", { status: 200 }));
  const result = await unloadModel({
    baseUrl: "http://localhost:8080",
    apiKey: "k",
    modelId: "some/model id",
    fetchImpl,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://localhost:8080/api/models/unload/some%2Fmodel%20id");
  assert.equal(calls[0].init.method, "POST");
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer k");
});

test("localUnloadTargets includes only registered local models and honors filters", () => {
  const providers = [
    { provider: "llama-swap", kind: "llama-swap" as const, modelIds: ["local-a"] },
    { provider: "radiance", kind: "radiance" as const, modelIds: ["local-a", "local-b"] },
  ];
  assert.deepEqual(localUnloadTargets("local-a", providers), [
    { provider: "llama-swap", kind: "llama-swap", modelId: "local-a" },
    { provider: "radiance", kind: "radiance", modelId: "local-a" },
  ]);
  assert.deepEqual(localUnloadTargets("local-a", providers, "radiance"), [
    { provider: "radiance", kind: "radiance", modelId: "local-a" },
  ]);
  assert.deepEqual(localUnloadTargets("local-a", providers, "cloud", "radiance"), []);
  assert.deepEqual(localUnloadTargets("cloud-model", providers), []);
});

test("unloadModel uses Radiance's admin route and preserves auth/no-body behavior", async () => {
  const { calls, fetchImpl } = recordingFetch(() => new Response(null, { status: 202 }));
  const result = await unloadModel({
    baseUrl: "http://localhost:8181/",
    apiKey: "radiance-secret",
    modelId: "Muse/Glimmer 1",
    kind: "radiance",
    fetchImpl,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://localhost:8181/admin/models/Muse%2FGlimmer%201/unload");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.body, undefined);
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, "Bearer radiance-secret");
});

test("loadModel enforces the timeout and reports it distinctly", async () => {
  const result = await loadModel({
    baseUrl: "http://x",
    apiKey: "k",
    modelId: "m",
    timeoutMs: 10,
    // Ref'd watchdog: on Node 22.19 AbortSignal.timeout's timer is
    // unref'd and the test runner would cancel the pending promise
    // before the timeout fires.
    fetchImpl: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const watchdog = setTimeout(
          () => reject(new Error("test watchdog: timeout did not fire")),
          200,
        );
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(watchdog);
            reject(new DOMException("The operation was aborted.", "AbortError"));
          },
          { once: true },
        );
      }),
  });
  assert.deepEqual(result, { ok: false, reason: "timeout" });
});

test("loadModel treats 201 as success and 300 as failure", async () => {
  assert.deepEqual(
    await loadModel({ baseUrl: "http://x", apiKey: "k", modelId: "m", fetchImpl: async () => new Response("{}", { status: 201 }) }),
    { ok: true },
  );
  assert.deepEqual(
    await loadModel({ baseUrl: "http://x", apiKey: "k", modelId: "m", fetchImpl: async () => new Response("{}", { status: 300 }) }),
    { ok: false, reason: "http", status: 300 },
  );
});

test("unloadModel enforces the timeout and reports it distinctly", async () => {
  const result = await unloadModel({
    baseUrl: "http://x",
    apiKey: "k",
    modelId: "m",
    timeoutMs: 10,
    // Ref'd watchdog: on Node 22.19 AbortSignal.timeout's timer is
    // unref'd and the test runner would cancel the pending promise
    // before the timeout fires.
    fetchImpl: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        const watchdog = setTimeout(
          () => reject(new Error("test watchdog: timeout did not fire")),
          200,
        );
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(watchdog);
            reject(new DOMException("The operation was aborted.", "AbortError"));
          },
          { once: true },
        );
      }),
  });
  assert.deepEqual(result, { ok: false, reason: "timeout" });
});

test("unloadModel reports aborted when the caller signal fires", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await unloadModel({
    baseUrl: "http://x",
    apiKey: "k",
    modelId: "m",
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      return new Response("{}", { status: 200 });
    },
  });
  assert.deepEqual(result, { ok: false, reason: "aborted" });
});

test("unloadModel strips trailing slashes and sends no body", async () => {
  const { calls, fetchImpl } = recordingFetch(() => new Response(null, { status: 204 }));
  const result = await unloadModel({
    baseUrl: "http://localhost:8080///",
    apiKey: "k",
    modelId: "m",
    fetchImpl,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].url, "http://localhost:8080/api/models/unload/m");
  assert.equal(calls[0].init.body, undefined);
});

test("load and unload fall back safely for invalid timeout values", async () => {
  for (const timeoutMs of [0.5, 2_147_483_648, Number.MAX_VALUE, Number.NaN]) {
    const loaded = await loadModel({
      baseUrl: "http://x",
      apiKey: "k",
      modelId: "m",
      timeoutMs,
      fetchImpl: async () => new Response("{}", { status: 200 }),
    });
    assert.deepEqual(loaded, { ok: true });

    const unloaded = await unloadModel({
      baseUrl: "http://x",
      apiKey: "k",
      modelId: "m",
      timeoutMs,
      fetchImpl: async () => new Response(null, { status: 204 }),
    });
    assert.deepEqual(unloaded, { ok: true });
  }
});

test("load and unload logs never include the apiKey or payload", async () => {
  const logs: string[] = [];
  const log = (message: string) => logs.push(message);
  await loadModel({
    baseUrl: "http://x",
    apiKey: "super-secret-key",
    modelId: "m",
    fetchImpl: async () => new Response("no", { status: 500 }),
    log,
  });
  await unloadModel({
    baseUrl: "http://x",
    apiKey: "super-secret-key",
    modelId: "m",
    fetchImpl: async () => new Response("no", { status: 404 }),
    log,
  });
  assert.equal(logs.length, 2);
  for (const message of logs) {
    assert.equal(message.includes("super-secret-key"), false);
    assert.equal(message.includes('"model"'), false);
  }
});

test("unloadModel reports http/network reasons and never throws", async () => {
  assert.deepEqual(
    await unloadModel({ baseUrl: "http://x", apiKey: "k", modelId: "m", fetchImpl: async () => new Response("{}", { status: 200 }) }),
    { ok: true },
  );
  assert.deepEqual(
    await unloadModel({ baseUrl: "http://x", apiKey: "k", modelId: "m", fetchImpl: async () => new Response("no", { status: 404 }) }),
    { ok: false, reason: "http", status: 404 },
  );
  assert.deepEqual(
    await unloadModel({
      baseUrl: "http://x",
      apiKey: "k",
      modelId: "m",
      fetchImpl: async () => {
        throw new Error("boom");
      },
    }),
    { ok: false, reason: "network" },
  );
});
