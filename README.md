# pi-local-llm-harbor

Pi harness extension that discovers LLM providers and registers their models in
`/model`, generating each model's `thinkingLevelMap` from server-reported
reasoning efforts. It supports llama-swap, Radiance, and other compatible
providers, and picks up each model's real context size automatically.

It also discovers **Radiance** instances (a separate `kind`, configured with a
`"radiance"` settings section or `RADIANCE_URL`). Radiance discovery is
read-only; missing capabilities are filled from the last-good cache or
discovered via a consent-gated admin load, never during discovery. When
`RADIANCE_API_KEY` or `radiance.apiKey` is configured, the extension sends
it as a bearer credential on discovery and chat requests; it is never logged.
Reported capabilities are mapped; if a cold response omits them, fallbacks and
`reasoning: false` are used.

## Install

From a local clone (development):

```bash
pi install /path/to/pi-local-llm-harbor
```

npm publication is a separate release step; the package name is
`pi-local-llm-harbor` once published.

Requires Node ≥ 22.19 and pi 1.10.0 (the provider API this extension targets).
The extension is plain TypeScript loaded by pi's jiti — no build step. It has
no runtime dependencies.

## How discovery works (first load matters)

On startup, on every pi model refresh, and on `/harbor-refresh`, the
extension fetches `GET {baseUrl}/v1/models` live. Discovery never loads
sleeping models. The last-good catalog is persisted to an extension-owned
sidecar cache (unless `persistCache` is disabled) so it survives outages and
pi restarts.

llama-swap only learns a model's context and reasoning efforts the **first
time it loads it** — it probes the upstream (`llama-server` via `/props`) and
caches the answer. Until then, `/v1/models` reports just the model ID. If no
last-good enriched entry exists, the extension falls back to defaults
(`reasoning: false`, configured context fallback) for that model; a bare live
entry reuses the last-good enriched entry for the same ID when available.
Once loaded once, the metadata is reported even while the model is unloaded.

When the extension detects a brand-new model, it asks once per extension
instance (pi recreates the instance on session replacement) whether to load
it for you — one minimal chat request triggers the load, the
extension re-discovers, then unloads the model again (unless it was already
loaded or is your current model) so the load does not pin GPU/RAM until TTL.
Answering no leaves it untouched, and `promptLoad: false` /
`LLAMA_SWAP_PROMPT_LOAD=0` disables the prompt entirely.

Upstreams that don't autodetect (e.g. Strata) never report effort data,
loaded or not; give those models a `thinkingLevelMap` via `models.json`
`modelOverrides` instead (see below).

## How it works

(See [docs/how-it-works.md](docs/how-it-works.md) for the full picture:
two-phase refresh, first-load enrichment, refresh scenarios.)

```
pi starts
  └─ factory: loadConfig() (env > settings.json > defaults)
       └─ registerProviders(): one-shot GET {baseUrl}/v1/models per instance
            └─ pi.registerProvider(name, { baseUrl: {root}/v1, models, refreshModels })

pi refreshes models (or /model, /harbor-refresh)
  └─ refreshModels: GET /v1/models  (never POSTs)
       └─ each entry → contextWindow + reasoning + thinkingLevelMap

session_start
  └─ re-discover; diff IDs/efforts against the persisted last-good cache
       ├─ metadata changed → approval hold (confirm before switching)
       ├─ new bare IDs → one consent prompt (load → rediscover → unload)
       └─ later refreshes: effort/context changes → notify (no prompt, no reload)
```

Key points:

- **Live first, cached as fallback.** Every refresh fetches
  `GET /v1/models`; each success is snapshotted to a sidecar cache file
  (opt out with `persistCache: false`) so `/model` survives a llama-swap
  outage across pi restarts and new sessions diff against the previous
  session's metadata. A live enriched entry wins. If a live entry for an
  existing ID is bare, the last enriched entry for that ID is retained
  instead of replacing its context/thinking metadata with fallbacks; new
  bare IDs still use the configured fallbacks.
- **Discovery never loads or unloads models.** POSTs are limited to explicit
  consent-gated enrichment, reprobe, unload-command, and model-change flows.
- **One provider per instance.** Re-registering replaces the provider with the
  same ID, so refreshes are idempotent. Hand-maintained `models.json`
  `modelOverrides` apply on top of whatever discovery returns.
