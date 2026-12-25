/**
 * Configuration loading: environment variables > config file > built-in defaults.
 *
 * Pure with respect to pi: reads `process.env` and the filesystem only.
 * Precedence and env var names follow the convention of the existing
 * `@sidshaytay/pi-llama-swap` package so users can migrate without relearning
 * configuration (see AGENTS.md).
 *
 * Invariants:
 *  - `baseUrl` is normalized: no trailing slash, and must NOT already end in
 *    `/v1` (the code appends it). Invalid values are a config error: log and
 *    fall back to the default rather than guessing.
 *  - Provider IDs must be unique across instances; duplicates are rejected.
 *  - `apiKey` is never logged.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PROVIDER_KINDS, type ProviderKindDescriptor } from "./providers.ts";
import type { InstanceConfig, InstanceKind, ResolvedConfig } from "./types.ts";
import { isRecord, type RawRecord } from "./guards.ts";

export const DEFAULT_BASE_URL = "http://localhost:8080";
export const DEFAULT_PROVIDER = "llama-swap";
export const DEFAULT_API_KEY = "llama-server";
export const DEFAULT_RADIANCE_BASE_URL = "http://localhost:8181";
export const DEFAULT_RADIANCE_PROVIDER = "radiance";
export const DEFAULT_RADIANCE_API_KEY = "radiance";
export const DEFAULT_RADIANCE_MAX_TOKENS = 16_384;
export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 32_768;
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
export const DEFAULT_LOAD_TIMEOUT_MS = 300_000;
export const DEFAULT_MAX_PARALLEL_LOADS = 1;
/** Hard cap: beyond this, concurrent loads mostly evict each other. */
export const MAX_PARALLEL_LOADS_CAP = 4;

/** Default exclude pattern: embedding / TTS / image families only. Conservative. */
export const DEFAULT_EXCLUDE_PATTERN =
  "image|diffusion|sdxl|flux|krea|lowvram|tts|embedding|embed|whisper|asr|bge|nomic|mxbai|e5|clip";

export interface LoadConfigOptions {
  /** Injectable environment for tests. */
  env?: Record<string, string | undefined>;
  /** Injectable agent directory for tests. */
  agentDir?: string;
  /** Receives non-secret configuration warnings. */
  log?: (message: string) => void;
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

// Node's timer implementation overflows above the signed 32-bit maximum.
// Keep timeout values in a range AbortSignal.timeout() handles safely.
const MAX_TIMEOUT_MS = 2_147_483_647;

/** Parse a timeout as a positive integer supported by AbortSignal.timeout(). */
function timeoutValue(value: unknown): number | undefined {
  const parsed = positiveNumber(value);
  if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed > MAX_TIMEOUT_MS) {
    return undefined;
  }
  return parsed;
}

/** Parse a parallel-load count: positive integer, clamped to the cap. */
function parallelLoadsValue(value: unknown): number | undefined {
  const parsed = positiveNumber(value);
  if (parsed === undefined) return undefined;
  const count = Math.floor(parsed);
  return count < 1 ? undefined : Math.min(count, MAX_PARALLEL_LOADS_CAP);
}

function booleanValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  return undefined;
}

/** Normalize a base URL: no trailing slash, must not end in `/v1`, http(s) only. */
export function normalizeBaseUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const normalized = value.trim().replace(/\/+$/, "");
  if (/\/v1$/i.test(normalized)) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return normalized;
}

function defaultInstance(): InstanceConfig {
  const descriptor = PROVIDER_KINDS["llama-swap"];
  return {
    kind: descriptor.kind,
    baseUrl: descriptor.defaultBaseUrl,
    provider: descriptor.defaultProvider,
    apiKey: descriptor.defaultApiKey,
  };
}

function resolveAgentDir(
  explicit: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const configured = explicit ?? env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (configured === "~") return homedir();
  if (configured.startsWith("~/")) return join(homedir(), configured.slice(2));
  return configured;
}

function readSection(agentDir: string, sectionName: string): RawRecord {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
    if (!isRecord(parsed)) return {};
    const section = parsed[sectionName];
    return isRecord(section) ? section : {};
  } catch {
    return {};
  }
}

function validRegex(pattern: string): boolean {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

function resolveExclude(
  envValue: string | undefined,
  fileValue: unknown,
  log: (message: string) => void,
): string {
  const candidates = [envValue, typeof fileValue === "string" ? fileValue : undefined];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    if (validRegex(candidate)) return candidate;
    log("Ignoring an invalid llama-swap exclude regex; using the next configured value");
  }
  return DEFAULT_EXCLUDE_PATTERN;
}

