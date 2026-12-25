import { PROVIDER_KINDS, displayLabel } from "./providers.ts";
import type { InstanceKind } from "./types.ts";

/**
 * Pure outcome-notice wording for one instance's last refresh.
 *
 * Kept pi-free so the first-load vs. later-failure distinction is unit
 * tested; `extensions/index.ts` only applies the 60s throttle.
 */

export interface DiscoveryOutcome {
  provider: string;
  baseUrl: string;
  /** Discovery kind; defaults to llama-swap for existing callers/tests. */
  kind?: InstanceKind;
  /** Last discovery error, or null on success. */
  lastError: string | null;
  /** Model count from the last successful discovery. */
  lastModelCount: number;
  /** True once any discovery has succeeded (first-load detection). */
  hasBaseline: boolean;
  /** True when the currently served catalog is a restored cache snapshot. */
  servedFromCache?: boolean;
  /** Age (ms) of the served cache snapshot, when `servedFromCache`. */
  cacheAgeMs?: number;
}

export interface OutcomeNotice {
  message: string;
  type: "warning";
}

/**
 * Notice for the last refresh outcome, or null when healthy (success with
 * at least one model). A first-ever failure most often means a wrong or
 * unreachable host, so it points at the config instead of the raw fetch
 * error; later failures keep the detailed error.
 */
/** Human-readable age for a cache snapshot, e.g. "12 min", "3 h", "2 d". */
export function formatAge(ageMs: number): string {
  if (ageMs < 60_000) return "less than a minute";
  if (ageMs < 3_600_000) return `${Math.max(1, Math.round(ageMs / 60_000))} min`;
  if (ageMs < 86_400_000) return `${Math.round(ageMs / 3_600_000)} h`;
  return `${Math.round(ageMs / 86_400_000)} d`;
}

export function outcomeNotice(outcome: DiscoveryOutcome): OutcomeNotice | null {
  const { provider, baseUrl } = outcome;
  const descriptor = PROVIDER_KINDS[outcome.kind ?? "llama-swap"];
  const label = displayLabel(descriptor);
  const envHint = `${descriptor.envPrefix}_URL`;
  if (outcome.lastError) {
    // Serving a restored snapshot: say so, with its age, instead of
    // implying /model is empty or that this is a first load.
    if (outcome.servedFromCache) {
      return {
        message:
          `${provider}: could not reach ${baseUrl} — showing last known catalog ` +
          `from ${formatAge(outcome.cacheAgeMs ?? 0)} ago; check the ${label} URL ` +
          `(${envHint} or settings.json) and that ${label} is running.`,
        type: "warning",
      };
    }
    const firstLoadFailure =
      !outcome.hasBaseline && !/abort/i.test(outcome.lastError);
    return {
      message: firstLoadFailure
        ? `${provider}: could not reach ${baseUrl} on first load — check the ${label} URL (${envHint} or settings.json) and that ${label} is running.`
        : `${provider}: ${outcome.lastError}`,
      type: "warning",
    };
  }
  if (outcome.lastModelCount === 0) {
    return {
      message: `${provider}: no models discovered at ${baseUrl} — check ${label} has models configured.`,
      type: "warning",
    };
  }
  return null;
}

/**
 * Reminder shown after a successful setup when the resolved apiKey is
 * still the built-in dummy default. Setup never asks for a key; pi's
 * `/login <provider>` stores one in `auth.json`, which `loadConfig`
 * picks up read-only. Callers only invoke this for the dummy default.
 */
export function defaultApiKeyReminder(
  provider: string,
  kind: InstanceKind,
): { message: string; type: "info" } {
  const descriptor = PROVIDER_KINDS[kind];
  if (descriptor.discoverAuth === "bearer-if-present") {
    return {
      message:
        `${provider}: no API key configured — run /login ${provider} to set one ` +
        `(or set ${descriptor.envPrefix}_API_KEY); authenticated servers reject keyless discovery.`,
      type: "info",
    };
  }
  return {
    message:
      `${provider}: no API key configured — run /login ${provider} to set one ` +
      `(local servers ignore it)`,
    type: "info",
  };
}

/** Notice for the likely-restart case: every previously-enriched model
 * came back bare (llama-swap lost its detection cache). Notify only —
 * the user can enrich via `/llama-swap-load` or normal use. */
export function restartNotice(provider: string): OutcomeNotice {
  return {
    message:
      `${provider}: models report no context/efforts — llama-swap likely restarted ` +
      `and lost its detection cache. Last known context/efforts are kept; use ` +
      `/llama-swap-load to re-discover, or just use a model (its metadata appears on first load).`,
    type: "warning",
  };
}
