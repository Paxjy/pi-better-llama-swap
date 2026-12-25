# Test matrix

Scenario/error coverage for the extension, by layer. Status reflects
what was actually verified as of the 0.1.0 squashed release
(2026-12-22, pi 1.10.0):

- ✅ **covered** — automated test or verified live run exists.
- ⚠️ **partial** — logic unit-tested, but the live/UI path is not.
- ❌ **gap** — no test; needs one (unit, isolated-stub, or live).

Layers:

- **Unit** — `npm test` (Node `node:test`, fake `fetch`/stubs, no pi, no network).
- **Isolated** — `scripts/isolated-pi.sh` against `scripts/stub-llama-swap.mjs`
  (real pi, throwaway agent dir, stub server; see `docs/development.md`).
- **Live** — real llama-swap + real pi (manual acceptance in
  `docs/development.md`).

Run `npm test` and `npm run typecheck` before any change. Do not claim
a row is covered on inference.

## A. Configuration

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| A1 | Missing `settings.json` | Unit | Defaults (localhost:8080, fallback 128k/32768) | ✅ | `test/config.test.ts` |
| A2 | Malformed `settings.json` | Unit | Fall back to defaults, no throw | ✅ | `test/config.test.ts` |
| A3 | Flat fields from settings file | Unit | All keys honored | ✅ | `test/config.test.ts` |
| A4 | Env vars override file | Unit | env > file > default | ✅ | `test/config.test.ts` |
| A5 | `instances` present | Unit | Instances define structure; env vars ignored | ✅ | `test/config.test.ts` |
| A6 | `instances` malformed / empty | Unit | Fall back to default instance | ✅ | `test/config.test.ts` |
| A7 | Duplicate provider IDs | Unit | Duplicates dropped, others kept | ✅ | `test/config.test.ts` |
| A8 | `baseUrl` with trailing slash | Unit | Trailing slashes stripped | ✅ | `test/config.test.ts` |
| A9 | `baseUrl` ending in `/v1` | Unit | Rejected → default used | ✅ | `test/config.test.ts` |
| A10 | Invalid `exclude` regex | Unit | Regex ignored, catalog unfiltered | ✅ | `test/config.test.ts` |
| A11 | Invalid numbers / timeouts (fractional, 0, `2^31`, `NaN`, huge) | Unit | Rejected; next precedence level or default used | ✅ | `test/config.test.ts`, `test/discover.test.ts`, `test/load.test.ts` |
| A12 | `maxParallelLoads` clamp | Unit | Clamped 1–4; env > file > default | ✅ | `test/config.test.ts` |
| A13 | `promptLoad` / `verbose` booleans | Unit | Env parsed; file requires boolean | ✅ | `test/config.test.ts` |
| A14 | `PI_CODING_AGENT_DIR` | Unit | Agent dir honored (leading `~` expanded) | ✅ | `test/config.test.ts` |
| A15 | `instances` + `loadTimeoutMs`/`maxParallelLoads` from file only | Unit | File values used; env ignored | ✅ | `test/config.test.ts` |
| A16 | Live pi with multi-instance config | Live | Both providers register independently | ❌ | Isolated harness only supports one instance today; add second stub or live config |
| A17 | Live pi with `PI_CODING_AGENT_DIR` | Live | Settings read from custom dir | ⚠️ | Unit only; `isolated-pi.sh` uses `--agent-dir` instead |
| A18 | `persistCache` precedence | Unit | Env > file > default `true`; invalid env warns; file-only under `instances` | ✅ | `test/config.test.ts` |
| A19 | `apiKey` from `auth.json` | Unit | Read-only literal fallback; `$VAR` / `!command` ignored; corrupt/oauth entries ignored; env/settings win; instances fall back by provider ID | ✅ | `test/config.test.ts` |
| A20 | `explicitlyConfigured` / `hasInstances` | Unit | Env URL, `settings.url`, or `instances` count; localhost default does not | ✅ | `test/config.test.ts` |