/**
 * Resolve the effective configuration.
 *
 * Reads the `"llama-swap"` section of the pi agent `settings.json` (honoring
 * `PI_CODING_AGENT_DIR`) and overlays `LLAMA_SWAP_*`, unless a structured
 * `instances` list is present. In that case the list defines the structure and
 * environment variables do not apply.
 */
/**
 * Read a provider's literal apiKey from pi's `auth.json` (written by
 * `/login`). Read-only: the extension never writes this file. Reference
 * values (`!command` / `$VAR`) are pi's to resolve for chat traffic and
 * are ignored here; missing/corrupt files yield no value. Never throws
 * and never logs the key.
 */
function readAuthApiKey(agentDir: string, providerId: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"));
    if (!isRecord(parsed)) return undefined;
    const entry = parsed[providerId];
    if (!isRecord(entry) || entry.type !== "api_key" || typeof entry.key !== "string") {
      return undefined;
    }
    const key = entry.key.trim();
    if (key === "" || key.startsWith("!") || key.startsWith("$")) return undefined;
    return key;
  } catch {
    return undefined;
  }
}

/**
 * Resolve the API key for a Radiance setup probe: env > `radiance` settings
 * section > pi's `auth.json` (set via `/login <provider>`), mirroring the
 * precedence `loadConfig` applies once a Radiance URL is configured. Used
 * before the URL is written, when no Radiance instance exists yet. Returns
 * `undefined` when no key is configured (the probe then goes keyless).
 */
export function resolveRadianceProbeApiKey(
  agentDir: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const radianceSettings = readSection(agentDir, "radiance");
  if (typeof env.RADIANCE_API_KEY === "string" && env.RADIANCE_API_KEY !== "") {
    return env.RADIANCE_API_KEY;
  }
  if (typeof radianceSettings.apiKey === "string" && radianceSettings.apiKey !== "") {
    return radianceSettings.apiKey;
  }
  const provider =
    typeof env.RADIANCE_PROVIDER === "string" && env.RADIANCE_PROVIDER.trim() !== ""
      ? env.RADIANCE_PROVIDER.trim()
      : typeof radianceSettings.provider === "string" && radianceSettings.provider.trim() !== ""
        ? radianceSettings.provider.trim()
        : DEFAULT_RADIANCE_PROVIDER;
  return readAuthApiKey(agentDir, provider);
}

/** True when a llama-swap base URL was explicitly configured via
 * `LLAMA_SWAP_URL` or the `settings.json` `url` — the built-in localhost
 * default does not count. Per-provider, unlike `explicitlyConfigured`,
 * which also turns true when only Radiance is configured. */
export function isLlamaSwapUrlConfigured(
  agentDir: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (typeof env.LLAMA_SWAP_URL === "string" && env.LLAMA_SWAP_URL !== "") return true;
  const settings = readSection(agentDir, "llama-swap");
  return typeof settings.url === "string" && settings.url !== "";
}

/** Build one flat (non-instances) instance for a kind from its settings
 * section and env vars: env > file > auth.json > descriptor default.
 * Returns null when no URL is configured — kinds with
 * `implicitDefault` get the built-in instance from the caller instead. */
function flatInstanceForKind(
  descriptor: ProviderKindDescriptor,
  section: RawRecord,
  env: Record<string, string | undefined>,
  agentDir: string,
  log: (message: string) => void,
): InstanceConfig | null {
  let chosenUrl: string | undefined;
  for (const [source, value] of [
    [`${descriptor.envPrefix}_URL`, env[`${descriptor.envPrefix}_URL`]],
    [`settings.json ${descriptor.settingsSection}.url`, section.url],
  ] as const) {
    if (typeof value !== "string" || value === "") continue;
    const normalized = normalizeBaseUrl(value);
    if (normalized) {
      chosenUrl = normalized;
      break;
    }
    log(`Ignoring an invalid ${source} (${value}); using the next configured value`);
  }
  // Kinds with an implicit default always build an instance (so the
  // apiKey precedence below applies even unconfigured); other kinds
  // exist only when a URL is configured.
  if (!chosenUrl && !descriptor.implicitDefault) return null;
  const envProvider = env[`${descriptor.envPrefix}_PROVIDER`];
  const provider =
    typeof envProvider === "string" && envProvider.trim() !== ""
      ? envProvider.trim()
      : typeof section.provider === "string" && section.provider.trim() !== ""
        ? section.provider.trim()
        : descriptor.defaultProvider;
  const maxTokens =
    positiveNumber(env[`${descriptor.envPrefix}_MAX_TOKENS`]) ??
    positiveNumber(section.maxTokens) ??
    (descriptor.instanceMaxTokensDefault ? descriptor.defaultMaxTokens : undefined);
  return normalizeInstance(
    {
      kind: descriptor.kind,
      url: chosenUrl ?? descriptor.defaultBaseUrl,
      provider,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      apiKey:
        env[`${descriptor.envPrefix}_API_KEY`] || section.apiKey || readAuthApiKey(agentDir, provider),
    },
    log,
  );
}

