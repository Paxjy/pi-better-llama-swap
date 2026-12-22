/**
 * Pure outcome-notice wording for one instance's last refresh.
 *
 * Kept pi-free so the first-load vs. later-failure distinction is unit
 * tested; `extensions/index.ts` only applies the 60s throttle.
 */

export interface DiscoveryOutcome {
  provider: string;
  baseUrl: string;
  /** Last discovery error, or null on success. */
  lastError: string | null;
  /** Model count from the last successful discovery. */
  lastModelCount: number;
  /** True once any discovery has succeeded (first-load detection). */
  hasBaseline: boolean;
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
export function outcomeNotice(outcome: DiscoveryOutcome): OutcomeNotice | null {
  const { provider, baseUrl } = outcome;
  if (outcome.lastError) {
    const firstLoadFailure =
      !outcome.hasBaseline && !/abort/i.test(outcome.lastError);
    return {
      message: firstLoadFailure
        ? `${provider}: could not reach ${baseUrl} on first load — check the llama-swap URL (LLAMA_SWAP_URL or settings.json) and that llama-swap is running.`
        : `${provider}: ${outcome.lastError}`,
      type: "warning",
    };
  }
  if (outcome.lastModelCount === 0) {
    return {
      message: `${provider}: no models discovered at ${baseUrl} — check llama-swap has models configured.`,
      type: "warning",
    };
  }
  return null;
}
