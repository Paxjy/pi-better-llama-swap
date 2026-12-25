# How it works

pi-local-llm-harbor turns LLM providers' live `/v1/models` listings into pi
provider models, with per-model reasoning efforts and context sizes taken
from the server itself. Llama-swap and Radiance use separate parsers. This
page explains the mechanics; for setup see
[configuration.md](configuration.md), for development see
[development.md](development.md).

## Lifecycle

```
pi starts
  └─ factory: loadConfig() (env > settings.json > defaults)
       └─ registerProviders(): one-shot GET {baseUrl}/v1/models per instance
            ├─ success → write last-good snapshot to the sidecar cache
            └─ failure → restore the sidecar cache (if any), else empty list
            └─ pi.registerProvider(name, { baseUrl: {root}/v1, models, refreshModels })

pi refreshes models (or /model, or /harbor-refresh)
  └─ refreshModels: GET /v1/models  (never POSTs)
       └─ each entry → contextWindow + reasoning + thinkingLevelMap

session_start
  ├─ first-start welcome menu, only if no provider is explicitly
  │     configured and setup has not been dismissed
  │     ├─ choose llama-swap, Radiance, coming soon, or skip/close
  │     ├─ successful setup → probe/write → re-register → return to menu
  │     ├─ completed providers show a green ✅ tick
  │     └─ skip/close records dismissal; no model load or unload
  └─ re-discover; diff IDs / effort signatures against the persisted
       snapshot (or the previous refresh when the cache is disabled)
       ├─ metadata mismatch → approval hold (confirm before applying live)
       ├─ all previously-enriched models bare → restart notice (no prompt)
       ├─ new bare IDs → one consent prompt (load → rediscover → unload),
       │     asked once ever per ID (see "askedIds" below)
       └─ later refreshes: effort/context changes → notify (no prompt, no reload)
```