export function loadConfig(options: LoadConfigOptions = {}): ResolvedConfig {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const agentDir = resolveAgentDir(options.agentDir, env);
  const settings = readSection(agentDir, "llama-swap");
  const hasInstances = Object.prototype.hasOwnProperty.call(settings, "instances");

  let instances: InstanceConfig[] = [];
  let contextWindowFallback: number;
  let maxTokensFallback: number;
  let excludePattern: string;
  let fetchTimeoutMs: number;
  let loadTimeoutMs: number;
  let maxParallelLoads: number;
  let verbose: boolean;
  let promptLoad: boolean;
  let persistCache: boolean;

  if (hasInstances) {
    // A structured list is authoritative; env vars deliberately do not overlay it.
    if (Array.isArray(settings.instances)) {
      const seenProviders = new Set<string>();
      for (const raw of settings.instances) {
        const instance = normalizeInstance(raw, log);
        if (!instance) continue;
        // Instances without an explicit apiKey fall back to pi's auth.json
        // (set via `/login <provider>`), then to the dummy default.
        if (!isRecord(raw) || typeof raw.apiKey !== "string" || raw.apiKey === "") {
          instance.apiKey = readAuthApiKey(agentDir, instance.provider) ?? instance.apiKey;
        }
        if (seenProviders.has(instance.provider)) {
          log(`Ignoring duplicate llama-swap provider ID: ${instance.provider}`);
          continue;
        }
        seenProviders.add(instance.provider);
        instances.push(instance);
      }
    } else {
      log("Ignoring a malformed llama-swap instances list; using the default instance");
    }
    if (instances.length === 0) instances = [defaultInstance()];

    contextWindowFallback =
      positiveNumber(settings.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
    maxTokensFallback = positiveNumber(settings.maxTokens) ?? DEFAULT_MAX_TOKENS;
    excludePattern = resolveExclude(undefined, settings.exclude, log);
    fetchTimeoutMs =
      timeoutValue(settings.timeoutMs) ??
      timeoutValue(settings.fetchTimeoutMs) ??
      DEFAULT_FETCH_TIMEOUT_MS;
    loadTimeoutMs = timeoutValue(settings.loadTimeoutMs) ?? DEFAULT_LOAD_TIMEOUT_MS;
    maxParallelLoads =
      parallelLoadsValue(settings.maxParallelLoads) ?? DEFAULT_MAX_PARALLEL_LOADS;
    verbose = typeof settings.verbose === "boolean" ? settings.verbose : false;
    promptLoad = typeof settings.promptLoad === "boolean" ? settings.promptLoad : true;
    persistCache = typeof settings.persistCache === "boolean" ? settings.persistCache : true;
  } else {
    // Flat sections are descriptor-driven: each kind reads its own
    // section/env prefix (env > file > auth.json > descriptor default).
    // llama-swap gets the built-in instance when nothing is configured;
    // Radiance is added only when explicitly configured.
    for (const descriptor of Object.values(PROVIDER_KINDS)) {
      const section = readSection(agentDir, descriptor.settingsSection);
      const instance = flatInstanceForKind(descriptor, section, env, agentDir, log);
      if (instance) {
        if (instances.some((existing) => existing.provider === instance.provider)) {
          log(`Ignoring duplicate provider ID: ${instance.provider}`);
        } else {
          instances.push(instance);
        }
      } else if (descriptor.implicitDefault) {
        instances.push(defaultInstance());
      }
    }

    contextWindowFallback =
      positiveNumber(env.LLAMA_SWAP_CONTEXT_WINDOW) ??
      positiveNumber(settings.contextWindow) ??
      DEFAULT_CONTEXT_WINDOW;
    maxTokensFallback =
      positiveNumber(env.LLAMA_SWAP_MAX_TOKENS) ??
      positiveNumber(settings.maxTokens) ??
      DEFAULT_MAX_TOKENS;
    fetchTimeoutMs =
      timeoutValue(env.LLAMA_SWAP_TIMEOUT_MS) ??
      timeoutValue(settings.timeoutMs) ??
      timeoutValue(settings.fetchTimeoutMs) ??
      DEFAULT_FETCH_TIMEOUT_MS;
    loadTimeoutMs =
      timeoutValue(env.LLAMA_SWAP_LOAD_TIMEOUT_MS) ??
      timeoutValue(settings.loadTimeoutMs) ??
      DEFAULT_LOAD_TIMEOUT_MS;
    maxParallelLoads =
      parallelLoadsValue(env.LLAMA_SWAP_MAX_PARALLEL_LOADS) ??
      parallelLoadsValue(settings.maxParallelLoads) ??
      DEFAULT_MAX_PARALLEL_LOADS;
    excludePattern = resolveExclude(env.LLAMA_SWAP_EXCLUDE, settings.exclude, log);

    const envVerbose = booleanValue(env.LLAMA_SWAP_VERBOSE);
    if (env.LLAMA_SWAP_VERBOSE !== undefined && envVerbose === undefined) {
      log("Ignoring an invalid LLAMA_SWAP_VERBOSE value");
    }
    verbose = envVerbose ?? (typeof settings.verbose === "boolean" ? settings.verbose : false);

    const envPromptLoad = booleanValue(env.LLAMA_SWAP_PROMPT_LOAD);
    if (env.LLAMA_SWAP_PROMPT_LOAD !== undefined && envPromptLoad === undefined) {
      log("Ignoring an invalid LLAMA_SWAP_PROMPT_LOAD value");
    }
    promptLoad =
      envPromptLoad ?? (typeof settings.promptLoad === "boolean" ? settings.promptLoad : true);

    const envPersistCache = booleanValue(env.LLAMA_SWAP_PERSIST_CACHE);
    if (env.LLAMA_SWAP_PERSIST_CACHE !== undefined && envPersistCache === undefined) {
      log("Ignoring an invalid LLAMA_SWAP_PERSIST_CACHE value");
    }
    persistCache =
      envPersistCache ?? (typeof settings.persistCache === "boolean" ? settings.persistCache : true);
  }

  const explicitlyConfigured = hasInstances
    ? instances.length > 0
    : Object.values(PROVIDER_KINDS).some((descriptor) => {
        const section = readSection(agentDir, descriptor.settingsSection);
        return (
          (typeof env[`${descriptor.envPrefix}_URL`] === "string" && env[`${descriptor.envPrefix}_URL`] !== "") ||
          (typeof section.url === "string" && section.url !== "")
        );
      });

  return {
    instances,
    contextWindowFallback,
    maxTokensFallback,
    excludePattern,
    fetchTimeoutMs,
    loadTimeoutMs,
    maxParallelLoads,
    verbose,
    promptLoad,
    persistCache,
    cacheFile: join(agentDir, "pi-better-llama-swap-cache.json"),
    stateFile: join(agentDir, "pi-better-llama-swap-state.json"),
    explicitlyConfigured,
    hasInstances: hasInstances && Array.isArray(settings.instances) && settings.instances.length > 0,
  };
}

/**
 * Normalize and validate a single raw instance entry.
 * Returns null (and logs) when the entry is unusable instead of throwing,
 * so one bad instance never sinks the others.
 */
export function normalizeInstance(
  raw: unknown,
  log: (message: string) => void = () => {},
): InstanceConfig | null {
  if (!isRecord(raw)) {
    log("Ignoring a malformed llama-swap instance");
    return null;
  }
  // `url` is required (docs/configuration.md). A missing URL must not
  // silently become the localhost default — that hides config mistakes.
  if (raw.url === undefined && raw.baseUrl === undefined) {
    log("Ignoring a llama-swap instance with no url");
    return null;
  }
  const baseUrl = normalizeBaseUrl(raw.url ?? raw.baseUrl);
  if (!baseUrl) {
    log("Ignoring a llama-swap instance with an invalid or /v1-suffixed base URL");
    return null;
  }
  if (raw.kind !== undefined && raw.kind !== "radiance" && raw.kind !== "llama-swap") {
    log(`Ignoring an instance with unknown kind: ${String(raw.kind)}`);
    return null;
  }
  const kind: InstanceKind = raw.kind === "radiance" ? "radiance" : "llama-swap";
  const descriptor = PROVIDER_KINDS[kind];
  const provider =
    typeof raw.provider === "string" && raw.provider.trim() !== ""
      ? raw.provider.trim()
      : descriptor.defaultProvider;
  const apiKey =
    typeof raw.apiKey === "string" && raw.apiKey !== ""
      ? raw.apiKey
      : descriptor.defaultApiKey;
  // Only kinds with a per-kind maxTokens default get one implicitly;
  // llama-swap falls back to the global maxTokensFallback instead.
  const maxTokens =
    positiveNumber(raw.maxTokens) ?? (descriptor.instanceMaxTokensDefault ? descriptor.defaultMaxTokens : undefined);
  return {
    kind,
    baseUrl,
    provider,
    apiKey,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}