- **Pure logic in `src/`**, pi-facing wiring in `extensions/index.ts` and
  `src/register.ts`. No runtime dependencies; Node built-ins + `fetch` only.

## Context sizes

Each model's `contextWindow` is taken from the server, in order:
`context_length` → `context_window` → `meta.llamaswap.n_ctx` → the configured
fallback (default `128000`). A bare live entry reuses the last-good enriched
entry for the same ID when one exists. `/llama-swap-context <modelId>` shows
a model's context; for a model with no reported context it asks first, then loads,
discovers, and unloads so the real size is set in pi.

## Effort mapping

Efforts come from the server, in priority order:
`reasoning.supported_efforts` → `capabilities.effort` (only entries with
`supported: true`) → `meta.llamaswap.reasoning.efforts` →
`reasoning_options[type=effort].values`. Mapping is identity only: a reported
`low` becomes pi's `low`, and so on. Never aliased (`high` is never mapped to
`xhigh`, etc.).

- Unsupported `off` / `minimal` / `low` / `medium` / `high` levels are set to
  `null` in `thinkingLevelMap`, so pi hides them.
- `xhigh` / `max` are opt-in: included only when the server reports them.
- A model with no effort data in either its live or last-good entry gets
  `reasoning: false` and no `thinkingLevelMap` — override them per model if
  needed (below).
- `off` is never mapped to a guessed disabling value; it stays hidden until
  the disabling value is verified live against the upstream.

## Configuration

(See [docs/configuration.md](docs/configuration.md) for the full
reference: instances, precedence rules, `models.json` overrides, and
migration from `@sidshaytay/pi-llama-swap`.)

Config file (`"llama-swap"` section in `~/.pi/agent/settings.json`, or the
directory in `PI_CODING_AGENT_DIR`) plus environment variables; env vars take
precedence over the file, which takes precedence over built-in defaults.
The extension never writes your config files, except the first-start setup
flow, which merges `url` into `settings.json` only after you save it in
the dialog (with a timestamped backup). If no provider is configured
anywhere, the first session shows a welcome menu: choose llama-swap or
Radiance, or skip/close. Successful setups return to the menu with a ✅
tick; `/llama-swap-setup` and `/radiance-setup` re-run individual setups.
The apiKey is never asked for: a key set with `/login <provider>` is
picked up read-only from `auth.json`. If a completed setup still
resolves the dummy default key, the extension reminds you to run
`/login <provider>` (Radiance also mentions `RADIANCE_API_KEY`).

Flat form (single instance):

```json
{
  "llama-swap": {
    "url": "http://localhost:8080",
    "provider": "llama-swap",
    "apiKey": "llama-server",
    "contextWindow": 128000,
    "maxTokens": 32768,
    "exclude": "embedding|tts|...",
    "promptLoad": true,
    "persistCache": true,
    "timeoutMs": 10000,
    "verbose": false
  }
}
```

Multiple instances use an `instances` array instead (env vars do not apply
when `instances` is present):

```json
{
  "llama-swap": {
    "instances": [
      { "url": "http://localhost:8080", "provider": "llama-swap" },
      { "url": "http://gpu-box:8081", "provider": "llama-swap-2", "apiKey": "…" }
    ],
    "contextWindow": 128000,
    "maxTokens": 32768,
    "promptLoad": true
  }
}
```

`url` must be the root URL **without** `/v1` (the extension appends it) and
without a trailing slash (trailing slashes are stripped).

| Setting | File key | Env var | Default |
|---|---|---|---|
| Base URL | `url` | `LLAMA_SWAP_URL` | `http://localhost:8080` |
| Provider ID | `provider` | `LLAMA_SWAP_PROVIDER` | `llama-swap` |
| API key (dummy is fine) | `apiKey` | `LLAMA_SWAP_API_KEY` | `llama-server` |
| Context-window fallback | `contextWindow` | `LLAMA_SWAP_CONTEXT_WINDOW` | `128000` |
| Max-tokens fallback | `maxTokens` | `LLAMA_SWAP_MAX_TOKENS` | `32768` |
| Exclude regex (model IDs to hide) | `exclude` | `LLAMA_SWAP_EXCLUDE` | embedding/TTS/image families |
| Fetch timeout (ms) | `timeoutMs` | `LLAMA_SWAP_TIMEOUT_MS` | `10000` |
| Enrichment load timeout (ms) | `loadTimeoutMs` | `LLAMA_SWAP_LOAD_TIMEOUT_MS` | `300000` |
| Max parallel enrichment loads | `maxParallelLoads` | `LLAMA_SWAP_MAX_PARALLEL_LOADS` | `1` |
| Verbose debug logging | `verbose` | `LLAMA_SWAP_VERBOSE=1` | `false` |
| Ask before loading new models | `promptLoad` | `LLAMA_SWAP_PROMPT_LOAD=0` | `true` |
| Persist last-good catalog between pi starts | `persistCache` | `LLAMA_SWAP_PERSIST_CACHE=0` | `true` |