## B. Discovery (`GET /v1/models`)

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| B1 | Recorded live fixture | Unit | 5 models parsed; enriched/bare split correct | ✅ | `test/discover.test.ts`, `test/models.test.ts` |
| B2 | HTTP error / network failure | Unit | `error` set, `[]`, no throw | ✅ | `test/discover.test.ts` |
| B3 | Malformed envelope (non-object, missing `data`) | Unit | `error` set, `[]` | ✅ | `test/discover.test.ts` |
| B4 | Malformed entries mixed in | Unit | Bad entries skipped, valid kept | ✅ | `test/discover.test.ts` |
| B5 | Caller abort | Unit | `aborted: true`, distinguished from error | ✅ | `test/discover.test.ts` |
| B6 | Timeout | Unit | Timeout distinguished from caller abort (`aborted: false`), timeout respected | ✅ | `test/http.test.ts`, `test/discover.test.ts` |
| B7 | Invalid timeout values | Unit | Fall back to 10s module default | ✅ | `test/discover.test.ts` |
| B8 | Only GET issued | Unit | No POST from discovery | ✅ | `test/discover.test.ts` |
| B9 | Server returns HTTP 500 (live) | Isolated | Provider stays empty, pi starts, warning throttled | ✅ | Verified: `isolated-pi.sh ui` + `POST /__set-mode {"mode":"http500"}` → refresh error, no crash |
| B10 | Server returns malformed JSON (live) | Isolated | Same as B9 | ✅ | Verified: `POST /__set-mode {"mode":"malformed"}` → JSON parse error surfaced |
| B11 | Slow server (live) | Isolated | Timeout honored, no hang | ✅ | Verified: `POST /__set-mode {"mode":"slow"}` (2.5s > 2s timeout) → abort/timeout error |
| B12 | Duplicate model IDs in payload | Unit | No crash; deterministic handling | ✅ | `test/models.test.ts`: first occurrence wins, single entry |
| B13 | Server down at pi startup | Live | Pi starts, empty provider | ✅ | Acceptance #6 (dead-port URL) |

