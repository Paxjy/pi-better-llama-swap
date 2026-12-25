# Changelog

All notable changes to this project are documented in this file.

## [0.1.5] - 2026-12-25

- Release the local `pi-local-llm-harbor` rename and update the publishing
  workflow/metadata for the new package and repository names.
- Add confirmed `/llama-swap-unload` and `/radiance-unload` commands and
  previous-local-model unload offers on pi's `model_select` event; cloud
  providers and session restores do not prompt.
- Add setup reminders to configure API keys with `/login <provider>` or the
  provider's environment variable.

- Renamed the local extension/package to `pi-local-llm-harbor` to reflect
  support for multiple LLM providers. Provider IDs, settings keys, and the
  legacy cache/state filenames remain unchanged for compatibility. The
  GitHub repository and npm publication are separate release steps.

- Radiance discovery as a separate `kind`: a `"radiance"` settings
  section (or `RADIANCE_URL` / `kind: "radiance"` instance entries)
  registers a `radiance` provider from `GET /v1/models`, mapping
  `max_model_len`, `capabilities.reasoning_efforts` (incl. `none` →
  `off`), and image input. Radiance shares the consent-gated enrichment
  flow (admin load → refresh → admin unload) and a last-good sidecar
  cache (`radianceProviders` section), but has its own parser and no
  approval hold; missing cold capabilities use fallbacks without
  loading the model. `maxTokens` defaults to 16384. `/radiance-setup`
  probes and persists a base URL.

- First-start welcome menu: with no provider explicitly configured,
  `session_start` offers llama-swap, Radiance, coming-soon, and
  skip/close choices. Successful setups return to the menu with a green
  ✅ tick; cancellation/failure returns without one. Skip/close persists
  dismissal, and no model load or unload is part of the menu.

- Persistent last-good cache (on by default; `persistCache` /
  `LLAMA_SWAP_PERSIST_CACHE`). Each successful discovery snapshots the
  raw catalog to `{agentDir}/pi-better-llama-swap-cache.json`, so
  `/model` still lists the last known models when llama-swap is
  unreachable at startup — the warning names the cache age. The first
  refresh of a new session diffs against the snapshot: changed
  metadata holds the cached values until you approve the switch
  (or run `/harbor-refresh`), a llama-swap restart (all models
  bare again) gets one notice instead of a load prompt, new bare
  models prompt once ever (skips are remembered), and dropped IDs
  are pruned from the cache.
- First-start setup inputs write URLs into `settings.json` with a
  timestamped backup and atomic rename. `/llama-swap-setup` and
  `/radiance-setup` re-run individual setups. The apiKey is never asked
  for — keys set with `/login <provider>` are read read-only from
  `auth.json` as a fallback (literal values only).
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
