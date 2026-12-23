# Changelog

All notable changes to this project are documented in this file.

## [Unreleased]

- Persistent last-good cache (on by default; `persistCache` /
  `LLAMA_SWAP_PERSIST_CACHE`). Each successful discovery snapshots the
  raw catalog to `{agentDir}/pi-better-llama-swap-cache.json`, so
  `/model` still lists the last known models when llama-swap is
  unreachable at startup — the warning names the cache age. The first
  refresh of a new session diffs against the snapshot: changed
  metadata holds the cached values until you approve the switch
  (or run `/llama-swap-refresh`), a llama-swap restart (all models
  bare again) gets one notice instead of a load prompt, new bare
  models prompt once ever (skips are remembered), and dropped IDs
  are pruned from the cache.
- First-start setup popup: with no base URL configured anywhere,
  `session_start` asks for one and writes it into `settings.json`
  (timestamped backup, atomic rename). `/llama-swap-setup` re-runs
  it. The apiKey is never asked for — keys set with
  `/login <provider>` are now read read-only from `auth.json` as a
  fallback (literal values only).
- Bare models are queued for the `session_start` load offer on every
  successful refresh, not just when their ID is new — after a
  llama-swap restart the IDs are unchanged but the metadata cache
  is gone again.

## [0.1.2] - 2026-12-22

- Internal: notification wording extracted into a pure, unit-tested module
  (`src/notify.ts`); first-load aborts now report "Discovery aborted"
  instead of the config hint. Committed a lockfile and switched CI to
  `npm ci` for reproducible installs.

## [0.1.1] - 2026-12-22

- Revert the entry rename in 0.1.0 (`extensions/pi-better-llama-swap.ts` →
  `extensions/index.ts`). Pi derives the loaded-resources label from the
  entry path and special-cases `index.ts`, so the renamed entry displayed
  as `pi-better-llama-swap:pi-better-llama-swap.ts`; `index.ts` displays
  cleanly as `pi-better-llama-swap`.

## [0.1.0] - 2026-12-22

Initial release. Inspired by `@sidshaytay/pi-llama-swap` — thanks to Sid
Shaytay for the original idea; this is a separate implementation built
around it.

- Live discovery of llama-swap models via `GET /v1/models` — nothing is
  persisted, and discovery never loads sleeping models.
- Per-model `thinkingLevelMap` generated from server-reported reasoning
  efforts (identity mapping only; unsupported levels hidden).
- Context windows taken from the server
  (`context_length` → `context_window` → `meta.llamaswap.n_ctx` → fallback).
- Consent-gated enrichment: newly detected models can be loaded once to
  discover their context and efforts, then unloaded again. The load
  prompt is two-step — choose which models (all / individually / skip),
  then sequential vs. parallel for batches of two or more — and is
  bounded by a configurable `loadTimeoutMs` (default 5 minutes).
- Enrichment never unloads a model that was already loaded before the
  probe or is pi's currently selected model, and a failed load is
  unloaded best-effort. Load failures are reported with their reason
  (timeout, HTTP status, connection error, or abort).
- When a load succeeds but the server still reports no effort or
  context data (non-autodetect upstream), the extension notifies with a
  hint to pin `capabilities` in llama-swap's `config.yaml` or add a
  `models.json` override.
- Commands: `/llama-swap-refresh`, `/llama-swap-load`,
  `/llama-swap-reprobe <modelId>`, `/llama-swap-context <modelId>`.
- Multiple llama-swap instances via the `instances` config list;
  env-var and `settings.json` configuration with env > file > default
  precedence. Timeout values are validated (positive integers up to
  `2147483647`) so invalid configuration falls back instead of breaking
  discovery or loads.
- Documentation: `docs/how-it-works.md`, `docs/configuration.md`,
  `docs/troubleshooting.md`, `docs/development.md`, and
  `docs/maintainer-review-guide.md`.
