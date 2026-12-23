# Troubleshooting & FAQ

Start here when something looks wrong. For the mechanics behind these
answers see [how-it-works.md](how-it-works.md); for configuration see
[configuration.md](configuration.md).

## Troubleshooting

### No `llama-swap` models in `/model`

Check the server is up:

```bash
curl -s http://localhost:8080/v1/models
```

If it responds, run `/llama-swap-refresh`. If the server was down when pi
started, the provider is registered but empty — pi starts normally either
way; the catalog appears on the next refresh. With `LLAMA_SWAP_VERBOSE=1`
the extension logs discovery failures to stderr. Check `LLAMA_SWAP_URL` /
the `url` config if you run llama-swap somewhere other than
`http://localhost:8080`.

### A model shows the fallback context (128k) and no thinking levels

With no last-good enriched entry, it has never been loaded, so
llama-swap has no metadata for it yet — discovery is a read-only `GET` and
never loads models. A bare live response retains the cached enriched entry
for the same ID when one exists. Run `/llama-swap-context <modelId>` (it
asks before loading once), or select the model and send a prompt: the first
load enriches it permanently, and a refresh then shows the real context and
efforts.

### `/thinking` offers fewer levels than expected

That is the server reporting only those efforts — the extension never
invents levels. If the server is wrong (e.g. you pinned
`capabilities.reasoning_efforts` in llama-swap's `config.yaml`), the next
refresh picks it up and notifies the old → new change. If the model has
never loaded, see above.

### A model offers no reasoning even after loading

The upstream does not autodetect. llama-swap fills in unset capability
fields by asking the upstream when the model becomes ready — that covers
llama-server and vLLM today; other engines (e.g. Strata) report no
effort or context metadata, loaded or not. Two fixes, in order of
preference:

**1. Pin `capabilities` in llama-swap's `config.yaml`.** This is the
single source of truth for all clients, takes effect on the next refresh
with no load, and the extension notifies the change:

```yaml
models:
  Qwen3.8-Flash-Next:
    capabilities:
      context: 262144            # the context the upstream actually runs
      reasoning: true
      reasoning_efforts: [low, medium, high]
```

Set fields win over autodetection, field by field. Verify the exact
`reasoning` form against llama-swap's `config-schema.json` (it also
accepts an object form). Strata accepts `none|low|medium|high` per
request; keep `none` out of the pin until you have verified it disables
thinking (see `off` below). Upstreams that load slowly (Strata takes
minutes) also want a generous `healthCheckTimeout` and a `ttl` so the
model stays resident between prompts.

**2. Add a `models.json` `modelOverrides` entry** under the provider's
own section, with both `reasoning: true` and a `thinkingLevelMap` (see
[configuration.md](configuration.md)). This is pi-side only.

Don't use `/llama-swap-reprobe` for this — reprobing refreshes stale
*autodetection*, and a non-autodetect upstream has none to refresh.
When an enrichment load succeeds but the entry still reports no data,
the extension now notifies with this hint instead of staying silent.

### `off` does not disable thinking

By design. No disabling value has been verified against llama-server —
live probing showed `reasoning_effort: "none"` does not stop thinking
there — so `off` is hidden (`null`) rather than mapped to a guess.
Upstreams differ: if you verify a value actually disables thinking for
yours (e.g. `none` on Strata), set it via a `models.json` override's
`thinkingLevelMap`.

### A model disappeared from `/model`

It was removed from llama-swap's config (or matches the `exclude`
pattern). Discovery is live, so it vanishes on the next refresh —
silently, by design.

## FAQ

**Do I need to restart pi after adding a model to llama-swap's config?**
No. `/llama-swap-refresh` (or the next `session_start`) picks it up.
The first refresh of a new pi process queues bare models for the
`session_start` offer (after a llama-swap restart the detection cache
is gone, so known IDs can be bare again); each model is prompted at
most once per extension instance (pi recreates the instance when
sessions are replaced).

**When do efforts and context appear?**
On the model's first load: llama-swap probes the upstream and caches
the answer. Until then a model without a last-good enriched entry shows
fallback values (128k context, no thinking); a bare live response reuses
cached enriched values when available. Answering the load prompt, running
`/llama-swap-context`, or simply using the model all trigger that first
load.

**Does discovery load models?**
No. Discovery is only `GET /v1/models`. The only loads are the
consent-gated enrichment load (prompt / `/llama-swap-load` /
`/llama-swap-context`) and the explicit `/llama-swap-reprobe`.
Enrichment unloads again afterwards, unless the model was already
loaded or is pi's currently selected model.

**Why does the load prompt only appear once?**
At most once per model ID per extension instance, whether you say yes or
no, so a no is not nagged about. A new pi process or extension reload may
ask again.

**Can I turn the load prompt off?**
Yes: `promptLoad: false` in the config file or `LLAMA_SWAP_PROMPT_LOAD=0`.
`/llama-swap-context` and `/llama-swap-reprobe` still confirm explicitly.

**What if llama-swap goes down mid-session?**
Refreshes fail gracefully: a throttled warning, the last good catalog
stays available to the offline phase, and no false "new model" or
"changed" reports appear when the server returns.

**I edited a model's start command (new GGUF, different `--ctx-size`).**
Nothing changes until the model next loads — llama-swap's cached
autodetection is stale in the meantime. Use it once, or force a refresh
of the cache with `/llama-swap-reprobe <modelId>`.

**A new model takes minutes to load during the prompt.**
Enrichment loads are bounded by `loadTimeoutMs` (default 5 minutes) and
run sequentially by default. A load that times out — or fails — is
unloaded best-effort and reported as skipped, and the batch moves on
to the next model instead of blocking the rest. Raise `loadTimeoutMs`
(or `LLAMA_SWAP_LOAD_TIMEOUT_MS`) for very large models on slow storage.
Skipped models are not re-prompted in that extension instance; use them once or run
`/llama-swap-context <modelId>` (or `/llama-swap-load`) to retry.

**Can I load only some of the new models, or load them in parallel?**
Yes. The prompt first asks *which* (all, individually, or skip), then
for two or more *how* — sequentially (default) or in parallel. The
default is `maxParallelLoads` (default 1, clamped to 4; file key or
`LLAMA_SWAP_MAX_PARALLEL_LOADS` in flat config; with `instances`, use the
file key because environment variables are ignored). Parallel loads are
discouraged: concurrent loads fight over GPU/RAM and evict each other in
llama-swap. A status line shows which model is loading while a batch
runs.

**What do the load-failure messages mean?**
`timed out after Xs` — the load exceeded `loadTimeoutMs`; the model
was unloaded best-effort. `(HTTP …)` — llama-swap or the upstream
rejected the probe request; `(connection error)` — the server was
unreachable. In all cases the batch continues with the next model,
and a failed cleanup unload gets its own warning
(`may still be loaded — unload failed`).

**I missed the prompt / set `promptLoad` to false. How do I discover a bare model?**
Run `/llama-swap-load`: it re-offers every model
that still reports no context/efforts, using the same selection flow,
regardless of `promptLoad`.
