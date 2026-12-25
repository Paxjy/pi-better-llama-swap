# pi-local-llm-harbor — Agent Instructions

Pi harness extension that discovers LLM providers (`GET {baseUrl}/v1/models`)
and registers their models in pi's `/model`, generating each model's
`thinkingLevelMap` from the effort data the server reports — so `/thinking`
only ever offers valid reasoning efforts. Llama-swap and Radiance are supported
as separate provider kinds.

**Read [`docs/how-it-works.md`](docs/how-it-works.md) first** — it explains the lifecycle,
live API samples, mapping rules, and refresh scenarios. Acceptance criteria live in
[`docs/development.md`](docs/development.md). This file is the engineering standard for
*how* to build it well. Where they conflict, stop and ask — do not silently diverge.

**Scope of this file:** general maintainer standards that hold on any host. Host-specific
facts — a particular machine's llama-swap URL, model IDs, observed payloads, upstream quirks —
belong in `docs/`, never here. Version-sensitive API facts are marked with the version
they were verified against; re-verify them against the installed pi/llama-swap before
relying on them.

## Design principles

- **Transparent.** Tell the user what the extension is doing, before,
  during, and after: dialog text states the consequences (time, GPU/RAM,
  unload), a status line shows what is loading, outcomes are notified
  (including unload failures and still-bare entries), and
  `LLAMA_SWAP_VERBOSE=1` logs the full story. Never fail silently.
- **Ask before it costs.** Anything that may take minutes or disrupt
  behavior (loading, unloading, reprobing) requires explicit consent
  first. Read-only, simple work (discovery `GET`s, status checks) does
  not.
- **User choice, with customization.** The user chooses *what* happens
  (which models to load, sequential vs. parallel, timeouts) and can
  tune the defaults in config/env. Defaults and shortcuts are
  acceptable, but the user must be notified when one is used in their
  place.
- **Safe defaults.** Sequential enrichment, conservative timeouts, and
  no invented data are the defaults; parallelism and other riskier
  behavior are opt-in and warned about.

## Repo layout (target)

```
.
├── AGENTS.md          # this file
├── README.md          # user-facing front door: install, commands, troubleshooting
├── CONTRIBUTING.md    # contributor front door: ground rules, setup, PR flow
├── CHANGELOG.md       # release history (from the first release)
├── docs/
│   ├── how-it-works.md    # lifecycle, effort/context mapping, refresh scenarios
│   ├── maintainer-review-guide.md # complete code flow and file map for reviews
│   ├── configuration.md   # config file, env vars, instances, modelOverrides
│   ├── troubleshooting.md # troubleshooting + FAQ, incl. capabilities pinning
│   ├── test-matrix.md     # scenario/error test matrix and coverage gaps
│   └── development.md     # testing, manual acceptance, publishing
├── package.json       # pi package manifest (see "Packaging" below)
├── extensions/
│   └── index.ts       # extension entry: factory, registration, commands (thin wiring)
├── src/
│   ├── types.ts       # shared types only: raw /v1/models shape, resolved config
│   ├── config.ts      # config file + env loading, validation, precedence
│   ├── discover.ts    # GET /v1/models: fetch, timeout, defensive parsing (llama-swap)
│   ├── radiance.ts    # Radiance kind: separate GET /v1/models parser + pi mapping; missing capabilities use fallbacks
│   ├── load.ts        # consent-gated load/unload, provider routes, local-target filtering
│   ├── enrich.ts      # load/unload sequencing (keep-loaded decision; pi-free, injected deps)
│   ├── efforts.ts     # effort extraction + thinkingLevelMap construction (pure)
│   ├── models.ts      # llama-swap entry → pi-ai Model mapping (pure)
│   ├── notify.ts      # outcome-notice wording (first-load hint vs. raw error, pure)
│   ├── cache.ts       # persistent last-good catalog sidecar (pi-free, atomic writes)
│   ├── setup.ts       # setup/asked-ids state file + guarded settings.json url write
│   ├── welcome.ts     # pure first-start welcome menu labels and choice parsing
│   └── register.ts    # pi-facing: ResolvedConfig → pi.registerProvider calls
├── scripts/           # disposable isolated pi + stub llama-swap harness (not published)
│   ├── isolated-pi.sh     # list / ui / cleanup against a throwaway agent dir
│   ├── stub-llama-swap.mjs # fake /v1/models + load/unload with bare→enriched transitions
│   ├── cache-lifecycle-test.mjs # automated cache/restart/live-priority scenario
│   └── cache-lifecycle-harness.mjs # pi/tmux process helpers for that scenario
├── test/
│   ├── config.test.ts
│   ├── discover.test.ts
│   ├── load.test.ts
│   ├── enrich.test.ts
│   ├── efforts.test.ts
│   ├── models.test.ts
│   ├── notify.test.ts
│   ├── radiance.test.ts
│   ├── cache.test.ts
│   ├── setup.test.ts
│   ├── welcome.test.ts
│   ├── register.test.ts
│   └── fixtures/      # recorded real /v1/models payloads (see "Testing")
└── .gitignore
```