`persistCache` keeps the last successful discovery in a sidecar cache file.
The legacy cache filename `{agentDir}/pi-better-llama-swap-cache.json` is
retained for compatibility, so `/model` still shows the last known catalog
when llama-swap is unreachable at startup, and the
first refresh of a new session diffs against the previous session's
metadata (changed metadata asks before switching; new bare models prompt
once ever; dropped models are pruned). When a live entry is bare, the last
enriched entry for the same ID is retained for registration and cache
persistence, rather than being overwritten with fallback values.

## Commands

| Command | TL;DR |
|---|---|
| `/harbor-refresh` | Read-only catalog sync for **every** provider: rediscover and re-register; nothing loads. |
| `/llama-swap-load` | Enriches models with *missing* metadata, in a batch you pick. |
| `/llama-swap-reprobe <modelId>` | Forces *one* model to be re-probed when its cached metadata is stale. |
| `/llama-swap-context <modelId>` | Shows (or discovers) one model's context. |
| `/llama-swap-setup` | Re-runs the first-start base URL popup (writes `url` to `settings.json`). |
| `/radiance-setup` | Probes a Radiance base URL and writes it to the `"radiance"` settings section. |
| `/llama-swap-unload [modelId]` | Unload the current llama-swap model, or a named local model, after confirmation. |
| `/radiance-unload [modelId]` | Unload the current Radiance model, or a named local model, after confirmation. |
| `/radiance-load` | Loads bare Radiance models (no capabilities yet) to discover their metadata, then unloads them. |

The extension registers nine commands:

- **`/harbor-refresh`** — Re-discover every configured instance (all provider kinds) with
  `GET /v1/models` and re-register the providers immediately, so `/model`
  reflects the current catalog without restarting pi. Reports how many
  models were found per instance and notifies about effort/context changes
  for known models. Discovery only: nothing is loaded and no new-model
  load prompt is offered.
- **`/llama-swap-load`** — On-demand version of
  the session-start load prompt. It discovers each instance and re-offers
  every model that still reports no usable context or effort data (never
  loaded, or loaded by a non-autodetect upstream), ignoring the
  `promptLoad` setting. You choose which models (load all / choose
  individually / skip), then — for two or more — sequential vs. parallel
  loading. Each chosen model is loaded once, re-discovered, and unloaded
  again (unless it was already loaded or is your current model). If every
  model is already discovered, it just says so. This command takes no
  arguments.
- **`/llama-swap-reprobe <modelId>`** — Force llama-swap to re-probe one
  known model: unload → load → rediscover → unload, then report its new
  efforts and context. The ID is validated by discovery first, so an
  unknown ID is reported and never loaded. Use this after changing a
  model's start command in llama-swap's `config.yaml` (new GGUF,
  `--ctx-size`, chat template), since cached autodetection only refreshes
  on the next load.
- **`/llama-swap-context <modelId>`** — Show one model's context size.
  If the server already reports one, it just reports it. If none is
  reported, it asks for confirmation, then loads the model once,
  re-discovers, and unloads it again (same keep-loaded rules as the load
  prompt) so the real size is set in pi. Unknown IDs are reported, not
  loaded.
- **`/llama-swap-setup`** — Re-run the llama-swap setup input. It asks
  for the llama-swap base URL and writes it into the `"llama-swap"`
  section of `settings.json` (timestamped backup, other keys preserved),
  then re-registers providers. On a completely fresh install, the welcome
  menu offers this setup automatically on `session_start`. The apiKey is
  never asked for — set it with `/login <provider>` instead.
