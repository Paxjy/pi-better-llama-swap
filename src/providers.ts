/**
 * Provider-kind descriptors: the single place that states *behavioral*
 * and *network* differences between kinds. Parsers and mapping stay
 * separate per kind (see AGENTS.md — Radiance is never built by
 * extending the llama-swap parsers); this module records only switches,
 * request shapes, and config defaults that shared flows consult.
 *
 * Adding a third kind means: one pi-free parser/mapping module, one
 * `InstanceKind` value, one entry here (network facts included), one
 * refresh adapter, fixtures, and docs. The enrichment sequencing
 * (`src/enrich.ts`), dialog flow, cache plumbing, and HTTP transport
 * are shared — a kind must not need edits in `src/load.ts`,
 * `src/cache.ts`, or the discovery fetch path.
 */

import { encodeModelIdSegment, type DiscoveryAuth } from "./http.ts";
import type { InstanceKind } from "./types.ts";

/** Load request shape: an admin POST (no body), or a chat-probe body. */
export interface LoadRequestShape {
  path: (modelId: string) => string;
  /** JSON body builder; omitted for bodyless admin loads. */
  body?: (modelId: string) => string;
}

export type { DiscoveryAuth };

export interface ProviderKindDescriptor {
  kind: InstanceKind;
  /** Lowercase label used in dialogs and notifications. */
  label: string;
  /** Bare entries queue for a consent-gated load offer. */
  loadOffer: boolean;
  /** Metadata-change approval hold and restart detection. */
  approvalHold: boolean;
  /** Explicit reprobe cycle (unload → load → rediscover → unload). */
  reprobe: boolean;
  /** How `GET /v1/models` discovery authenticates. */
  discoverAuth: DiscoveryAuth;
  /** Load request shape, or null when the kind has no load endpoint. */
  loadRequest: LoadRequestShape | null;
  /** Unload request path; required for every kind with an unload route. */
  unloadPath: (modelId: string) => string;
  /** Sidecar-cache section keyed by baseUrl. Stable: never renamed. */
  cacheSection: string;
  /** Settings file key for this kind's flat section. */
  settingsSection: string;
  /** Environment variable prefix, e.g. `LLAMA_SWAP` → `LLAMA_SWAP_URL`. */
  envPrefix: string;
  defaultBaseUrl: string;
  defaultProvider: string;
  defaultApiKey: string;
  defaultMaxTokens: number;
  /** Whether instances of this kind get `defaultMaxTokens` implicitly
   * (Radiance); kinds without it fall back to the global maxTokens. */
  instanceMaxTokensDefault: boolean;
  /** Whether a built-in instance exists when nothing is configured. */
  implicitDefault: boolean;
}

export const PROVIDER_KINDS: Record<InstanceKind, ProviderKindDescriptor> = {
  "llama-swap": {
    kind: "llama-swap",
    label: "llama-swap",
    loadOffer: true,
    approvalHold: true,
    reprobe: true,
    discoverAuth: "none",
    // No /load endpoint: a minimal chat completion triggers the load.
    loadRequest: {
      path: () => "/v1/chat/completions",
      body: (modelId) =>
        JSON.stringify({
          model: modelId,
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 1,
          stream: false,
        }),
    },
    unloadPath: (modelId) => `/api/models/unload/${encodeModelIdSegment(modelId)}`,
    cacheSection: "providers",
    settingsSection: "llama-swap",
    envPrefix: "LLAMA_SWAP",
    defaultBaseUrl: "http://localhost:8080",
    defaultProvider: "llama-swap",
    defaultApiKey: "llama-server",
    defaultMaxTokens: 32_768,
    instanceMaxTokensDefault: false,
    implicitDefault: true,
  },
  radiance: {
    kind: "radiance",
    label: "radiance",
    loadOffer: true,
    approvalHold: false,
    reprobe: false,
    discoverAuth: "bearer-if-present",
    // Explicit admin load that waits for the model to become resident.
    loadRequest: {
      path: (modelId) => `/admin/models/${encodeModelIdSegment(modelId)}/load`,
    },
    unloadPath: (modelId) => `/admin/models/${encodeModelIdSegment(modelId)}/unload`,
    cacheSection: "radianceProviders",
    settingsSection: "radiance",
    envPrefix: "RADIANCE",
    defaultBaseUrl: "http://localhost:8181",
    defaultProvider: "radiance",
    defaultApiKey: "radiance",
    defaultMaxTokens: 16_384,
    instanceMaxTokensDefault: true,
    implicitDefault: false,
  },
};
/** Display name: "llama-swap" stays lowercase; other kinds capitalize. */
export function displayLabel(descriptor: ProviderKindDescriptor): string {
  return descriptor.kind === "llama-swap"
    ? "llama-swap"
    : descriptor.label.charAt(0).toUpperCase() + descriptor.label.slice(1);
}
