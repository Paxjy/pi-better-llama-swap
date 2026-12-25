/**
 * Tests for src/http.ts — the shared fetch plumbing used by discovery
 * and load/unload POSTs.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { causeCode, classifyFetchError, encodeModelIdSegment, fetchModelsEnvelope, isAbortError, requestSignals } from "../src/http.ts";

test("requestSignals honors a valid timeout and reports it", () => {
  const { effectiveTimeout } = requestSignals(undefined, 5_000, 10_000);
  assert.equal(effectiveTimeout, 5_000);
});

test("requestSignals falls back for invalid timeout values", () => {
  for (const bad of [undefined, 0, -1, Number.NaN, 2_147_483_648, 1.5]) {
    assert.equal(requestSignals(undefined, bad, 42_000).effectiveTimeout, 42_000);
  }
});

test("requestSignals combines the caller signal and flags internal timeouts", async () => {
  const controller = new AbortController();
  const { signal, timedOut } = requestSignals(controller.signal, 10, 10_000);
  assert.equal(timedOut(), false);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(signal.aborted, true);
  assert.equal(timedOut(), true);
});

test("requestSignals does not flag a caller abort as a timeout", async () => {
  const controller = new AbortController();
  const { signal, timedOut } = requestSignals(controller.signal, 60_000, 10_000);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(signal.aborted, true);
  assert.equal(timedOut(), false);
});

test("isAbortError recognizes AbortError by name only", () => {
  assert.equal(isAbortError(new DOMException("x", "AbortError")), true);
  assert.equal(isAbortError(new Error("boom")), false);
  assert.equal(isAbortError(null), false);
  assert.equal(isAbortError("AbortError"), false);
});

test("causeCode reads Node fetch cause codes and ignores anything else", () => {
  assert.equal(causeCode(Object.assign(new Error("fetch failed"), { cause: { code: "ECONNREFUSED" } })), "ECONNREFUSED");
  assert.equal(causeCode(new Error("boom")), undefined);
  assert.equal(causeCode(Object.assign(new Error("x"), { cause: { code: "" } })), undefined);
  assert.equal(causeCode(null), undefined);
});
test("fetchModelsEnvelope returns rows and sends the bearer only when auth allows it", async () => {
  const seen: Array<{ url: string; headers?: HeadersInit }> = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), headers: init?.headers });
    return new Response(JSON.stringify({ object: "list", data: [{ id: "M-1B" }] }), { status: 200 });
  };
  const result = await fetchModelsEnvelope({
    baseUrl: "http://x/", apiKey: "k", auth: "bearer-if-present", fetchImpl: fetchImpl as typeof fetch,
  });
  assert.deepEqual(result, { rows: [{ id: "M-1B" }], error: null, aborted: false });
  assert.equal(seen[0].url, "http://x/v1/models");
  assert.deepEqual(seen[0].headers, { Authorization: "Bearer k" });

  seen.length = 0;
  await fetchModelsEnvelope({ baseUrl: "http://x", apiKey: "k", auth: "none", fetchImpl: fetchImpl as typeof fetch });
  assert.equal(seen[0].headers, undefined);
});

test("fetchModelsEnvelope classifies HTTP, malformed, timeout, and fetch-unavailable", async () => {
  const http = await fetchModelsEnvelope({
    baseUrl: "http://x", auth: "none", fetchImpl: (async () => new Response("no", { status: 503 })) as typeof fetch,
  });
  assert.equal(http.error, "Discovery failed: HTTP 503");
  const malformed = await fetchModelsEnvelope({
    baseUrl: "http://x", auth: "none", fetchImpl: (async () => new Response("[1,2]", { status: 200 })) as typeof fetch,
  });
  assert.equal(malformed.error, "Discovery failed: malformed /v1/models envelope");
  const unavailable = await fetchModelsEnvelope({
    baseUrl: "http://x", auth: "none", fetchImpl: "nope" as unknown as typeof fetch,
  });
  assert.equal(unavailable.error, "Discovery failed: fetch is unavailable");
  const timeout = await fetchModelsEnvelope({
    baseUrl: "http://x", auth: "none", timeoutMs: 10,
    fetchImpl: ((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      // AbortSignal.timeout timers do not keep the event loop alive, so a
      // never-resolving fake can drain the loop before the abort fires.
      // This ref'd fallback guarantees the promise settles either way.
      setTimeout(() => reject(new DOMException("aborted", "AbortError")), 60);
    })) as typeof fetch,
  });
  assert.equal(timeout.error, "Discovery failed: timed out after 10ms");
  assert.equal(timeout.aborted, false);
});

test("classifyFetchError prefers timeout over abort, then caller abort", async () => {
  const timed = requestSignals(undefined, 10, 10_000);
  const caller = new AbortController();
  const callerSignals = requestSignals(caller.signal, 60_000, 10_000);
  await new Promise((resolve) => setTimeout(resolve, 30));
  caller.abort();
  assert.equal(classifyFetchError(new DOMException("x", "AbortError"), timed, undefined), "timeout");
  assert.equal(classifyFetchError(new DOMException("x", "AbortError"), callerSignals, caller.signal), "aborted");
  assert.equal(classifyFetchError(new Error("boom"), callerSignals, undefined), "network");
});

test("encodeModelIdSegment keeps dot-only IDs in one path segment", () => {
  assert.equal(encodeModelIdSegment(".."), "%2E%2E");
  assert.equal(encodeModelIdSegment("."), "%2E");
  assert.equal(encodeModelIdSegment("a/b"), "a%2Fb");
});