- **`/radiance-setup`** — Probe a Radiance base URL with `GET /v1/models`
  and write it into the `"radiance"` settings section. The fresh-install
  welcome menu also offers this setup; it never loads a model.
  - **`/radiance-load`** — Offers to load bare Radiance models (no
  capabilities reported) via the admin load endpoint, then unloads them.
- **`/llama-swap-unload [modelId]`** and **`/radiance-unload [modelId]`** —
  Ask before unloading the current selected model (when no ID is supplied),
  or a named model from the corresponding local provider. The command never
  targets cloud models. Radiance uses its admin unload route; llama-swap uses
  its model unload route. A failed or timed-out unload is reported rather than
  silently ignored.

When you change models, pi's `model_select` event makes the extension ask
whether to unload the **previous** model only if it belongs to a configured
llama-swap or Radiance provider. Changing from a cloud provider, restoring a
session, or changing to the same model does not prompt. Saying no leaves the
previous model loaded.

## Overriding one model

`models.json` `modelOverrides` under the provider's own section apply on top
of discovery. To alias efforts for a non-autodetect upstream (e.g. Strata),
set both `reasoning: true` and a `thinkingLevelMap` — a map alone does not
re-enable reasoning:

```json
{
  "providers": {
    "llama-swap": {
      "modelOverrides": {
        "Qwen3.8-Flash-Next": {
          "reasoning": true,
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "high",
            "max": "high"
          }
        }
      }
    }
  }
}
```

## Troubleshooting

Full troubleshooting and FAQ (including pinning `capabilities` for
non-autodetect upstreams like Strata):
[docs/troubleshooting.md](docs/troubleshooting.md).

- **No `llama-swap` models in `/model`.** Check the server is up:
  `curl -s http://localhost:8080/v1/models`. Run `/harbor-refresh` after
  restarting it. With `LLAMA_SWAP_VERBOSE=1` the extension logs discovery
  failures to stderr. A down server never blocks pi — the provider just stays
  empty until the next refresh.
- **A model shows the fallback context (128k) and no thinking levels.** With
  no last-good enriched entry, this means it has never been loaded, so
  llama-swap has no metadata for it yet. A bare live response retains any
  cached enriched metadata for the same ID. Run
  `/llama-swap-context <modelId>` (it asks before loading once), or select
  the model and send a prompt — the first load enriches it permanently.
- **`/thinking` offers fewer levels than expected.** That is the server
  reporting only those efforts; the extension never invents levels. If the
  server is wrong (e.g. you pinned `capabilities.reasoning_efforts` in
  llama-swap's `config.yaml`), the next refresh picks it up and notifies.
- **A model still offers no reasoning after loading (Strata etc.).**
  Non-autodetect upstreams never report efforts. Add a `modelOverrides`
  entry under the `llama-swap` provider (see above).
- **`off` does not disable thinking.** By design: no disabling value has
  been verified against llama-server, so `off` is hidden rather than mapped
  to a guess. If you know the correct value for your upstream, set it via
  a `modelOverrides` `thinkingLevelMap`.

## Development

```bash
npm install
npm test        # node:test, no network
npm run typecheck
```

See [docs/development.md](docs/development.md) for testing guidance and
the manual acceptance checklist.

## Documentation

- [How it works](docs/how-it-works.md) — lifecycle, effort extraction,
  first-load enrichment, load prompt, refresh scenarios.
- [Configuration](docs/configuration.md) — config file, env vars,
  instances, `models.json` overrides, migration.
- [Troubleshooting & FAQ](docs/troubleshooting.md) — common problems,
  non-autodetect upstreams (Strata), pinning `capabilities`.
- [Development](docs/development.md) — testing, manual acceptance,
  publishing.
- [Contributing](CONTRIBUTING.md) — ground rules, setup, how to propose
  a change.
- [`AGENTS.md`](AGENTS.md) — engineering standards for contributors.

## Credits

Inspired by [`@sidshaytay/pi-llama-swap`](https://www.npmjs.com/package/@sidshaytay/pi-llama-swap) by Sid Shaytay — the original pi extension that discovers llama-swap models and registers them as a provider. Thanks to Sid for the idea. This project is a separate implementation built around that concept: it keeps the same config/env-var conventions for migration and adds server-reported `thinkingLevelMap` generation, real context sizes, and consent-gated enrichment.