Keep `src/` pure and pi-free where possible (no `ExtensionAPI` imports in `types.ts`,
`config.ts`, `discover.ts`, `efforts.ts`, `models.ts`, `notify.ts`, `cache.ts`,
`setup.ts`, `welcome.ts`) so the logic is unit-testable without pi.
Only `extensions/index.ts` and `src/register.ts` may import pi types.
`src/radiance.ts` is pi-free too: Radiance is a separate `kind` with its
own parser/mapping, never by extending the llama-swap parsers.

### Adding new files

**Yes — maintainers may create new files when necessary.** The layout above is the target
structure, not a closed set. A new file is justified when it carries one clear responsibility
that does not fit an existing module (e.g. a new pure concern deserves its own `src/` module
and its own `test/` file). When adding one, all of the following apply:

- Place it in the right layer: pure logic in `src/`, pi-facing wiring in `register.ts` or
  `extensions/index.ts`, tests in `test/` mirroring the module name. No loose helper files in
  the repo root (docs and manifests only).
- Keep the purity rules: new `src/` modules stay pi-free unless they are explicitly the
  pi-facing layer.
- Update the layout diagram in this file in the same commit.
- Add tests for new pure logic (fixtures where applicable); new pi-facing code gets at least
  a manual verification entry in `docs/development.md`'s acceptance criteria.
- Do not add files that duplicate an existing module's job. If a module grows past ~300 lines
  or starts mixing concerns, split it instead of bolting features onto it.

## Workflow: commits, pushes, PRs, issues

- **Never commit, push, open a PR, or open an issue unless specifically told to.**
  An agent may *ask* or *suggest* doing any of these (and may prepare the change
  locally, uncommitted), but must not do it alone — even if a previous task in the
  same session committed. Each action needs its own explicit instruction.
- This applies to `git commit`, `git push`, and any GitHub CLI/API call
  (`gh pr create`, `gh issue create`, etc.). When in doubt, ask first.

## Hard constraints (non-negotiable)

- **Never crash pi.** A down, slow, or malformed llama-swap must not break startup. `refreshModels`
  catches all errors, returns `[]`, and notifies via `ctx.ui` (if available). Discovery is
  best-effort; pi must start with an empty provider.
- **Persist only the last-good snapshot, never a live catalog.** Discovery stays live:
  every network refresh fetches `GET /v1/models`. The one exception is the opt-out
  (`persistCache`, default on) sidecar cache in `src/cache.ts` — raw validated entries
  plus a timestamp, written atomically after each successful discovery and re-mapped
  through `toPiModels` on restore, so `exclude`/fallbacks still apply. Never call
  `context.publish({ persist })` (pi's store needs full pi-ai `Model` objects; migration
  there is a future decision, not a current one). Hand-maintained `models.json`
  `modelOverrides` must keep applying on top of refresh — do not fight them.
