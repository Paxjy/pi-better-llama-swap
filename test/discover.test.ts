/**
 * Tests for src/discover.ts — injected fake fetch, no real network.
 *
 * Cases to cover (from AGENTS.md "Testing"):
 *  - happy path against test/fixtures/models-live.json
 *  - non-2xx / network error / malformed envelope → [] (never throws)
 *  - malformed entries skipped individually, good entries kept
 *  - caller signal honored; timeout enforced
 *  - only GET issued (discovery must never load sleeping models)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discoverModels, discoverModelsDetailed } from "../src/discover.ts";

const FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/models-live.json", import.meta.url), "utf8"),
) as unknown;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

test("discoverModels parses the recorded live fixture", async () => {
  const entries = await discoverModels({
    baseUrl: "http://localhost:8080",
    fetchImpl: async () => jsonResponse(FIXTURE),
  });
  assert.equal(entries.length, 5);
  assert.deepEqual(
    entries.map((entry) => entry.id).sort(),
    [
      "Muse-Glimmer-1.5-30B",
      "NemoChonk-Nano-95B",
      "NemoChonk-Nano-95B-test",
      "Qwen3.8-Flash-Next",
      "Qwen4-35b-3a",
    ],
  );
  const claude = entries.find((entry) => entry.id === "Muse-Glimmer-1.5-30B");
  assert.equal(claude?.context_length, 256000);
  assert.equal(claude?.status?.value, "loaded");
});

test("discoverModels returns [] on HTTP error and network failure", async () => {
  const httpFailure = await discoverModelsDetailed({
    baseUrl: "http://localhost:8080",
    fetchImpl: async () => jsonResponse({ data: [] }, 503),
  });
  assert.deepEqual(httpFailure.entries, []);
  assert.notEqual(httpFailure.error, null);
  assert.equal(httpFailure.aborted, false);

  const networkFailure = await discoverModelsDetailed({
    baseUrl: "http://localhost:8080",
    fetchImpl: async () => {
      throw new Error("connection refused");
    },
  });
  assert.deepEqual(networkFailure.entries, []);
  assert.notEqual(networkFailure.error, null);
  assert.equal(networkFailure.aborted, false);
});

test("discoverModels names the unreachable host and cause code", async () => {
  const refused = new Error("fetch failed") as Error & { cause?: unknown };
  refused.cause = { code: "ECONNREFUSED" };
  const withCause = await discoverModelsDetailed({
    baseUrl: "http://192.168.1.27:8080",
    fetchImpl: async () => {
      throw refused;
    },
  });
  assert.equal(
    withCause.error,
    "Discovery failed: could not reach http://192.168.1.27:8080 (ECONNREFUSED)",
  );

  const withoutCause = await discoverModelsDetailed({
    baseUrl: "http://100.113.199.63:8080/",
    fetchImpl: async () => {
      throw new Error("fetch failed");
    },
  });
  assert.equal(
    withoutCause.error,
    "Discovery failed: could not reach http://100.113.199.63:8080",
  );
});

test("discoverModels reports a non-JSON body as malformed, not a fetch failure", async () => {
  const result = await discoverModelsDetailed({
    baseUrl: "http://localhost:8080",
    fetchImpl: async () => new Response("this is not json", { status: 200 }),
  });
  assert.deepEqual(result.entries, []);
  assert.equal(result.error, "Discovery failed: malformed /v1/models response");
});

test("discoverModels returns [] on a malformed envelope", async () => {
  const result = await discoverModelsDetailed({
    baseUrl: "http://localhost:8080",
    fetchImpl: async () => jsonResponse({ nope: true }),
  });
  assert.deepEqual(result.entries, []);
  assert.notEqual(result.error, null);
});

test("discoverModels skips malformed entries but keeps valid ones", async () => {
  const entries = await discoverModels({
    baseUrl: "http://localhost:8080",
    fetchImpl: async () => jsonResponse({ data: [{ id: "good" }, { name: "no id" }, "junk", { id: "" }, null] }),
  });
  assert.deepEqual(entries.map((entry) => entry.id), ["good"]);
});

test("discoverModels aborts when the caller signal fires", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await discoverModelsDetailed({
    baseUrl: "http://localhost:8080",
    signal: controller.signal,
    fetchImpl: async (_url, init) => {
      if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      return jsonResponse({ data: [] });
    },
  });
  assert.deepEqual(result.entries, []);
  assert.equal(result.aborted, true);
});

test("discoverModels enforces the timeout as a failure, not a caller abort", async () => {
  const result = await discoverModelsDetailed({
    baseUrl: "http://localhost:8080",
    timeoutMs: 10,
    // The ref'd watchdog keeps the event loop alive on Node 22.19, where
    // AbortSignal.timeout's timer is unref'd and the test runner would
    // otherwise cancel the pending promise before the timeout fires.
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
  assert.deepEqual(result.entries, []);
  // A timeout also raises AbortError, but callers treat `aborted` as
  // "caller cancelled, stay quiet" — timeouts must stay visible failures.
  assert.equal(result.aborted, false);
  assert.equal(result.error, "Discovery failed: timed out after 10ms");
});

test("discoverModels falls back safely for invalid timeout values", async () => {
  for (const timeoutMs of [0.5, 2_147_483_648, Number.MAX_VALUE, Number.NaN]) {
    const result = await discoverModelsDetailed({
      baseUrl: "http://localhost:8080",
      timeoutMs,
      fetchImpl: async () => jsonResponse({ data: [] }),
    });
    assert.equal(result.error, null);
    assert.deepEqual(result.entries, []);
  }
});

test("discoverModels issues only a GET to {baseUrl}/v1/models", async () => {
  const calls: Array<{ url: string; method: string | undefined }> = [];
  await discoverModels({
    baseUrl: "http://localhost:8080/",
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), method: init?.method });
      return jsonResponse({ data: [] });
    },
  });
  assert.deepEqual(calls, [{ url: "http://localhost:8080/v1/models", method: "GET" }]);
});
