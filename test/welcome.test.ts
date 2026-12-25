import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WELCOME_COMING_SOON,
  WELCOME_SKIP,
  parseWelcomeChoice,
  welcomeMenuOptions,
  welcomeProviderLabel,
} from "../src/welcome.ts";

test("welcome menu starts with both providers incomplete", () => {
  assert.deepEqual(welcomeMenuOptions(new Set()), [
    "llama-swap — not set up",
    "Radiance — not set up",
    WELCOME_COMING_SOON,
    WELCOME_SKIP,
  ]);
});

test("completed providers are shown with a green tick after setup", () => {
  const done = new Set(["llama-swap"] as const);
  assert.deepEqual(welcomeMenuOptions(done), [
    "✅ llama-swap — done",
    "Radiance — not set up",
    WELCOME_COMING_SOON,
    WELCOME_SKIP,
  ]);
  assert.equal(welcomeProviderLabel("radiance", true), "✅ Radiance — done");
});

test("welcome choices map to provider, skip, coming-soon, and close", () => {
  assert.deepEqual(parseWelcomeChoice("llama-swap — not set up"), {
    type: "provider",
    provider: "llama-swap",
  });
  assert.deepEqual(parseWelcomeChoice("✅ Radiance — done"), {
    type: "provider",
    provider: "radiance",
  });
  assert.deepEqual(parseWelcomeChoice(WELCOME_SKIP), { type: "skip" });
  assert.deepEqual(parseWelcomeChoice(WELCOME_COMING_SOON), { type: "coming-soon" });
  assert.deepEqual(parseWelcomeChoice(undefined), { type: "close" });
  assert.deepEqual(parseWelcomeChoice("unexpected"), { type: "invalid" });
});