- **Discovery must not load or unload models.** Only `GET /v1/models` in `refreshModels`
  and the factory. POSTs are confined to explicit consent-gated flows: the enrichment
  load and its cleanup unload (see "New-model load prompt" below), the explicit local
  unload commands, and the `model_select` unload confirmation. Never issue one during
  discovery. Include models regardless of `status.value`
  (`loaded`/`unloaded`) — pi hides unloaded models only when auth is missing, not because of
  status.
- **Never invent reasoning efforts.** Map only effort words the server reports. For pi 1.10.0,
  set unsupported `off`/`minimal`/`low`/`medium`/`high` entries to `null` in
  `thinkingLevelMap` so pi hides them; omitted `xhigh`/`max` entries are not offered. Never
  alias `high → xhigh`, `medium → high`, etc. — aliasing belongs in `models.json` overrides
  (see `docs/configuration.md` for a worked example), not in this code.
- **Never hardcode model IDs, context sizes, or effort sets.** Everything comes from the live
  payload or config. No model-specific branches; upstream differences are handled by
  "no effort data → `reasoning: false`, no map" plus user overrides.
- **No secrets in code or logs.** `apiKey` comes from env/config, or read-only from pi's
  `auth.json` (set via `/login`), defaulting to a dummy local value. Never log the key,
  full request payloads, or prompt content. Never write user config files from the extension
  — the single carve-out is `src/setup.ts:writeSettingsUrl`, which only merges `url` into
  the `"llama-swap"` section of `settings.json` from the user-initiated setup popup
  (timestamped backup + atomic rename, refuses malformed files). Never write `auth.json`:
  extensions have no credential API, and direct writes race pi's file lock.
- **No shelling out, no `eval`, no dynamic code execution.** Extensions run with the user's full
  OS permissions. Node built-ins + global `fetch` only.
- **No background work in the factory.** Do not start timers, watchers, or sockets in the
  extension factory. Defer session-scoped resources to `session_start`; clean them up in
  `session_shutdown` (idempotent). Today there are none, so no `session_shutdown` handler
  exists — do not add one until session-scoped resources do.
- **Commands only, no keyboard shortcuts.** Register slash commands, not `registerShortcut`
  bindings. Shortcut delivery depends on the terminal's kitty protocol and cannot be verified
  via tmux (the `ctrl+shift+e` binding was removed for this reason). A shortcut may return
  only if it is verified live in a real terminal.
- **Always pass the signal.** `refreshModels` receives `context.signal` — pass it to `fetch`
  (combined with a configurable timeout, e.g. `AbortSignal.any([signal, AbortSignal.timeout(ms)])`).
  Honor aborts; never swallow `AbortError` into a fake empty result without distinguishing it.
- **No runtime dependencies.** Host-provided packages (`@earendil-works/*`, `typebox`) must not
  appear in `dependencies`. If a dependency becomes unavoidable, justify it in the PR/commit
  message and keep it in `dependencies` (not `devDependencies`) so `pi install` picks it up.

## Architecture & code standards

- **Strict TypeScript.** `strict: true` in `tsconfig.json`; no `any` — use `unknown` plus type
  guards for all untrusted JSON. Prefer `readonly` arrays/objects for parsed data.
- **Defensive parsing.** Validate the `/v1/models` envelope and each entry independently; skip
  malformed entries and continue. One bad model must never sink the whole catalog. Unknown
  fields are ignored, never assumed.