## Radiance discovery

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| R1 | Live Radiance fixture (resident) | Unit | `max_model_len` → context, efforts → map incl. `off: "none"`, image input | ✅ | `test/radiance.test.ts`, `test/fixtures/radiance-models.json` |
| R2 | Cold entry | Unit | Maps identically to resident; no enrichment needed | ✅ | `test/radiance.test.ts` |
| R3 | Missing efforts / `max_model_len` | Unit | Fallbacks; `reasoning: false`, no map | ✅ | `test/radiance.test.ts` |
| R4 | HTTP error / malformed envelope | Unit | `[]`, no throw | ✅ | `test/radiance.test.ts` |
| R5 | Live `pi --list-models` via `RADIANCE_URL` | Live | `radiance` provider, 262.1K/16.4K, thinking+images | ✅ | Disposable `--agent-dir` + `-e` (development.md #10) |
| R6 | Live refresh changes metadata | Unit | Applies immediately; no hold, no load offers | ✅ | `test/register.test.ts` |
| R7 | Discovery failure | Unit | Last good in-memory catalog served | ✅ | `test/register.test.ts` |
| R8 | `kind: "radiance"` config (flat section, env, instances) | Unit | Separate instance; defaults provider/apiKey/maxTokens 16384 | ✅ | `test/config.test.ts` |
| R9 | Cold response omits capabilities | Live + Unit | Context/max-token fallbacks; reasoning/images disabled; no load to fill them | ✅ | Live cold discovery and `test/radiance.test.ts` fallback case |
| R10 | Authenticated Radiance discovery | Unit + Live | Bearer key is sent on `GET /v1/models`; pi lists the model; no load/unload | ✅ | `test/radiance.test.ts`, `test/register.test.ts`; disposable pi with `RADIANCE_API_KEY` |
| R11 | Radiance last-good cache | Unit | Successful discovery writes `radianceProviders`; failed discovery restores it; `persistCache: false` writes nothing | ✅ | `test/cache.test.ts`, `test/register.test.ts` |
| R12 | Radiance bare-entry fill | Unit | Cold live entry reuses cached capabilities, keeps live `max_model_len`; new bare IDs keep fallbacks | ✅ | `test/cache.test.ts`, `test/register.test.ts` |
| R13 | Radiance cache across pi restarts (live) | Live | Cached catalog survives a Radiance outage at startup | ⚠️ | Unit-covered only; live restart not yet verified |
| R14 | Radiance load offer for bare models | Unit | Bare entries queue; admin-load → refresh → admin-unload; resident/active kept loaded | ✅ | `test/enrich.test.ts`, `test/register.test.ts`; live Radiance load not yet verified |
| R15 | Radiance load offer / `/radiance-load` | Isolated | Bare models re-offered regardless of `promptLoad`; stub admin-load enriches, then admin-unload; no chat probe | ✅ | `scripts/radiance-isolated-test.mjs` (tmux + Radiance-mode stub); `/radiance-load` shares `runLoadCommand` with the offer path |

## C. Effort / context mapping

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| C1 | `reasoning.supported_efforts` | Unit | Highest priority | ✅ | `test/efforts.test.ts` |
| C2 | `capabilities.effort` (supported only) | Unit | `supported === true` only; boolean summary ignored | ✅ | `test/efforts.test.ts` |
| C3 | `meta.llamaswap.reasoning.efforts` | Unit | Third priority; ignored when `supported: false` | ✅ | `test/efforts.test.ts` |
| C4 | `reasoning_options[type=effort].values` | Unit | Fourth priority; non-string values filtered | ✅ | `test/efforts.test.ts` |
| C5 | No effort data at all | Unit | `reasoning: false`, no map | ✅ | `test/efforts.test.ts`, `test/models.test.ts` |
| C6 | `capabilities.thinking.supported` only | Unit | `reasoning: true`, no map | ✅ | `test/models.test.ts` |
| C7 | Identity mapping + null hiding | Unit | `low→"low"` etc.; unsupported base levels `null`; `xhigh`/`max` only if reported | ✅ | `test/efforts.test.ts` |
| C8 | `off` | Unit | Stays `null` even when thinking disableable | ✅ | `test/efforts.test.ts` |
| C9 | Duplicate / unrecognized efforts | Unit | Deduped; unrecognized → no map | ✅ | `test/efforts.test.ts` |
| C10 | Context fallback chain | Unit | `context_length` → `context_window` → `meta.llamaswap.n_ctx` → fallback | ✅ | `test/models.test.ts` |
| C11 | Missing / zero / negative context values | Unit | Fall through to next fallback | ✅ | `test/models.test.ts`: 0, negative, non-numeric all fall through |
| C12 | `input_modalities` with `image` | Unit + Isolated | `input: ["text","image"]` | ✅ | `test/models.test.ts`; `Vision-7B` in `isolated-pi.sh list` |
| C13 | `exclude` regex | Unit | Matching IDs hidden; invalid regex tolerated | ✅ | `test/models.test.ts` |
| C14 | `/thinking` offers exactly reported efforts | Live | Per-model effort sets match server | ✅ | Acceptance #3 |
| C15 | `reasoning_effort` sent is identity value | Live | Server receives exact word | ✅ | Acceptance #4 (probes) |
| C16 | `reasoning_effort: "none"` disables thinking | Live | No disabling value verified → `off` hidden | ✅ | Acceptance #4 (probe: does not disable) |

## D. Load / unload HTTP

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| D1 | Load request shape | Unit | One minimal chat completion (`hi`, `max_tokens: 1`, `stream: false`), bearer auth | ✅ | `test/load.test.ts` |
| D2 | Load HTTP/network failure | Unit | `reason: "http"`/`"network"`, never throws | ✅ | `test/load.test.ts` |
| D3 | Load caller abort | Unit | `reason: "aborted"` | ✅ | `test/load.test.ts` |
| D4 | Load timeout | Unit | `reason: "timeout"`, distinct from abort | ✅ | `test/load.test.ts` |
| D5 | Status boundaries | Unit | 201 ok, 300 failure | ✅ | `test/load.test.ts` |
| D6 | Unload request shape | Unit | `POST /api/models/unload/{encoded id}`, no body | ✅ | `test/load.test.ts` |
| D7 | Unload timeout/abort/http/network | Unit | Same reasoned results | ✅ | `test/load.test.ts` |
| D8 | Invalid timeouts | Unit | Fall back to 60s module default | ✅ | `test/load.test.ts` |
| D9 | Secrets in logs | Unit | `apiKey`/payload never logged | ✅ | `test/load.test.ts` |
| D10 | Slow load exceeds `loadTimeoutMs` (live) | Isolated | Timeout reason notified, batch continues, cleanup unload | ✅ | Verified: `POST /__set-mode {"mode":"slow-load"}` → both timed out after 5s, skipped, cleanup unloads in stub log |
| D11 | Unload during a load (llama-swap cancels it) | Live | Pending chat errors; unload still succeeds | ❌ | Real llama-swap only; stub cannot reproduce scheduler cancel |

## E. Enrichment sequencing

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| E1 | Unloaded model: load → refresh → unload | Unit | Order asserted; metadata kept after unload | ✅ | `test/enrich.test.ts` |
| E2 | Active model | Unit | Pre-check skipped, no unload | ✅ | `test/enrich.test.ts` |
| E3 | Already loaded before probe | Unit | Load, refresh, keep loaded | ✅ | `test/enrich.test.ts` |
| E4 | Pre-check discovery fails | Unit | Probe skipped, `preCheckError` | ✅ | `test/enrich.test.ts` |
| E5 | Pre-check aborted | Unit | `loadFailure: "aborted"` | ✅ | `test/enrich.test.ts` |
| E6 | Load fails | Unit | No refresh; best-effort cleanup unload | ✅ | `test/enrich.test.ts` |
| E7 | Load fails, model already loaded / caller aborted | Unit | No cleanup unload | ✅ | `test/enrich.test.ts` |
| E8 | Refresh throws / errors | Unit | Unload still runs (finally) | ✅ | `test/enrich.test.ts` |
| E9 | Unload fails after success | Unit | Refreshed catalog kept, `unloadFailed` flagged | ✅ | `test/enrich.test.ts` |
| E10 | Load failure reason + HTTP status surfaced | Unit | `EnrichOutcome` carries reason/status | ✅ | `test/enrich.test.ts` |
| E11 | Batch sequential (maxParallel 1) | Unit | Order + progress | ✅ | `test/enrich.test.ts` |
| E12 | Batch parallel bound | Unit | Concurrency ≤ maxParallel, input order preserved | ✅ | `test/enrich.test.ts` |
| E13 | Batch empty / invalid maxParallel | Unit | No calls / sequential | ✅ | `test/enrich.test.ts` |
| E14 | Reprobe: unload → load → refresh → unload | Unit | Initial unload ignored, final always runs | ✅ | `test/enrich.test.ts` |
| E15 | Reprobe load failure | Unit | Cleanup unload unless aborted | ✅ | `test/enrich.test.ts` |
| E16 | Reprobe refresh error/throw | Unit | Final unload still runs | ✅ | `test/enrich.test.ts` |
| E17 | Enrich bare models via `/llama-swap-load` (live) | Isolated | Load all → sequential, stub log shows load/refresh/unload | ✅ | Verified manually with `isolated-pi.sh ui` |
| E18 | Choose individually / skip all (live UI) | Isolated | Per-model confirms; skip leaves all unloaded | ✅ | Verified: confirm Bare-1B only → only it enriched; Skip all → 0 chat attempts |
| E19 | Parallel load of 2+ (live UI) | Isolated | Both load concurrently, order preserved | ✅ | Verified: both chat POSTs precede any refresh/unload in stub log |
| E20 | Dialog dismissed / 120s timeout (live UI) | Isolated | Falls back to skip/default with notice | ⚠️ | Escape dismissal verified (skip + notice); the 120s auto-timeout itself was not waited out |
| E21 | Pre-check failure during enrichment (live) | Isolated | Probe skipped with warning | ✅ | Verified isolated: `http500` → `/llama-swap-load` shows `Error: Discovery failed: HTTP 500` and the stub log has no load/unload POSTs (command-level discovery fails first; the `enrichModel` pre-check itself is unit-covered in `test/enrich.test.ts`) |
| E22 | Still-bare after load (non-autodetect) | Live | Hint to pin `capabilities` / override | ⚠️ | `isEnrichedEntry` unit-tested; notification path (`extensions/index.ts`) has no unit test; live Strata outage blocked prior attempt |

## F. Registration / refresh bookkeeping

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| F1 | Initial discovery registers with `/v1` baseUrl | Unit | 5 fixture models, `openai-completions`, `authHeader` | ✅ | `test/register.test.ts` |
| F2 | Offline phase (`allowNetwork: false`) | Unit | Serves last good catalog, never `[]` | ✅ | `test/register.test.ts` |
| F2b | Network phase fails after a success | Unit | Serves last good catalog (does not wipe `/model`), records `lastError`; command path still reports the error | ✅ | `test/register.test.ts` |
| F3 | New IDs detected | Unit | `pendingOfferIds` recorded after baseline | ✅ | `test/register.test.ts`; isolated: `/__add-bare` then refresh discovers the new model |
| F4 | Effort/context signature change | Unit | `pendingChanges` with old → new | ✅ | `test/register.test.ts` |
| F5 | Discovery failure | Unit | `[]` returned, `lastError` recorded | ✅ | `test/register.test.ts` |
| F6 | `refreshAll` re-registers | Unit | Fresh models registered | ✅ | `test/register.test.ts` |
| F7 | Unknown provider | Unit | Error outcome, no throw | ✅ | `test/register.test.ts` |
| F8 | Server down at startup | Unit | Empty provider registered, no throw | ✅ | `test/register.test.ts` |
| F9 | First refresh is baseline | Unit | No change notifications; bare models queued for the `session_start` offer | ✅ | `test/register.test.ts` (explicit); isolated: fresh `ui` start prompts for the stub's bare models and Load all enriches them |
| F10 | Prompted once per model per instance | Live | No re-prompt within one session | ⚠️ | `promptedIds` logic only in `extensions/index.ts` (no UI test); live gap |
| F11 | `session_start` refresh + notifications | Live | Refresh, drain changes, prompt new IDs | ⚠️ | Partially verified via `/llama-swap-context`; new-ID prompt not live-tested |
| F12 | Multi-instance state independence | Unit | One down instance doesn't affect the other | ✅ | `test/register.test.ts`: 503 on one instance, healthy instance registers and re-registers |

## G. Commands / UI

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| G1 | `/harbor-refresh` | Isolated | Counts notified; effort/context changes drained; no loads | ✅ | Verified with `isolated-pi.sh ui` |
| G2 | `/llama-swap-load` load-all sequential | Isolated | See E17 | ✅ | Verified with `isolated-pi.sh ui` |
| G3 | `/llama-swap-load` when all enriched | Isolated | "all models already discovered" | ✅ | Verified with `isolated-pi.sh ui` after enriching all |
| G5 | `/llama-swap-reprobe <id>` | Live | Cycle + efforts/context reported | ✅ | Acceptance #11; re-verified isolated (stub log: unload → load → refresh → unload) |
| G6 | `/llama-swap-reprobe <unknown>` | Live | Reported, never loaded | ✅ | Acceptance #11; re-verified isolated |
| G7 | `/llama-swap-context <id>` enriched | Live | Context reported, no load | ✅ | Acceptance #12; re-verified isolated ("already discovered") |
| G8 | `/llama-swap-context <id>` bare | Live | Confirm → load → discover → unload | ✅ | Acceptance #12; also verified isolated (context 65536 reported) |
| G9 | `/llama-swap-context <unknown>` | Isolated | Error, nothing loaded | ✅ | Verified: `unknown model "Nope-1B"` |
| G10 | Commands without args / non-UI context | Isolated | Usage error / UI warning, no throw | ⚠️ | No-arg usage errors verified isolated; headless/non-UI path not exercised |
| G11 | `session_shutdown` cleanup | — | No resources held (no timers/watchers) | ✅ | By construction: factory starts nothing; nothing to clean up |
| G12 | `/llama-swap-setup` | Isolated | Popup → save writes `url` into `settings.json` (backup, other keys preserved) and re-registers; skip records dismissal | ✅ | Verified isolated: removed `url` → input dialog → saved stub URL, `.bak` created, other keys intact |
| G13 | First-start welcome menu | Unit + Isolated | Fresh menu offers providers/coming-soon/skip; successful setup returns with green tick; failure/cancel returns without tick | ✅ | `test/welcome.test.ts`; real pi/tmux disposable fresh-agent flow |
| G14 | Welcome skip/close and coming-soon | Isolated | Skip persists dismissal and preserves saved URLs; coming-soon returns to menu | ✅ | Verified with real pi/tmux disposable fresh-agent flow |
| G15 | Local unload target filtering | Unit | Cloud/unknown models and provider/kind mismatches never match; duplicate IDs remain distinguishable | ✅ | `test/load.test.ts` (`localUnloadTargets`) |
| G16 | llama-swap/Radiance unload HTTP routes | Unit | Exact encoded POST paths, bearer auth, no body, 202 success and reasoned failures | ✅ | `test/load.test.ts` (`unloadModel`) |
| G17 | `/llama-swap-unload` and `/radiance-unload` | Live/UI | Current model when no ID; confirmation yes unloads, no/no-UI leaves it loaded | ⚠️ | Isolated llama-swap yes/no and POST verified; Radiance/live unload not verified |
| G18 | `model_select` unload offer | Live/UI | Previous local model prompts; cloud/unknown providers and restores do not | ⚠️ | Isolated local prompt “No” and cloud-to-cloud no-prompt verified; Radiance event not verified |

## I. Persistent cache & setup

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| I1 | Cache write on successful discovery | Unit | Snapshot written keyed by `baseUrl` | ✅ | `test/cache.test.ts`, `test/register.test.ts` |
| I2 | `persistCache: false` | Unit | No cache file written or read | ✅ | `test/register.test.ts` |
| I3 | Cache restore when server is down | Unit + Isolated | `/model` served from snapshot; warning names cache age | ✅ | `test/register.test.ts`; isolated: stub killed → `--list-models` showed cached catalog |
| I4 | Corrupt / wrong-version / malformed cache | Unit | Treated as no cache, no throw | ✅ | `test/cache.test.ts` |
| I5 | Metadata mismatch hold | Unit + Isolated | Cached metadata served until approval; `forceLive` (`/harbor-refresh`, enrichment load) applies live | ✅ | `test/register.test.ts`; `npm run test:cache-lifecycle` phases D/E cover No, Yes, and force-refresh live precedence |
| I6 | Restart detection (all previously-enriched bare, same ID set) | Unit + Isolated | One `pendingRestartNotice`, no load queue (snapshot-enriched IDs never re-queue on later refreshes) | ✅ | `test/register.test.ts`; `npm run test:cache-lifecycle` phase B restarts both processes and checks notice/no prompt |
| I6b | Bare live entry with a previously enriched cached entry | Unit + Isolated | Cached context/thinking retained for registration and persistence; new bare IDs still use fallbacks; no load POSTs | ✅ | `test/register.test.ts`, `test/cache.test.ts`; `npm run test:cache-lifecycle` phases B/C verify real pi registration and cache |
| I7 | First refresh with snapshot queues only new bare IDs | Unit | Previously-seen bare IDs do not re-prompt | ✅ | `test/register.test.ts` |
| I8 | Dropped ID pruned | Unit | Removed from cache snapshot and `askedIds` on next success | ✅ | `test/register.test.ts` |
| I9 | `askedIds` once-ever on skip | Unit + Isolated | Skipped IDs recorded persistently; load failure does not set the flag | ✅ | `test/setup.test.ts`; `npm run test:cache-lifecycle` phase C verifies skip persistence and no re-prompt |
| I10 | Setup state / `writeSettingsSectionUrl` guards | Unit | Malformed `settings.json` refused; only `url` merged; backup + atomic rename; no temp leftovers | ✅ | `test/setup.test.ts` |
| I11 | Mixed live/cached catalog with a new bare ID | Isolated | Unchanged live metadata wins; bare IDs fill from cache; new bare ID uses fallback and skip is persisted | ✅ | `npm run test:cache-lifecycle` phase C |
| I12 | Changed live metadata and approval choices | Isolated | No keeps cached values; Yes or `/harbor-refresh` applies live context/efforts and updates cache | ✅ | `npm run test:cache-lifecycle` phases D/E |

## H. Upstream / live-only quirks

| ID | Scenario / error | Layer | Expected behavior | Status | How to run |
|---|---|---|---|---|---|
| H1 | New bare model appears (session_start prompt) | Live | One-time prompt; yes enriches, no leaves untouched | ❌ | Add model to real llama-swap `config.yaml`, restart pi |
| H2 | Hand-pinned `capabilities.reasoning_efforts` change | Live | Next refresh notifies old → new, no load | ⚠️ | Diff unit-tested; needs real config edit |
| H3 | Stale autodetection after start-command change | Live | No detection until next load or `/llama-swap-reprobe` | ⚠️ | Change `--ctx-size`/GGUF, refresh (no change), then reprobe |
| H4 | Non-autodetect upstream (Strata) | Live | `reasoning: false`; override or pin fixes it | ⚠️ | Blocked previously by upstream outage; retest when available |
| H5 | `models.json` override after refresh | Live | Override wins over discovery | ✅ | Acceptance #5 |
| H6 | Selecting an unloaded model loads it on first prompt | Live | llama-swap loads lazily | ✅ | Acceptance #2 |
| H7 | `LLAMA_SWAP_URL` env switch | Live | Takes effect without code changes | ✅ | Acceptance #7 |
| H8 | Server killed mid-session | Live | No crash; refresh rediscovers on restore | ✅ | Acceptance #6 (dead-port variant) |

## How to work the gaps

1. Unit gaps — B12, C11, and F12 closed; G10 partially (no-arg usage
   verified isolated; headless path still unexercised).
2. Isolated gaps — B9–B11, D10, E18, E19, G3, G9, E21 closed. Remaining:
   E20's 120s auto-timeout (Escape dismissal verified).
3. Live gaps (A16, A17, H1–H4) — real llama-swap only; back up
   `~/.pi/agent/settings.json` and `models.json` first, and prefer a
   spare port/config over the production server.
4. Cache/setup isolated gaps — the automated lifecycle now covers I6,
   I6b, I9, I11, and I12. I3/I5 still need live re-verification on the
   real host (acceptance #15–#20).
