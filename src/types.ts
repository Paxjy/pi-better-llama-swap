/**
 * Shared types for pi-local-llm-harbor.
 *
 * This module is pure type definitions only — no runtime code, no pi imports.
 * It is the single place that describes:
 *   1. the raw shape returned by llama-swap's `GET /v1/models` (untrusted,
 *      everything optional; parsers must validate defensively), and
 *   2. the resolved, normalized configuration the rest of the extension uses.
 */

/** pi's thinking levels, in ascending order of reasoning effort. */
export const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/**
 * Structural mirror of pi's `ProviderChatModelConfig` (the element type
 * `refreshModels` returns). Pi fills `api`, `provider`, and `baseUrl` from
 * the registration, so they are deliberately absent here. Kind-agnostic:
 * every kind's mapper produces this shape.
 */
export interface PiModelConfig {
  id: string;
  name: string;
  input: Array<"text" | "image">;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  reasoning: boolean;
  thinkingLevelMap?: Partial<Record<PiThinkingLevel, string | null>>;
  contextWindow: number;
  maxTokens: number;
}

/**
 * Raw entry from `GET {baseUrl}/v1/models`. Every field is optional and
 * untrusted: llama-swap only reports `capabilities` / `reasoning` when the
 * upstream (llama-server vs Strata) advertises it. Parsers must never assume
 * presence, and must never throw on a malformed entry.
 */
export interface LlamaSwapModelEntry {
  id: string;
  object?: string;
  owned_by?: string;
  architecture?: {
    input_modalities?: string[];
    modality?: string;
    output_modalities?: string[];
  };
  capabilities?: {
    effort?: Record<string, { supported?: boolean } | boolean>;
    function_calling?: boolean;
    thinking?: {
      supported?: boolean;
      types?: Record<string, { supported?: boolean } | boolean>;
    };
  };
  supported_parameters?: string[];
  context_length?: number;
  context_window?: number;
  reasoning?: {
    mandatory?: boolean;
    supported_efforts?: string[];
  };
  reasoning_options?: Array<{ type?: string; values?: string[] }>;
  meta?: {
    llamaswap?: {
      reasoning?: { efforts?: string[]; supported?: boolean };
      type?: string;
      upstream?: string;
    };
    n_ctx?: number;
  };
  status?: { value?: string };
}

/** Discovery kind for an instance: each kind has its own parser and
 * cache-fill policy; discovery is always read-only and never triggers
 * a model load — enrichment loads are consent-gated only. */
export type InstanceKind = "llama-swap" | "radiance";

/** One discovery instance (llama-swap or Radiance) to register from. */
export interface InstanceConfig {
  /** Discovery kind; defaults to `llama-swap` when omitted in raw config. */
  kind: InstanceKind;
  /** Base URL without `/v1`, e.g. `http://localhost:8080`. No trailing slash. */
  baseUrl: string;
  /** pi provider ID this instance registers under. Unique across instances. */
  provider: string;
  /** Dummy or real API key for chat requests. Never logged. */
  apiKey: string;
  /** Per-instance max-output fallback. Radiance defaults to 16384;
   * llama-swap instances use the global `maxTokensFallback` unless set. */
  maxTokens?: number;
}

/** Fully resolved configuration: env vars > config file > defaults. */
export interface ResolvedConfig {
  instances: InstanceConfig[];
  /** Fallback context window when a model reports none. */
  contextWindowFallback: number;
  /** Fallback max output tokens when a model reports none. */
  maxTokensFallback: number;
  /** Regex (as a string) of model IDs to hide from discovery. */
  excludePattern: string;
  /** Per-request timeout for discovery fetches, in milliseconds. */
  fetchTimeoutMs: number;
  /** Timeout for a consent-gated enrichment load, in milliseconds.
   * Loads of large models legitimately take minutes; on expiry the
   * probe is treated as failed and the model is unloaded best-effort. */
  loadTimeoutMs: number;
  /** Max enrichment loads run concurrently. Default 1 (sequential): parallel
   * loads fight over GPU/RAM and evict each other in llama-swap. Clamped
   * to 1–4. */
  maxParallelLoads: number;
  /** When true, log debug diagnostics (never secrets). */
  verbose: boolean;
  /** Ask (via ctx.ui.confirm) before loading newly detected models. Default true. */
  promptLoad: boolean;
  /** Persist the last successful discovery in a sidecar cache file so
   * `/model` survives a provider outage and startup diffs can run
   * (llama-swap and Radiance alike). Default true. When false, no
   * cache or state file is ever touched. */
  persistCache: boolean;
  /** Path of the persistent last-good catalog cache file. */
  cacheFile: string;
  /** Path of the extension-owned setup/asked-ids state file. */
  stateFile: string;
  /** True when a provider URL came from an explicit source (env, settings,
   * or an instances list) rather than the built-in localhost default.
   * Drives whether the first-start welcome menu is shown. */
  explicitlyConfigured: boolean;
  /** True when a structured `instances` list was present in settings.json.
   * The first-start setup flow never applies to instances configs. */
  hasInstances: boolean;
}
