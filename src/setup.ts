/**
 * First-start setup bookkeeping and the guarded `settings.json` write.
 *
 * Pi-free and never throws: all state reads are defensive (missing or
 * corrupt files yield defaults), all writes are atomic (temp file +
 * rename) and best-effort.
 *
 * Two files are involved:
 *  - the extension-owned state file (`{agentDir}/pi-better-llama-swap-state.json`):
 *    setup/welcome-dismissed flag and per-baseUrl `askedIds` (new models
 *    the user was offered a load prompt for and skipped). Bookkeeping only — no
 *    user configuration, no secrets.
 *  - `settings.json`: only ever touched by `writeSettingsSectionUrl`, which
 *    merges a single `url` value into a named section (`"llama-swap"` or
 *    `"radiance"`) after taking a timestamped backup. The apiKey is never
 *    written anywhere by the extension — users set it with `/login <provider>`
 *    (auth.json).
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const SETUP_STATE_VERSION = 1;

export interface SetupState {
  version: number;
  /** True once the user skipped/dismissed the first-start welcome/setup flow. */
  setupDismissed: boolean;
  /** Per baseUrl: model IDs already offered a load prompt and skipped. */
  askedIds: Record<string, string[]>;
}

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultState(): SetupState {
  return { version: SETUP_STATE_VERSION, setupDismissed: false, askedIds: {} };
}

function parseState(parsed: unknown): SetupState {
  if (!isRecord(parsed) || parsed.version !== SETUP_STATE_VERSION) return defaultState();
  const askedIds: Record<string, string[]> = {};
  if (isRecord(parsed.askedIds)) {
    for (const [baseUrl, ids] of Object.entries(parsed.askedIds)) {
      if (Array.isArray(ids)) {
        askedIds[baseUrl] = ids.filter((id): id is string => typeof id === "string");
      }
    }
  }
  return {
    version: SETUP_STATE_VERSION,
    setupDismissed: parsed.setupDismissed === true,
    askedIds,
  };
}

/** Load the setup state, or defaults when missing/corrupt. Never throws. */
export function loadSetupState(stateFile: string): SetupState {
  try {
    return parseState(JSON.parse(readFileSync(stateFile, "utf8")));
  } catch {
    return defaultState();
  }
}

function saveSetupState(stateFile: string, state: SetupState): boolean {
  try {
    const dir = dirname(stateFile);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${stateFile}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, stateFile);
    return true;
  } catch {
    return false;
  }
}

/** Record that the first-start welcome/setup flow was skipped/dismissed. */
export function markSetupDismissed(stateFile: string): boolean {
  const state = loadSetupState(stateFile);
  if (state.setupDismissed) return true;
  state.setupDismissed = true;
  return saveSetupState(stateFile, state);
}

/** Record that `ids` were offered a load prompt and skipped. Deduped. */
export function recordAskedIds(stateFile: string, baseUrl: string, ids: readonly string[]): boolean {
  if (ids.length === 0) return true;
  const state = loadSetupState(stateFile);
  const existing = state.askedIds[baseUrl] ?? [];
  const merged = [...new Set([...existing, ...ids])];
  if (merged.length === existing.length) return true;
  state.askedIds[baseUrl] = merged;
  return saveSetupState(stateFile, state);
}

/**
 * Drop `askedIds` for a baseUrl that are no longer in the live catalog.
 * Writes only when something actually changed.
 */
export function pruneAskedIds(
  stateFile: string,
  baseUrl: string,
  liveIds: ReadonlySet<string>,
): boolean {
  const state = loadSetupState(stateFile);
  const existing = state.askedIds[baseUrl];
  if (!existing) return true;
  const kept = existing.filter((id) => liveIds.has(id));
  if (kept.length === existing.length) return true;
  if (kept.length === 0) delete state.askedIds[baseUrl];
  else state.askedIds[baseUrl] = kept;
  return saveSetupState(stateFile, state);
}

export type WriteSettingsUrlResult = { ok: true } | { ok: false; error: string };

/**
 * Guarded read-modify-write of `settings.json`: set `<section>.url`,
 * preserving every other key (including the rest of the section). Takes a
 * timestamped backup first and writes atomically. Refuses to touch a
 * malformed file or a non-object section rather than clobbering user
 * configuration. Never throws.
 */
export function writeSettingsSectionUrl(
  agentDir: string,
  section: string,
  url: string,
): WriteSettingsUrlResult {
  const path = join(agentDir, "settings.json");
  let parsed: RawRecord = {};
  if (existsSync(path)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return { ok: false, error: "settings.json is not valid JSON; fix it by hand and retry" };
    }
    if (!isRecord(raw)) {
      return { ok: false, error: "settings.json is not a JSON object; fix it by hand and retry" };
    }
    parsed = raw;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    try {
      copyFileSync(path, `${path}.${stamp}.bak`);
    } catch {
      return { ok: false, error: "could not back up settings.json before writing" };
    }
  }
  const sectionValue = parsed[section];
  if (sectionValue !== undefined && !isRecord(sectionValue)) {
    return { ok: false, error: `the "${section}" section in settings.json is not an object` };
  }
  parsed[section] = { ...(isRecord(sectionValue) ? sectionValue : {}), url };
  if (!existsSync(agentDir)) mkdirSync(agentDir, { recursive: true });
  try {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: `could not write settings.json (${error instanceof Error ? error.message : "unknown error"})`,
    };
  }
}

/** Write the llama-swap section's `url`; see `writeSettingsSectionUrl`. */
export function writeSettingsUrl(agentDir: string, url: string): WriteSettingsUrlResult {
  return writeSettingsSectionUrl(agentDir, "llama-swap", url);
}
