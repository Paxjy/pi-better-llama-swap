# Configuration

The extension is configured from a `"llama-swap"` section in pi's
`settings.json` plus environment variables. Precedence is
**environment variable > config file > built-in default**. The extension
never writes your config files, with one narrow exception: the
first-start setup popup (see below) merges `url` into the
`"llama-swap"` section of `settings.json` after you explicitly save it
in the dialog — with a timestamped backup and an atomic rename. It
never asks for or writes an apiKey.

The agent directory defaults to `~/.pi/agent`; set
`PI_CODING_AGENT_DIR` (or `--agent-dir`) to relocate it. The setting is
read at startup, not cached.

## Single instance (flat form)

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
    "loadTimeoutMs": 300000,
    "maxParallelLoads": 1,
    "verbose": false
  }
}
```

## Multiple instances

When an `instances` array is present it defines the structure and every
environment variable in the settings table below is ignored (there is no
`LLAMA_SWAP_INSTANCES`). Use the corresponding file keys in that mode.
Each entry registers its own provider; provider IDs must be unique —
duplicates are rejected without sinking the other instances.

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

Per-instance fields: `url` (required), `provider` (default
`llama-swap`), `apiKey` (default `llama-server`, falling back to a
read-only `auth.json` entry for that provider ID when omitted). Global
file settings (`contextWindow`, `maxTokens`, `exclude`, `promptLoad`,
`persistCache`, `timeoutMs`, `loadTimeoutMs`, `maxParallelLoads`,
`verbose`) still apply; environment variables do not overlay them —
including `LLAMA_SWAP_PERSIST_CACHE`, which reads the file only in
this mode.

## Settings reference

`url` must be the root URL **without** `/v1` (the extension appends it)
and without a trailing slash (trailing slashes are stripped). A URL that
already ends in `/v1`, is not a valid `http(s)` URL, or is empty is
rejected and the next configured value is used instead (env, then file,
then default) — the extension never guesses.

| Setting | File key | Env var (flat config only) | Default |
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

Timeout values (`timeoutMs` / `fetchTimeoutMs`, `loadTimeoutMs`, and their
environment variables) must be positive integers no greater than
`2147483647`. Invalid values are ignored, so the next configured value or
the default is used. Direct discovery/load calls also fall back to their
module default when given an invalid timeout.

Notes:

- `apiKey` precedence: `LLAMA_SWAP_API_KEY` > `settings.apiKey` >
  read-only literal entry from pi's `auth.json` for the provider >
  dummy default `llama-server`. The `auth.json` read is defensive and
  literal-only: `$VAR` / `${VAR}` / `!command` reference values are
  pi's to resolve for chat traffic and are ignored by the extension's
  load/unload requests. It is never logged, and the extension never
  writes it — set a real key with `/login <provider>` instead.
- `persistCache` writes the last successful discovery to
  `{agentDir}/pi-better-llama-swap-cache.json` (keyed by `baseUrl`)
  and a small state file (`pi-better-llama-swap-state.json`) holding
  the setup-dismissal flag and already-asked load prompts. On a fresh
  pi start with no in-memory catalog, `/model` is populated from the
  cache and the first live refresh diffs against it (see
  [how-it-works.md](how-it-works.md#persistent-last-good-cache)). If a
  live entry is bare, the last enriched entry for the same ID is retained
  for registration and persistence instead of being replaced by fallback
  values. Set `persistCache` to `false` (or
  `LLAMA_SWAP_PERSIST_CACHE=0`) to disable only the disk cache; last-good
  metadata is still retained in memory during the process. Neither file
  contains secrets.
- `contextWindow` is only a fallback — a model that reports
  `context_length` / `context_window` / `meta.llamaswap.n_ctx` always
  uses the server's value. If the live entry is bare, a last-good enriched
  entry for the same ID supplies the cached context/thinking values. A new
  bare ID uses `contextWindow`; `maxTokens` is a fixed fallback.
- `exclude` is matched case-insensitively against model IDs. The default
  covers embedding, TTS, image-diffusion, and ASR families
  (`image|diffusion|sdxl|flux|krea|lowvram|tts|embedding|embed|whisper|asr|bge|nomic|mxbai|e5|clip`).
  An invalid regex is ignored and the next configured value (or the
  default) is used.
- `verbose` writes non-secret diagnostics (discovery failures, load
  outcomes) to stderr. Enable with `LLAMA_SWAP_VERBOSE=1` when debugging.
- `promptLoad` controls the new-model load prompt on `session_start`.
  `/llama-swap-context` and `/llama-swap-reprobe` always ask/confirm
  explicitly regardless of this setting.
- `loadTimeoutMs` bounds one enrichment load (the minimal chat request
  that makes llama-swap start a model). Large models legitimately take
  minutes; on expiry the probe is treated as failed, the model is
  unloaded best-effort, and the batch moves on to the next model. Raise
  it for very large models on slow storage, lower it to fail fast.
- `maxParallelLoads` sets the default number of enrichment loads run
  concurrently (clamped to 1–4). Parallel loads fight over GPU/RAM and
  evict each other in llama-swap, so the default is 1 (sequential).
  The load prompt always offers a sequential/parallel choice for batches
  of two or more; the configured value is the default there and is used
  when the dialog is dismissed. With an `instances` config, set the file
  key `maxParallelLoads`; environment variables are ignored in that mode.

## First-start setup

When no base URL is configured anywhere — no `LLAMA_SWAP_URL`, no
`settings.url`, no `instances` (the built-in `localhost:8080` default
does not count) — the first `session_start` shows one input asking for
the base URL. Saving writes `url` into the `"llama-swap"` section of
`settings.json` (timestamped backup first, atomic rename, all other
keys preserved) and re-registers providers from the fresh config.
Skipping or dismissing records a dismissal so the popup does not
reappear at later starts. `/llama-swap-setup` re-runs the popup on
demand; it is skipped entirely when an `instances` list is configured.

The apiKey is never part of this flow. Local llama-swap instances
ignore authentication, so a dummy key works; if your instance does
require one, run `/login <provider>` (e.g. `/login llama-swap`) and
the extension picks the key up read-only from `auth.json` — see the
`apiKey` note above. The popup hints at this when no key is
resolvable anywhere.

## Overriding one model

`models.json` `modelOverrides` under the provider's own section apply on
top of discovery (pi reapplies them after every refresh). Use them to
alias efforts for upstreams that report none (e.g. Strata). Prefer
pinning `capabilities` in llama-swap's own `config.yaml` when possible
(it is the single source of truth for all clients) — see
[troubleshooting.md](troubleshooting.md). Set both `reasoning: true` and
a `thinkingLevelMap` — a map alone does not re-enable reasoning:

```json
{
  "providers": {
    "llama-swap": {
      "modelOverrides": {
        "Qwen3.8-Flash-Next": {
          "reasoning": true,
          "thinkingLevelMap": {
            "off": "none",
            "minimal": "none",
            "low": "low",
            "medium": "medium",
            "high": "xhigh",
            "xhigh": "xhigh",
            "max": "xhigh"
          }
        }
      }
    }
  }
}
```

Overrides are scoped to the provider ID they are written under — an
entry under a different provider (e.g. `llama.cpp`) does not apply to
`llama-swap`.

## Migrating from `@sidshaytay/pi-llama-swap`

This extension keeps the same config location and env var names, so
existing `settings.json` / environment configuration carries over
unchanged. It differs in that it generates `thinkingLevelMap` from
server-reported efforts and fetches real context sizes instead of
guessing `reasoning` from model IDs. Remove the old package once this
one is verified in your setup:

```bash
pi remove npm:@sidshaytay/pi-llama-swap
# then /reload in pi
```

Back up `~/.pi/agent/settings.json` and `models.json` first, and move
any hand-maintained `thinkingLevelMap` overrides under the `llama-swap`
provider ID in `models.json`.