- **Config precedence: env var > config file > built-in default.** One `loadConfig()` that
  resolves, validates, and normalizes everything (strip trailing `/` from `baseUrl`; reject a
  baseUrl that already ends in `/v1` — the code appends it; warn, don't silently guess).
  Keep env var names and the settings-file key compatible with the existing
  `@sidshaytay/pi-llama-swap` convention (`LLAMA_SWAP_URL`, `LLAMA_SWAP_PROVIDER`,
  `LLAMA_SWAP_API_KEY`, `LLAMA_SWAP_CONTEXT_WINDOW`, `LLAMA_SWAP_MAX_TOKENS`, `LLAMA_SWAP_EXCLUDE`)
  so users can migrate without relearning configuration.
- **One provider per instance.** Config is a list of instances (each: `baseUrl`, provider name);
  single-instance is just a list of one. Registering the same provider ID twice replaces it —
  re-registration on refresh must be idempotent.
- **Deterministic ordering.** Sort discovered models by `id` (or preserve server order if it is
  stable — pick one, document it). `/model` should not reshuffle between refreshes. Duplicate
  model IDs in one payload: keep the first occurrence only.
- **Effort extraction priority** (see `docs/how-it-works.md`): `reasoning.supported_efforts` →
  `capabilities.effort` (only `supported === true`, ignore the boolean summary key) →
  `meta.llamaswap.reasoning.efforts` → `reasoning_options[type=effort].values`.
- **Effort mapping invariants:**
  - Identity only: pi level `low` → provider `"low"`, etc. `xhigh`/`max` are opt-in — include
    them only when the server reports them.
  - `reasoning: true` iff the effort set yields at least one pi level (i.e. a
    `thinkingLevelMap` is built) or `capabilities.thinking.supported`; else
    `reasoning: false` and no `thinkingLevelMap`. Effort words with no pi level
    (e.g. only `"auto"`) do not turn reasoning on.
  - Mapping `off` to a disabling value is allowed only when `capabilities.thinking.types.disabled.supported`
    is true — and only after verifying live what disables thinking for llama-server
    (candidate: `"none"`). If unverified, set `off: null` rather than guess a disabling value.
  - `thinkingFormat` / `compat.supportsReasoningEffort`: start from plain
    `thinkingLevelMap`-only behavior (proven by the existing hand-maintained setup) and only
    add `compat` flags after a live request confirms what the server accepts.
- **Logging:** user-visible problems via `ctx.ui.notify` (throttled — not on every refresh);
  debug output only behind a verbose flag (e.g. `LLAMA_SWAP_VERBOSE=1`). Never use `console.log`
  for secrets or full payloads.
- **Small, named functions.** One function per mapping concern (`extractEfforts`,
  `buildThinkingLevelMap`, `toPiModel`, `parseModelsPayload`). Avoid clever one-liners that
  hide fallbacks — the `??` chains for `context_length ?? context_window ?? meta.llamaswap.n_ctx ?? fallback`
  should read as explicit, ordered fallbacks.

## Testing

- **Unit tests with Node's built-in `node:test`** — no test framework dependency. Run via
  `npm test` (`node --experimental-strip-types --test test/*.test.ts`, Node ≥ 22.19); keep test files
  free of pi imports. `npm run typecheck` needs `npm install` first (TypeScript is a
  devDependency); to resolve the host-provided `@earendil-works/*` types locally, install them
  with `--no-save` at the installed pi version — never add them to `package.json`.
- **Fixtures are ground truth.** Record real `GET /v1/models` responses into `test/fixtures/`
  (capture via `curl -s {baseUrl}/v1/models` against a live instance) and test against them.
  Cover at minimum: all four effort sources, `capabilities.effort` with `supported: false`
  entries, models with **no** effort data (non-autodetect upstreams), `status: loaded` and
  `status: unloaded`, malformed entries,
  missing `context_length`, `input_modalities` with `image`, and the `exclude` regex.
- **No network in unit tests.** Discovery tests inject a fake `fetch`.
- **Manual acceptance** before calling work done: run every check in
  `docs/development.md` § "Manual acceptance" live against the real server
  (`pi --list-models`, `/model`, `/thinking` per model, server-down restart,
  env-var baseUrl switch). Report what was actually verified — do not claim
  acceptance criteria pass on inference.
- **Isolated harness for UI testing.** Use `scripts/isolated-pi.sh` (`list` / `ui` /
  `cleanup`) against a throwaway agent dir and the stub llama-swap — never test the UI
  against the real `~/.pi/agent`. `ui` leaves the environment running; tear it down with
  `cleanup <dir>` (guarded by a marker file and a temp-root check). tmux session names must
  not contain `.` (it is tmux's window separator); the script sanitizes them.
- **Unit tests are not replaced by the sandbox.** The isolated harness complements
  `npm test`, never substitutes for it: the stub only models what it is told, so unit
  tests remain the regression net for parsing, mapping, and sequencing logic.
- **Test matrix discipline.** Flip a status in `docs/test-matrix.md` only after observing
  the behavior (unit, isolated, or live). Live-only rows stay ❌/⚠️ until verified against
  a real llama-swap — never mark coverage on inference.

## Packaging & workflow

- `package.json`: name `pi-local-llm-harbor`, `"type": "module"`, `engines.node >= 22.19`,
  `pi.extensions: ["./extensions/index.ts"]`, `files` limited to `extensions/`, `src/`, `README.md`,
  `LICENSE`. Semver; keep a `CHANGELOG.md` from the first release.
- Before editing user config (`~/.pi/agent/settings.json`, `models.json`), back it up with a
  timestamp suffix. `@sidshaytay/pi-llama-swap` **will be removed** once this extension is ready
  and verified working end-to-end (`pi remove npm:@sidshaytay/pi-llama-swap`, then `/reload`) —
  it must not be uninstalled before that point, since it currently provides the `llama-swap`
  provider. After removal, this extension becomes the sole owner of the `llama-swap` provider ID.
- Commit incrementally (config → discovery → efforts → registration → tests), with messages
  that say *why*, not just *what*. Do not commit secrets, local-only configs, or captured
  payloads containing anything sensitive (local model lists are fine).
- Keep `docs/` as the living spec: if implementation discovers a requirement is wrong or
  incomplete, update the relevant doc in the same commit as the fix, and note the change in
  the commit message.

## First-load enrichment (upstream llama-swap behavior)

Reasoning-effort metadata in `/v1/models` (first shipped in llama-swap v284) is
rendered in the four shapes the extraction priority handles. How it gets there
matters — re-check the upstream changelog/docs when the llama-swap version
changes, as autodetection coverage may grow:

- llama-swap probes the upstream (llama-server via `/props`) the **first time a model
  becomes ready** and caches the result. After that first load, `/v1/models` reports
  context, capabilities, and efforts even while the model is unloaded. A never-loaded
  model reports only `id`, `meta.llamaswap.type`, and `status`.
- Upstreams not covered by autodetection never report effort data, loaded or not.
- Efforts can also be pinned by hand in llama-swap's own `config.yaml`
  (`capabilities.reasoning` / `capabilities.reasoning_efforts`), which feeds
  `meta.llamaswap.reasoning.efforts` without any load. This does not replace
  `models.json` overrides for aliasing cases (identity-only mapping), but it is a
  legitimate alternative for the no-effort-data fallback.

## New-model load prompt (consent-gated)

Because enrichment only happens on first load, a newly detected model often arrives
bare. The extension may offer to load it — but only with explicit user consent:

- **Detection:** `refreshModels` records the set of IDs from the last successful
  refresh in the `registerProviders` closure. New IDs appearing in a *later* refresh
  are "new"; the first-ever refresh is a baseline for change detection and never
  notifies about changes. Bare models (no usable context or effort metadata) are
  queued for the `session_start` load offer on *every* successful refresh,
  including the first — after a llama-swap restart the IDs are unchanged but the
  detection cache is gone, so enriched models are bare again. Prompt at most
  once per model ID per extension instance (pi recreates the instance on session
  replacement), whether or not the user says yes.
- **Load prompting happens only in `session_start` / command handlers** (they have
  `ctx.ui.select`/`confirm`; `refreshModels` does not). The load prompt is two-step
  (see `extensions/index.ts:selectAndEnrich`): first *which* models — load all,
  choose individually (one `confirm` per model), or skip all — then, for two or
  more, *how* — sequential vs parallel. All dialogs, including per-model
  confirms, auto-dismiss after 120s (skip all / configured default, with a
  notice). The batch runs through
  `src/enrich.ts:enrichBatch` with a status line (`ctx.ui.setStatus`) and an
  in-flight guard per instance. Explain that loading once makes llama-swap
  discover the model's context and reasoning efforts (and that the load can
  take a while and pin GPU/RAM until TTL). No → leave everything untouched.
  Parallelism defaults to `maxParallelLoads` (file key / `LLAMA_SWAP_MAX_PARALLEL_LOADS`,
  default 1, clamped 1–4; file-only under `instances`) — concurrent loads fight
  over GPU/RAM and evict each other, so sequential is the safe default.
- **Load mechanism:** llama-swap has no `/load` endpoint; a model loads on demand
  when a chat request reaches it. `src/load.ts:loadModel()` issues one minimal
  `POST {root}/v1/chat/completions` (`messages: [{"role":"user","content":"hi"}]`,
  `max_tokens: 1`, `stream: false`, configured `apiKey`), with the caller's signal
  plus timeout. On success, re-run discovery, re-register, then **unload again**
  via `src/load.ts:unloadModel()` (`POST {root}/api/models/unload/{modelId}`,
  200 = unloaded) so the discovery load does not pin GPU/RAM until TTL — the
  cached metadata persists while unloaded. If the pre-probe discovery fails,
  skip the probe: the loaded state is unknown, so probing could either evict
  a resident model or leave a newly loaded model pinned until TTL. If the
  unload fails, warn but keep the refreshed catalog. On load failure
  (error or `loadTimeoutMs` expiry, default 5 minutes), unload best-effort —
  a failed load may still have left the upstream
  starting the model — notify, and continue with the next model in the
  batch. `loadModel`/`unloadModel` return a reasoned `LoadResult`
  (`timeout` / `aborted` / `http` + status / `network`); `enrichModel`
  surfaces it as an `EnrichOutcome` and callers notify reason-specifically
  (never guess from a bare boolean). A loaded model from a non-autodetect
  upstream still reports no efforts — that is expected, not an error.
- **Opt-out:** `promptLoad` in the config file (default `true`); `LLAMA_SWAP_PROMPT_LOAD=0`
  disables the automatic prompt. `/llama-swap-load`
  re-offers every still-bare model on demand regardless of `promptLoad`,
  using one raw discovery + the engine-independent `isEnrichedEntry`
  usability check (empty metadata and zero context values stay bare).
  `load.ts` is network-only with injectable `fetch` and unit tests in
  `test/load.test.ts` (assert the exact request shapes, abort handling, and
  reasoned failure results).
- **Explicit local unload and model-change confirmation:** `/llama-swap-unload
  [modelId]` and `/radiance-unload [modelId]` unload the current selected model
  when the ID is omitted, or a named model belonging to that provider. Every
  unload asks for confirmation first; omitting the ID never targets a cloud
  model. On `model_select`, the extension offers to unload `previousModel`
  only when it resolves to a registered llama-swap or Radiance model. Changes
  from cloud/unknown providers and session restores do not prompt. Radiance
  uses `POST {root}/admin/models/{modelId}/unload` (200 or 202); llama-swap
  retains `POST {root}/api/models/unload/{modelId}`. Discovery never performs
  either unload.
- **Same ID, changed efforts — approval-gated hold at startup, notify later.**
  The first successful refresh seeds its diffing baseline from the persisted
  cache snapshot, so changes since the last pi session are detected. A
  signature change (sorted effort words + `contextWindow`) for a model
  enriched in both snapshots holds live discovery: `holdLive` serves the
  cached catalog until the user approves in the `session_start` confirm
  (or runs `/llama-swap-refresh` / an enrichment load, which count as
  explicit approval). Signature diffs on later refreshes in a process still
  notify (old → new) and apply. Never auto-reload a known model: a cached
  autodetection only refreshes on the next natural load, and reloading could
  disturb a busy model. A live bare entry is "unknown", not "changed" — no
  signature diff fires for it.
- **Persistent last-good cache; session state is bookkeeping only.** With
  `persistCache` on (default), `src/cache.ts` stores the last successful
  discovery (raw entries + timestamp, keyed by baseUrl) in
  legacy `{agentDir}/pi-better-llama-swap-cache.json` filename, atomically, after every
  successful discovery. The `allowNetwork: false` phase and the factory
  fallback restore it when no in-memory catalog exists, so `/model` survives
  a llama-swap outage across pi restarts; the warning names the cache age.
  Startup diffs against the snapshot drive four cases: (1) metadata
  mismatch → approval hold above; (2) same ID set, every previously-enriched
  model bare → one restart notice, no prompt; (3) new bare IDs → load prompt
  once ever (skipping records a persistent `askedIds` flag in the state
  file; load failures do not); (4) dropped IDs are pruned from the cache on
  the next successful refresh. The only other state held across refreshes
  (in the `registerProviders` closure) is the previous ID set, effort
  signatures, enriched IDs, and prompted IDs, solely to detect
  new/changed models. Prompted IDs are not explicitly cleared by
  `session_start`; pi recreates the extension instance on session
  replacement, which gives the next session a fresh set. The staleness
  that remains lives in *llama-swap's* last-known detection cache,
  which re-probes on every process ready — so the only way to refresh a stale
  entry is a reload cycle. That is exposed only as the explicit
  `/llama-swap-reprobe <modelId>` command: `unloadModel()` → `loadModel()` →
  re-discover → `unloadModel()` again, with a best-effort cleanup unload after
  a failed load unless the caller aborted; then notify the new efforts. Never
  re-probe automatically or in bulk: loading every model on startup would
  defeat lazy loading and could disturb a busy model.
- **First-start setup popup.** When no baseUrl is explicitly configured
  (no `LLAMA_SWAP_URL`, no `settings.url`, no `instances` — the localhost
  default does not count) and the user has not dismissed it, `session_start`
  asks for the base URL via `ctx.ui.input` and writes it into
  `settings.json` via the guarded `writeSettingsUrl` (see the config-write
  carve-out above), then re-registers from a fresh `loadConfig()`.
  `/llama-swap-setup` re-runs it on demand. The apiKey is never asked for:
  the popup hints at `/login llama-swap` instead.

## Pi API decisions (verified against pi 1.10.0 docs/dist; re-verify on pi upgrades)

These resolve ambiguities an implementer would otherwise have to guess. They are
version-sensitive: before relying on one on a different pi version, confirm it
against that version's docs/dist. If live verification contradicts one, update it
here and in `docs/` in the same commit.

- **`baseUrl` includes `/v1` at the pi layer.** `openai-completions` passes `model.baseUrl`
  as the OpenAI SDK `baseURL`, which appends `/chat/completions`; the docs' `refreshModels`
  example registers `http://…/v1`. So `registerProvider` gets `${rootBaseUrl}/v1` and
  discovery fetches `${rootBaseUrl}/v1/models`. Config still stores the root URL *without*
  `/v1` (rejecting one that already has it) — the `/v1` is appended in exactly one place
  per call site.
- **`refreshModels` returns `ProviderChatModelConfig[]`, not full pi-ai `Model` objects.**
  Pi fills `api`, `provider`, and `baseUrl` from the registration. `toPiModel` therefore
  returns a local structural `PiModelConfig` (`id`, `name`, `input`, `cost`, `reasoning`,
  `thinkingLevelMap?`, `contextWindow`, `maxTokens`) — no `Model` import needed in `models.ts`.
- **`RefreshModelsContext`:** `signal` is always present; pi-ai always runs a refresh phase
  with `allowNetwork: false` first (restore cached state) and publishes whatever is returned —
  so return the last successful discovery (`state.models`) in that phase, never `[]`, or the
  factory's initial static models get wiped. On a fresh process with no in-memory catalog,
  restore the persisted sidecar cache first. The following `allowNetwork: true` phase does live
  discovery — but on failure it serves `state.models` too, so a transient outage doesn't
  empty `/model` (the error is still recorded for the warning). Never call
  `context.publish` (persistence is the sidecar cache, not pi's store).
  `force`/`stored`/`credential` are irrelevant for a live catalog.
- **Config file schema** (`"llama-swap"` key in `settings.json`): flat legacy fields
  `url`, `provider`, `apiKey`, `contextWindow`, `maxTokens`, `exclude`,
  `promptLoad`, `persistCache`, plus optional
  `instances: [{ url, provider, apiKey?, kind?, maxTokens? }]`. If `instances` is present it defines the
  structure and env vars do not apply (except `persistCache` reads the file only);
  otherwise env vars overlay the flat fields. Env vars `LLAMA_SWAP_TIMEOUT_MS`,
  `LLAMA_SWAP_LOAD_TIMEOUT_MS`, `LLAMA_SWAP_VERBOSE`, `LLAMA_SWAP_PERSIST_CACHE`,
  and `LLAMA_SWAP_MAX_PARALLEL_LOADS` exist; there is no `LLAMA_SWAP_INSTANCES`.
  Radiance is a separate kind: a `"radiance"` section (`url`, `provider`, `apiKey?`,
  `maxTokens?`) or `kind: "radiance"` instance entries, with env vars `RADIANCE_URL`,
  `RADIANCE_PROVIDER`, `RADIANCE_API_KEY`, `RADIANCE_MAX_TOKENS` (default 16384).
  Radiance has no implicit default instance and no enrichment/hold/cache flows.
- **Agent dir without pi imports:** `process.env.PI_CODING_AGENT_DIR` (expand a leading
  `~`) ?? `~/.pi/agent`. (`--agent-dir` sets the same env var at startup.) Read it at
  `loadConfig()` call time, not at module load.
- **`apiKey` precedence:** env `LLAMA_SWAP_API_KEY` > `settings.apiKey` >
  read-only literal entry from pi's `auth.json` for the provider (set via
  `/login`; `$VAR`/`!command` references are pi's to resolve and are ignored
  here) > dummy default `llama-server`. Never logged; never written by the
  extension.
- **`maxTokens` is the fixed fallback** (32768); do not derive it from context window.
- **`/llama-swap-refresh`:** re-registering does *not* re-run `refreshModels` (refresh is
  driven by `ModelRuntime.refresh()`). So the command runs discovery itself and re-registers
  with a static `models` list (which takes effect immediately); on failure it notifies and
  leaves the previous registration untouched. `refreshModels` records its last outcome in a
  closure handle returned by `registerProviders`. `session_start` may also run discovery and
  prompt for pending offers (new IDs and bare models, including on the first refresh);
  the first-ever refresh is a baseline for change notifications only. Notify
  at most once per 60s per instance, and only on a state change (success→failure or
  nonzero→zero).
- **`modelOverrides` are scoped to the provider's own `models.json` section** (applied by
  model `id` after refresh, from `providers[<providerId>].modelOverrides`). An override
  written under a different provider ID does not apply to this extension's provider.
- **Metadata appears after first load, not by `status`** (see "First-load enrichment"
  above). Fallbacks apply to bare entries; an acceptance check for a never-loaded model's
  effort set requires loading it once first. This is expected, not a bug.
- **`off` verification:** probe with `curl -X POST {baseUrl}/v1/chat/completions` using
  `reasoning_effort: "none"` and confirm no `reasoning_content` is returned, and confirm the
  effort actually sent during a pi run via the `before_provider_request` hook. Only then set
  the disable value in `buildThinkingLevelMap`; until verified, omit `off`.

## Definition of done

- All `docs/development.md` acceptance criteria verified live and reported.
- Unit tests green (`npm test`), including fixtures for every effort source and the
  no-effort-data fallback.
- README documents: install, config file keys, every env var, defaults, effort mapping rules,
  and how to override a single model via `models.json`.
- Repo contains no secrets, no `node_modules/`, no local config.