- **Live first, cached as fallback.** Every refresh fetches
  `GET /v1/models`. After each successful discovery the last-good raw
  catalog is persisted to a sidecar file
  (`{agentDir}/pi-better-llama-swap-cache.json`, keyed by `baseUrl`) so
  `/model` survives a llama-swap outage across pi restarts. A live enriched
  entry always wins. If a live entry for an existing ID is bare, the last
  enriched entry for that ID is retained for registration and cache
  persistence; a new bare ID still uses the configured fallbacks. The
  offline phase and the factory fallback restore the snapshot when no
  in-memory catalog exists; it is re-mapped through the same `toPiModels`
  mapping, so `exclude` and fallback changes still apply. Set
  `persistCache: false` / `LLAMA_SWAP_PERSIST_CACHE=0` to opt out of the
  disk cache; last-good metadata is still retained in memory during the
  process. See [Persistent last-good cache](#persistent-last-good-cache).
- **Discovery never loads or unloads models.** llama-swap loads models lazily
  on chat requests, so a discovery POST would defeat lazy loading. POSTs are
  limited to explicit consent-gated enrichment/reprobe flows and the explicit
  local unload commands or model-change confirmation.
- **One provider per instance.** Re-registering replaces the provider with
  the same ID, so refreshes are idempotent. Hand-maintained `models.json`
  `modelOverrides` apply on top of whatever discovery returns.
- **A down server never breaks pi.** Discovery failures return the last
  good catalog (from memory, or from the sidecar cache on a fresh process)
  and notify (throttled); pi starts normally even with an empty provider.

## Radiance instances

An instance with `kind: "radiance"` uses a separate parser (`src/radiance.ts`)
instead of the llama-swap parsers. Discovery is read-only `GET /v1/models`,
but Radiance shares the consent-gated enrichment flow: bare entries queue
for a load offer (`POST /admin/models/{id}/load` → refresh → admin unload),
exactly like llama-swap's chat-probe cycle. The differences are in the
descriptor: no approval hold, no restart detection, and capabilities-only
cache fill. It keeps a last-good disk cache like llama-swap (the
`radianceProviders` section of the same sidecar file, gated by
`persistCache`): a cold response that omits `capabilities` reuses the
cached capabilities for the same ID while keeping the live
`max_model_len`. Reported capabilities are mapped; if a cold response
omits them and no cache entry exists, context/max-token fallbacks and
`reasoning: false` are used without loading the model:

- `GET {baseUrl}/v1/models` sends the configured API key as a bearer credential
  when present; the key is never logged. It maps `max_model_len` to `contextWindow`,
  `capabilities.reasoning_efforts` to `thinkingLevelMap` (identity only;
  `none` maps to pi's `off`, other unreported levels stay hidden), and
  `capabilities.image` to the `image` input modality. Video/audio
  capabilities are not representable in pi's input types and are ignored.
- `maxTokens` falls back to `16384` (the instance's `maxTokens`, or
  `RADIANCE_MAX_TOKENS` / the `radiance` section's `maxTokens`); the
  global llama-swap fallback does not apply.
- Live metadata always applies immediately. A failed refresh serves the
  last good catalog (in-memory, or the persisted snapshot on a fresh
  process) and notifies; successful discoveries update the sidecar cache.
- `/radiance-setup` prompts for a base URL, probes `GET /v1/models`, and
  writes it to the `"radiance"` section of `settings.json`.

The first chat request to a cold Radiance model loads it (`preload:
false`). The extension can also load one on demand — consent-gated, via
`POST /admin/models/{id}/load` — when a newly detected model reports no
capabilities: load → re-discover → admin-unload, so the capabilities it
learned stay available without pinning GPU/RAM. `/radiance-load` re-offers
still-bare models on demand. Explicit
`/radiance-unload` and model-change confirmation can unload one through
`POST {root}/admin/models/{modelId}/unload` (200 or 202), after asking the
user; discovery itself never does so.

## The two-phase refresh

pi-ai always runs `refreshModels` twice per refresh: first with
`allowNetwork: false` to restore cached state (publishing whatever is
returned), then with `allowNetwork: true` for live discovery. Returning `[]`
in the first phase would wipe the factory's initial models, so the
extension serves its last successful discovery there, and only fetches in
the network phase. On a fresh process with no in-memory catalog, the
offline phase restores the persisted sidecar cache instead of returning
empty; the network phase then applies live data on success, retaining
cached enriched entries for any bare live entries (or leaves the restored
catalog in place on failure). The extension never calls
`context.publish` — persistence is the sidecar cache, not pi's store.

## Persistent last-good cache

The legacy cache/state filenames are retained after the package rename so
existing snapshots and setup state remain compatible.

With `persistCache` enabled (the default), every successful discovery
writes a snapshot of the last-good raw catalog plus a timestamp to
`{agentDir}/pi-better-llama-swap-cache.json`, keyed by `baseUrl`, via an
atomic temp-file + rename. The catalog contains live enriched entries and,
for a bare live entry with an enriched entry for the same ID in the last
good snapshot, that cached entry. Thus a bare response cannot erase known
context/effort metadata or replace it with fallback values. New bare IDs
have no enriched cached entry and keep their normal fallbacks. Writes are
best-effort: a failed write never breaks a refresh. Raw entries are stored
(not pi `Model` objects) and re-mapped through `toPiModels` on restore, so
`exclude`, context fallbacks, and `modelOverrides` all still apply.
A successful-but-empty discovery overwrites the snapshot — live wins over
stale. Corrupt JSON, a wrong schema version, or malformed entries are
treated as "no cache", never a crash.

The snapshot does three jobs:

1. **Survive outages.** When llama-swap is unreachable at pi startup,
   `/model` shows the last known catalog, and the warning names how old
   the cache is ("showing the last known catalog from N h ago").
2. **Diff against the last session.** The first successful refresh in a
   process seeds its baseline from the snapshot, so changes made while
   pi was closed — new IDs, dropped IDs, changed metadata — are detected
   and handled (see the four cases in
   [Refresh scenarios](#refresh-scenarios)).
3. **Remember what was already asked.** A separate state file
   (`{agentDir}/pi-better-llama-swap-state.json`) holds the setup/welcome
   dismissal flag and the `askedIds` set: model IDs whose load offer
   the user already skipped. Skipping is recorded once, ever; load
   failures are not — a failed load re-prompts next start.

This is deliberately an extension-owned sidecar, not pi's native
`context.publish({ persist })` store: pi's persisted models must be
full pi-ai `Model` objects, which the pi-free mapping layer avoids.
Migrating to pi-native persistence later is possible without touching
the diffing or prompting logic — all cache I/O is isolated in
[src/cache.ts](../src/cache.ts).

## Effort extraction → `thinkingLevelMap`

Efforts come from the server, in priority order:

1. `reasoning.supported_efforts`
2. `capabilities.effort` — keys whose `supported === true` (the boolean
   `supported` summary key is ignored)
3. `meta.llamaswap.reasoning.efforts`
4. `reasoning_options` with `type: "effort"` → `values`

Mapping is identity only: a reported `low` becomes pi's `low`, and so on.
The extension never invents or aliases efforts (`high` is never mapped to
`xhigh`, etc.); aliasing belongs in `models.json` overrides.

- Unsupported `off` / `minimal` / `low` / `medium` / `high` levels are set
  to `null` in `thinkingLevelMap` — pi 1.10.0 hides only `null` entries;
  omitted base levels fall back to provider defaults and stay offered.
- `xhigh` / `max` are opt-in: included only when the server reports them.
- A model with no effort data in either the live entry or its last-good
  entry gets `reasoning: false` and no map.
- `off` is never mapped to a guessed disabling value. Live probing showed
  `reasoning_effort: "none"` does not disable thinking on llama-server, so
  `off` stays hidden (`null`) unless a disabling value is verified.

## Context sizes

Each model's `contextWindow` is taken from the server, in order:

`context_length` → `context_window` → `meta.llamaswap.n_ctx` → configured
fallback (default `128000`). When the live entry is bare but the last-good
snapshot has an enriched entry for the same ID, the cached context and
thinking map are used instead of the fallback.

`maxTokens` is a fixed fallback (default `32768`); the server reports no
output limit.

## First-load enrichment

llama-swap only learns a model's context and reasoning efforts the **first
time it loads it** — it probes the upstream (`llama-server` via `/props`)
and caches the answer. Until then, `/v1/models` reports just the model ID:

```json
{ "id": "Qwen4-35b-3a", "meta": { "llamaswap": { "type": "model" } }, "status": { "value": "unloaded" } }
```

Once loaded once, the metadata is reported even while unloaded. An enriched
entry looks like:

```json
{
  "id": "Muse-Glimmer-1.5-30B",
  "architecture": { "input_modalities": ["text"], "modality": "text->text", "output_modalities": ["text"] },
  "capabilities": {
    "effort": { "high": { "supported": true }, "low": { "supported": true }, "max": { "supported": false },
                "medium": { "supported": true }, "supported": true, "xhigh": { "supported": true } },
    "function_calling": true,
    "thinking": { "supported": true, "types": { "disabled": { "supported": true }, "enabled": { "supported": true } } }
  },
  "supported_parameters": ["tools", "tool_choice", "reasoning", "reasoning_effort"],
  "context_length": 256000,
  "context_window": 256000,
  "reasoning": { "mandatory": false, "supported_efforts": ["low", "medium", "high", "xhigh"] },
  "reasoning_options": [{ "type": "effort", "values": ["low", "medium", "high", "xhigh"] }],
  "meta": { "llamaswap": { "reasoning": { "efforts": ["low", "medium", "high", "xhigh"], "supported": true },
                           "type": "model", "upstream": "llama-server" }, "n_ctx": 256000 },
  "status": { "value": "loaded" }
}
```

Upstreams not covered by autodetection (e.g. Strata) never report effort
data, loaded or not — for those, use `models.json` `modelOverrides`.

## New-model load prompt

When a refresh detects model IDs not seen in the previous successful
refresh, or models whose entries are still bare (no usable context or
effort metadata — including after a llama-swap restart wipes its
detection cache under unchanged IDs), the extension asks once per model
ID per extension instance on `session_start`
(pi recreates the instance when sessions are replaced). The
prompt is two-step: first *which* models — load all, choose individually
(one confirm per model), or skip all — then, for batches of two or more,
*how* — sequentially (1 at a time) or in parallel. All dialogs in this
flow, including the per-model confirms, auto-dismiss after 120 seconds;
dismissal means skip all, or the configured parallelism default,
respectively. Loading once lets
llama-swap discover the model's context and efforts. Each load issues
one minimal chat completion (`max_tokens: 1`), re-discovers, then
unloads the model via `POST {root}/api/models/unload/{modelId}` so
probing does not pin GPU/RAM until TTL. The unload is skipped when the
model was already loaded before the probe or is pi's currently selected
model — probing must not evict a resident model, and unloading the
active model would just force an immediate reload. If the pre-probe
discovery fails, the probe is skipped instead of guessing whether a
resident model might be evicted. The status line
shows which model is loading while a batch runs, and each outcome
(success, reason-specific load failure, failed unload) is notified.
Parallel loads are opt-in per batch or via `maxParallelLoads` (default
1, clamped to 4) because concurrent loads fight over GPU/RAM and evict
each other in llama-swap. Disable the automatic prompt with
`promptLoad: false` or `LLAMA_SWAP_PROMPT_LOAD=0`.

The same selection flow is available on demand with `/llama-swap-load`:
it re-offers every still-bare model (never loaded,
or loaded by a non-autodetect upstream) regardless of `promptLoad`.

Loads of large models legitimately take minutes, so each probe load is
bounded by `loadTimeoutMs` (default 5 minutes, see
[configuration.md](configuration.md)). On timeout or any other load
failure, the batch does not stop: the model is unloaded best-effort (a
failed load may still have left the upstream starting it), an error is
notified, and the next model is attempted. Prompted IDs are scoped to the
extension instance; pi reloads/rebinds extensions when sessions are
replaced, so a new session gets a fresh prompt set. Within one instance,
an offered model is not re-prompted. A refresh that throws likewise
unloads and continues instead of stranding the batch.

## Changed efforts for a known model

If a known model's effort signature (effort words + `contextWindow`)
changes between refreshes — for example after hand-pinning
`capabilities.reasoning_efforts` in llama-swap's `config.yaml`, which wins
over autodetection — the extension notifies (old → new) and applies the
new set. It never prompts to load or auto-reloads a known model *for
that change*: a cached autodetection only refreshes on the next natural
load. (A known model whose entry is bare — no context/effort metadata —
is a separate case: it is queued for the `session_start` load offer.)

To force a re-probe on demand, use `/llama-swap-reprobe <modelId>`:
unload → load → re-discover → unload. A failed or timed-out load also
gets a best-effort cleanup unload unless the caller aborted. Never
automatic, never in bulk.

## Refresh scenarios

All examples below are **theoretical** — they describe what the extension
does with a given `/v1/models` payload; no model is loaded to produce them.
Discovery itself is always a read-only `GET`. The only loads are the
consent-gated enrichment ones (yes answers, `/llama-swap-load`,
`/llama-swap-context`, `/llama-swap-reprobe`).

What discovery actually compares between refreshes:

- **The set of model IDs** (after the `exclude` filter).
- **Each known model's effort signature**: the sorted list of
  `thinkingLevelMap` levels that map to a string, plus `contextWindow`.
- **Whether the entry is enriched** (usable context/effort metadata),
  compared against the persisted snapshot's enriched set.

Everything else is invisible to change detection: `status`
(`loaded` ↔ `unloaded`), the order efforts are listed in the payload, and
the raw payload shape. With the cache enabled, the first successful
refresh in a process diffs against the persisted snapshot, so changes
since the last pi session are handled (see the four cases in
[Persistent last-good cache](#persistent-last-good-cache)); with no
snapshot at all, that first refresh is a pure baseline with no change
notifications. Bare-model offers run on every successful refresh when
there is no snapshot, and on new bare IDs when there is one — a live
bare entry for a model that was enriched in the cache is "unknown",
not "changed", and does not fire a signature diff; its cached enriched
metadata is still served. Bookkeeping is per
extension instance: pi recreates it on session replacement; the
persistent cache and `askedIds` are the only state that crosses
processes.

| What changed in the listing | Detected as | User-visible effect | Loads anything? |
|---|---|---|---|
| New ID, bare | New model | One batched load prompt on `session_start` (asked once ever per ID) | Only if you say yes |
| New ID, already enriched | New model | Silent — appears in `/model` | Never |
| Known ID, signature changed (enriched in both) | Metadata mismatch | Approval hold: cached metadata served until you confirm the switch on `session_start` (or `/harbor-refresh`) | Never |
| Known ID, signature changed, later refresh | Effort/context change | Notify (old → new), live values applied | Never |
| All previously-enriched IDs bare now, same ID set | Likely llama-swap restart | One restart notice; no load prompt; cached context/efforts retained | Never |
| Known ID, entry bare (others still enriched) | Bare | No prompt on startup; cached metadata retained; `/llama-swap-load` offers it on demand | Only if you say yes |
| Known ID, status only | Nothing | Nothing | Never |
| ID removed | Dropped | Silently gone from `/model` and pruned from the cache | Never |
| Fetch failed / timed out / aborted | Error | Throttled warning; last good catalog kept (memory, then sidecar cache) | Never |
| Valid empty list | Baseline / removal of all | "no models discovered" warning | Never |
| Malformed entries mixed in | Skipped individually | Good entries still register | Never |

### 1. First contact — the baseline

**1.1 Mixed catalog, server up.** First pi start: one `GET /v1/models`
in the factory, then again on `session_start`. With no persisted
snapshot yet, whatever arrives is the baseline for change detection —
no change notifications. Bare models (no usable context or efforts)
are queued for one batched load offer on `session_start`; enriched
ones are not. The successful discovery is written to the sidecar
cache, so the next start diffs against it.

```
GET /v1/models → 5 models
  Muse-Glimmer-1.5-30B   enriched, loaded     low/medium/high/xhigh, 256k
  NemoChonk-Nano-95B       enriched, unloaded   low/high/max, 256k
  Qwen4-35b-3a             bare, unloaded       fallback: reasoning off, 128k
  Qwen3.8-Flash-Next       bare (Strata)        models.json override applies
  NemoChonk-Nano-95B-test  bare (Strata)        fallback
→ /model lists all 5; /thinking on Muse offers exactly low/medium/high/xhigh
```

**1.2 Server down at startup.** Connection refused (or timeout) during
the factory discovery → provider is still registered; pi starts normally.
With a persisted snapshot, `/model` is populated from the cache and the
warning names the cache age; with no snapshot yet, the model list is
empty. On `session_start`, the refresh fails again and a throttled
warning fires. When llama-swap comes back, the next refresh returns the
full catalog; with no snapshot there were no change notifications, but
any bare models in it are offered for enrichment on `session_start`.

**1.3 Valid empty list (or every entry malformed).** A `200` with
`"data": []` — or a payload where every entry is malformed and gets
skipped — is a successful refresh with zero models, not an error. It
still establishes the baseline, and `session_start` warns
"no models discovered". If models appear on a later refresh, they are all
"new" and prompt as usual.

### 2. A new ID pops up

Detection is by ID only — bare-ness, enrichment, and status do not
matter. The prompt fires at most once per ID per extension instance (even a
"no" marks it asked), only from `session_start`, and only when
`promptLoad` is enabled.

**2.1 New ID, bare and unloaded — the classic case.** You add a model to
llama-swap's `config.yaml`; pi has never seen the ID.

```
session_start → GET /v1/models → one extra bare entry:
  { "id": "NewModel-7B", "meta": { "llamaswap": { "type": "model" } },
    "status": { "value": "unloaded" } }
→ prompt: "New model(s) detected: NewModel-7B. Loading once makes
    llama-swap discover each model's context size and reasoning efforts…"
  yes → POST /v1/chat/completions (max_tokens: 1) → /props probed
        → GET /v1/models (now enriched) → re-register
        → POST /api/models/unload/NewModel-7B
    → pi now shows its real context and /thinking levels
  no  → nothing happens; no re-prompt this session. Without a cached
        enriched entry, the model stays in /model with fallback values
        until its first real use enriches it
```

**2.2 New ID, already loaded.** Another client (or a llama-swap preload
hook) loaded the model before pi's next refresh, so the entry is enriched
and `status: loaded`. The prompt still fires — detection does not care.
Answering yes issues a normal one-token chat request (the model is
resident, so no weight load), re-discovers, and **skips the unload**,
because the model was already loaded before the probe.

**2.3 New ID, already enriched but unloaded.** llama-swap preloaded it
once (startup hook) and unloaded it again, caching the metadata. Same
prompt; enrichment re-discovers the same data and unloads afterwards as
usual.

**2.4 x new IDs at once.** Add five models, restart pi: one prompt names
all five. Yes → each is enriched **sequentially** (one load → rediscover
→ unload at a time); a failed load notifies for that model and the rest
still proceed. No → all five are left untouched, none re-asked this
session.

**2.5 New ID from a non-autodetect upstream (Strata).** The load
succeeds, but the entry stays bare forever — Strata never reports
efforts. No error, no retry prompt; the model keeps fallback values and
any `models.json` override. The prompt was still worth it for the
context size only if Strata happens to report one.

**2.6 New ID discovered mid-session.** You run `/model` or
`/harbor-refresh` and a new ID appears: it is registered immediately
with fallbacks, but **no prompt fires** — prompts only run on
`session_start`. It stays pending until the next `session_start`, and if
the ID disappears before then, the pending entry is pruned silently.

**2.7 `promptLoad: false`.** No prompt ever; new IDs appear with
fallbacks and enrich on first real use. (`/llama-swap-context` still
asks on its own — it does not check `promptLoad`.)

**2.8 Enrichment hiccups.** Load failure → error notify, previous
registration untouched, no retry prompt this session. Load succeeded but
the post-probe unload fails → the refreshed catalog is kept and the
model simply stays loaded until llama-swap's TTL unloads it.

### 3. A known ID changes

**3.1 Status flips only.** `loaded` ↔ `unloaded` between refreshes
(e.g. TTL eviction): nothing. Models are registered regardless of
status, and status is not part of the signature.

**3.2 Efforts hand-pinned in `config.yaml`.** You set
`capabilities.reasoning_efforts` for an existing model. llama-swap
serves the pin immediately, so the next refresh sees a signature change
and notifies — no prompt, no load:

```
effort signature changed (low/high/max → low/high)
→ notify: "NemoChonk-Nano-95B updated: efforts high, low, max → high, low;
    context 256000 → 256000"
```

**3.3 Context only.** The signature includes `contextWindow`, so a
context change with identical efforts also notifies (the efforts line
just reads the same on both sides). This is how a reloaded model with a
different `--ctx-size` surfaces — after it has loaded once (see 3.5).

**3.4 Efforts and context both change.** One notification covers both
sides of the diff.

**3.5 Same ID, edited start command — the stale-cache case.** You change
the model's command in `config.yaml` (new GGUF, different `--ctx-size`,
new chat template). **Nothing is detected.** llama-swap only re-probes
`/props` when the model becomes ready, so until the next load the listing
still reports the old context and efforts — the signature is unchanged,
no notification, no prompt. The new values appear after:

- the model's next natural load (first prompt), then a refresh — which
  then surfaces as a signature change (3.3/3.4), or
- `/llama-swap-reprobe <modelId>` — unload → load → rediscover →
  unload, on demand. Never automatic, never in bulk.

Contrast with 3.2: hand-pinned `reasoning_efforts` are served from
config without a load; autodetected values are cached from the last load
and only refresh on the next one.

**3.6 Bare model used naturally.** You said no to the prompt (or
`promptLoad` is off) and simply selected the bare model and chatted.
llama-swap loads it and caches the metadata; the next refresh sees the
fallback signature (`reasoning: false`, 128k) become a real one → change
notification. The ID was already known, so no new-model prompt.

**3.7 Effort order in the payload changes.** `["low","high"]` becomes
`["high","low"]`: no notification — the signature is sorted.

### 4. IDs disappear

**4.1 One model removed from `config.yaml`.** It vanishes from `/model`
on the next refresh, silently — removal is not a notifiable event. If it
was a pending new ID never prompted about, the pending entry is pruned
and no prompt ever fires for it.

**4.2 All models removed.** Valid empty refresh → "no models discovered"
warning (throttled), provider stays registered but empty.

### 5. Failures and edges

**5.1 Server goes down mid-session.** The network phase returns `[]`
and a throttled warning fires, but `state.models` and the ID/signature
bookkeeping are left untouched — so the `allowNetwork: false` phase
keeps serving the last good catalog, and when the server returns there
are no false "new model" or "changed" reports. If the server is down at
`session_start` in a fresh process, the sidecar cache is restored first,
so `/model` still shows the last known catalog (the warning names its
age); `notifyOutcome` warns once per 60s per state change.

**5.2 Timeout or abort.** Same error path as 5.1; aborts are
distinguished internally (`aborted: true`) rather than masquerading as
an empty catalog.

**5.3 Malformed entries mixed in.** An entry with no `id`, a non-object
row, etc. is skipped; the rest of the catalog still registers. One bad
model never sinks the whole list.

**5.4 Excluded model.** A model matching the `exclude` regex is
filtered before any bookkeeping: invisible to registration, new-ID
prompts, and change notifications alike.

**5.5 Two instances, one down.** Each instance has independent state.
The healthy one refreshes, prompts, and notifies normally; the down one
warns and keeps its last good catalog.

**5.6 New pi process.** In-memory bookkeeping resets, but with
`persistCache` on the first successful refresh diffs against the
persisted snapshot instead of being a fresh baseline: new IDs prompt
(once ever, via `askedIds`), metadata mismatches go through the
approval hold, and a llama-swap restart surfaces as the restart
notice. Only the cache-disabled path resets to a pure baseline with
bare models offered again.

### 6. Explicit commands

**6.1 `/harbor-refresh`.** Rediscover + re-register every instance of every kind;
drains pending change notifications; reports counts or errors. Never
prompts for new IDs (see 2.6).

**6.2 `/llama-swap-context <modelId>`.** Enriched → just reports the
context. Bare → confirm, then enrich with the same keep-loaded rules as
the prompt (already-loaded and currently-selected models are not
unloaded afterwards). Unknown ID → error, nothing loaded.

**6.3 `/llama-swap-reprobe <modelId>`.** First validates the ID via
discovery only (never loads an unknown ID), then unload → load →
rediscover → unload and reports the new efforts/context. Unload failure
at the end warns but keeps the refreshed catalog.

**6.4 `/llama-swap-load`.** On-demand version
of the session-start selection flow, regardless of `promptLoad`. One raw
discovery per instance filters to still-bare entries (`isEnrichedEntry`
is false: no usable context/effort metadata), then the same two-step
selection runs — which models (all / individually / skip), then
sequential vs. parallel for two or more. Prompted-ID bookkeeping is not
used, so an on-demand offer does not suppress a later session-start
prompt. If no bare models remain, it just notifies that everything is
already discovered.

**6.5 `/llama-swap-setup` and `/radiance-setup`.** Re-run an individual
provider setup on demand. On a completely fresh install, `session_start`
instead shows the welcome menu when no provider is explicitly configured
(no `LLAMA_SWAP_URL`, `settings.url`, `RADIANCE_URL`, `radiance.url`, or
`instances` — the localhost default does not count) and setup has not
been dismissed. Each setup input writes its URL with a timestamped
backup and atomic rename, then re-registers providers and returns to the
menu. Completed providers show a green ✅ tick; skip/close records a
dismissal. The apiKey is never asked for: `/login <provider>` stores the
key in pi's `auth.json`, which the extension reads read-only as a
fallback. When a completed setup still resolves the dummy default key,
it reminds you to run `/login <provider>` (llama-swap's note adds that
local servers ignore it; Radiance's adds that authenticated servers
reject keyless discovery). Neither setup nor the menu loads or unloads
a model.

**6.6 `/llama-swap-unload [modelId]` and `/radiance-unload [modelId]`.**
With no ID, target `ctx.model`; with an ID, target only that model in the
corresponding local provider. Unknown, cloud, or ambiguous targets are
rejected without a POST. Confirmation is required, and no-UI/dismissed
prompts leave the model loaded. Success and reason-specific failures are
notified. Radiance accepts 200 or 202 (202 means stopping is still in progress).

**6.7 Model changes.** Pi's `model_select` event supplies the new and previous
models. If the previous model resolves to a registered llama-swap or Radiance
model, the extension asks whether to unload it after the switch. Cloud and
unknown providers, session restores, and same-model selections do not prompt.
The unload still requires a separate yes; discovery never unloads anything.

## Module map

| Module | Responsibility |
|---|---|
| `src/types.ts` | Shared types only: raw `/v1/models` shape, resolved config |
| `src/config.ts` | Config file + env loading, validation, precedence |
| `src/discover.ts` | `GET /v1/models`: fetch, timeout, defensive parsing |
| `src/radiance.ts` | Separate Radiance `GET /v1/models` parser and pi mapping (pi-free) |
| `src/providers.ts` | Kind-behavior descriptor table (load offer, hold, network facts, config defaults) — parsers stay separate per kind |
| `src/http.ts` | Shared fetch plumbing (signal+timeout combination, abort/cause classification, `GET /v1/models` envelope transport) |
| `src/guards.ts` | Shared type guards for untrusted JSON (`isRecord`, `uniqueStrings`) |
| `src/thinking.ts` | Shared thinkingLevelMap builder (per-kind `off` disabling-value parameterization) |
| `src/welcome.ts` | Pure first-start welcome menu labels and choice parsing |
| `src/load.ts` | Consent-gated load, provider-specific unload routes, and local-target filtering |
| `src/enrich.ts` | Load/unload sequencing: keep-loaded decision, unload-in-finally (pi-free, injected deps) |
| `src/efforts.ts` | Effort extraction + llama-swap `thinkingLevelMap` construction (pure) |
| `src/finalize.ts` | Shared finalize pipeline (exclude, dedup, mapping, sort) for both kinds |
| `src/models.ts` | llama-swap entry → pi model mapping (pure) |
| `src/setup.ts` | Setup/asked-ids state file + guarded settings URL write |
| `src/notify.ts` | Pure outcome-notice wording |
| `src/cache.ts` | Persistent last-good catalog sidecar, bare-entry metadata merge (pi-free, atomic writes) |
| `src/register.ts` | pi-facing: config → `pi.registerProvider` calls |
| `extensions/index.ts` | Extension entry: factory, commands, `session_start`, `model_select` |
