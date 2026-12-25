# pi-local-llm-harbor — Agent Instructions

Pi harness extension that discovers local LLM providers (`GET {baseUrl}/v1/models`)
and registers their models in pi's `/model`, generating each model's
`thinkingLevelMap` from the effort data the server reports — so `/thinking`
only ever offers valid reasoning strengths. Provider kinds are data, not
code branches: each kind has one pi-free parser/mapping module and one
entry in the `PROVIDER_KINDS` descriptor table (`src/providers.ts`).
Llama-swap and Radiance are the kinds shipped today.

**Read [`docs/how-it-works.md`](docs/how-it-works.md) first** — it explains the lifecycle,
live API samples, mapping rules, and refresh scenarios, including the
per-kind facts (autodetection, effort sources, load mechanisms) that do
not belong in this file. Acceptance criteria live in
[`docs/development.md`](docs/development.md). This file is the engineering standard for
*how* to build it well. Where they conflict, stop and ask — do not silently diverge.

**Scope of this file:** general maintainer standards that hold on any host, for any
provider kind. Host-specific facts — a particular machine's URLs, model IDs, observed
payloads, upstream quirks — belong in `docs/`, never here. Version-sensitive API
facts are marked with the version they were verified against; re-verify them against
the installed pi/provider before relying on them.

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
│   ├── types.ts       # shared types only: pi model shape, resolved config
│   ├── providers.ts   # kind-behavior descriptor table (load offer, hold, cache section,
│   │                  #   network facts, config defaults) — the kind registry
│   ├── http.ts        # shared fetch plumbing: requestSignals, abort/cause
│   │                  #   classification, GET /v1/models envelope transport
│   ├── guards.ts      # shared type guards for untrusted JSON (isRecord, uniqueStrings)
│   ├── config.ts      # config file + env loading, validation, precedence
│   ├── discover.ts    # llama-swap kind: GET /v1/models parser + pi mapping
│   ├── efforts.ts     # llama-swap kind: effort extraction + map construction
│   ├── models.ts      # llama-swap kind: entry → pi-ai Model mapping
│   ├── finalize.ts    # shared finalize pipeline (exclude, dedup, sort)
│   ├── thinking.ts    # shared thinkingLevelMap builder (off-disable parameterization)
│   ├── radiance.ts    # Radiance kind: separate parser + pi mapping; missing
│   │                  #   capabilities use fallbacks
│   ├── load.ts        # consent-gated load/unload via descriptor request shapes,
│   │                  #   provider routes, local-target filtering
│   ├── enrich.ts      # load/unload sequencing (keep-loaded decision; pi-free, injected deps)
│   ├── notify.ts      # outcome-notice wording (first-load hint vs. raw error, pure)
│   ├── cache.ts       # persistent last-good catalog sidecar (pi-free, atomic writes,
│   │                  #   per-kind sections keyed by descriptor cacheSection)
│   ├── setup.ts       # setup/asked-ids state file + guarded settings.json url write
│   ├── welcome.ts     # pure first-start welcome menu labels and choice parsing
│   └── register.ts    # pi-facing: ResolvedConfig → pi.registerProvider calls
├── scripts/           # disposable isolated pi + stub provider harness (not published)
│   ├── isolated-pi.sh     # list / ui / cleanup against a throwaway agent dir
│   ├── stub-llama-swap.mjs # fake /v1/models + load/unload (llama-swap and Radiance modes)
│   ├── cache-lifecycle-test.mjs # automated cache/restart/live-priority scenario
│   ├── radiance-isolated-test.mjs # tmux scenario: Radiance load offer, admin load/unload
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
│   ├── providers.test.ts
│   ├── http.test.ts
│   ├── purity.test.ts
│   └── fixtures/      # recorded real /v1/models payloads (see "Testing")
└── .gitignore
```

Keep `src/` pure and pi-free where possible (no `ExtensionAPI` imports in `types.ts`,
`config.ts`, `discover.ts`, `efforts.ts`, `models.ts`, `thinking.ts`, `radiance.ts`,
`notify.ts`, `cache.ts`, `setup.ts`, `welcome.ts`, `providers.ts`, `http.ts`,
`guards.ts`, `enrich.ts`, `load.ts`) so the logic is unit-testable without pi.
Only `extensions/index.ts` and `src/register.ts` may import pi types.
Kind parsers never import each other: shared code stops at raw `unknown[]`
rows and transport; each kind maps its own entries.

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

### Adding a provider kind

A new kind is complete only when **all** of these exist:

1. One pi-free parser/mapping module (`src/<kind>.ts`) — never built by extending another
   kind's parsers; imports only shared modules (`types.ts`, `guards.ts`, `thinking.ts`, `http.ts`, `finalize.ts`, `providers.ts`).
2. One `InstanceKind` value and one `ProviderKindDescriptor` entry in `src/providers.ts`,
   including network facts (discovery auth, load/unload request shapes), config metadata
   (settings section, env prefix, defaults, implicit-default flag), and a **stable**
   `cacheSection` string (never rename existing sections; adding a kind adds a section,
   it does not bump `CACHE_VERSION`).
3. One refresh adapter in `src/register.ts` (discovery, mapping, enriched predicate,
   bare-merge policy, seeding) — dispatch is by kind, never by a policy boolean.
4. A recorded live fixture in `test/fixtures/` plus unit tests per the per-kind fixture
   checklist below.
5. Docs updates: `docs/how-it-works.md` (per-kind behavior), `docs/configuration.md`
   (section, env vars, defaults), `docs/test-matrix.md` (rows), and this file's layout.

The descriptor is data only: no parsers, mapping functions, fetch calls, or per-kind
state. Behavior differences are descriptor fields consulted by shared code; a
`kind === "..."` branch in shared modules is a defect unless it is the adapter/registry
dispatch itself.

## Workflow: commits, pushes, PRs, issues

- **Never commit, push, open a PR, or open an issue unless specifically told to.**
  An agent may *ask* or *suggest* doing any of these (and may prepare the change
  locally, uncommitted), but must not do it alone — even if a previous task in the
  same session committed. Each action needs its own explicit instruction.
- This applies to `git commit`, `git push`, and any GitHub CLI/API call
  (`gh pr create`, `gh issue create`, etc.). When in doubt, ask first.

## Hard constraints (non-negotiable)

- **Never crash pi.** A down, slow, or malformed provider must not break startup.
  `refreshModels` catches all errors, returns `[]`, and notifies via `ctx.ui` (if
  available). Discovery is best-effort; pi must start with an empty provider.
- **Persist only the last-good snapshot, never a live catalog.** Discovery stays live:
  every network refresh fetches `GET /v1/models`. The one exception is the opt-out
  (`persistCache`, default on) sidecar cache in `src/cache.ts` — raw validated entries
  plus a timestamp, written atomically after each successful discovery and re-mapped
  through the kind's own mapper on restore, so `exclude`/fallbacks still apply. Never call
  `context.publish({ persist })` (pi's store needs full pi-ai `Model` objects; migration
  there is a future decision, not a current one). Hand-maintained `models.json`
  `modelOverrides` must keep applying on top of refresh — do not fight them. The
  sidecar filename is legacy (`pi-better-llama-swap-cache.json`) and must not be renamed;
  new kinds add a section to it.
- **Discovery must not load or unload models.** Only `GET /v1/models` in `refreshModels`
  and the factory. POSTs are confined to explicit consent-gated flows: the enrichment
  load and its cleanup unload, the explicit local unload commands, and the
  `model_select` unload confirmation. Never issue one during discovery. Include models
  regardless of their reported load state — pi hides unloaded models only when auth is
  missing, not because of status.
- **Never invent reasoning strengths.** Map only effort words the server reports. For pi 1.10.0,
  set unsupported `off`/`minimal`/`low`/`medium`/`high` entries to `null` in
  `thinkingLevelMap` so pi hides them; omitted `xhigh`/`max` entries are not offered. Never
  alias `high → xhigh`, `medium → high`, etc. — aliasing belongs in `models.json` overrides
  (see `docs/configuration.md` for a worked example), not in this code. A disabling value
  for `off` may only be set when it has been verified live against that kind's server;
  otherwise `off: null`.
- **Never hardcode model IDs, context sizes, or effort sets.** Everything comes from the live
  payload or config. No model-specific branches.
- **No secrets in code or logs.** `apiKey` comes from env/config, or read-only from pi's
  `auth.json` (set via `/login`), defaulting to a dummy local value per kind. Never log the key,
  full request payloads, or prompt content. Never write user config files from the extension
  — the single carve-out is `src/setup.ts:writeSettingsSectionUrl`, which only merges `url` into
  the kind's settings section from the user-initiated setup popup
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
- **Consent-gated unloads.** Every explicit unload asks first; declined, dismissed, or
  unavailable prompts leave the model loaded. Unload targets are resolved against registered
  local models only — cloud, unknown, or ambiguous targets are rejected before any POST.
  Session restores and same-model selections do not prompt.

## Architecture & code standards

- **Strict TypeScript.** `strict: true` in `tsconfig.json`; no `any` — use `unknown` plus type
  guards for all untrusted JSON. Prefer `readonly` arrays/objects for parsed data.
- **Defensive parsing.** Validate the `/v1/models` envelope and each entry independently; skip
  malformed entries and continue. One bad model must never sink the whole catalog. Unknown
  fields are ignored, never assumed.
- **Config precedence: env var > config file > built-in default.** One `loadConfig()` that
  resolves, validates, and normalizes everything (strip trailing `/` from `baseUrl`; reject a
  baseUrl that already ends in `/v1` — the code appends it; warn, don't silently guess).
  Flat sections and env prefixes come from the kind descriptor; `LLAMA_SWAP_*` names are a
  legacy migration alias, not a template for new kinds. Keep env var names and the
  settings-file key compatible with the existing
  `@sidshaytay/pi-llama-swap` convention (`LLAMA_SWAP_URL`, `LLAMA_SWAP_PROVIDER`,
  `LLAMA_SWAP_API_KEY`, `LLAMA_SWAP_CONTEXT_WINDOW`, `LLAMA_SWAP_MAX_TOKENS`, `LLAMA_SWAP_EXCLUDE`)
  so users can migrate without relearning configuration.
- **One provider per instance.** Config is a list of instances (each: `baseUrl`, provider name);
  single-instance is just a list of one. Registering the same provider ID twice replaces it —
  re-registration on refresh must be idempotent.
- **Deterministic ordering.** Sort discovered models by `id`. `/model` should not reshuffle
  between refreshes. Duplicate model IDs in one payload: keep the first occurrence only.
- **Effort mapping invariants (kind-agnostic):**
  - Identity only: pi level `low` → provider `"low"`, etc. `xhigh`/`max` are opt-in — include
    them only when the server reports them.
  - `reasoning: true` iff the effort set yields at least one pi level (i.e. a
    `thinkingLevelMap` is built) or the kind's capabilities signal reasoning; else
    `reasoning: false` and no `thinkingLevelMap`. Effort words with no pi level
    (e.g. only `"auto"`) do not turn reasoning on.
  - Mapping `off` to a disabling value is allowed only when it has been verified live
    against that kind's server. If unverified, set `off: null` rather than guess.
  - `thinkingFormat` / `compat.supportsReasoningEffort`: start from plain
    `thinkingLevelMap`-only behavior and only add `compat` flags after a live request
    confirms what the server accepts.
  - Per-kind effort sources, context fallback chains, and bare/enriched definitions live
    in `docs/how-it-works.md` and each kind's module — never shared code.
- **Logging:** user-visible problems via `ctx.ui.notify` (throttled — not on every refresh);
  debug output only behind a verbose flag (e.g. `LLAMA_SWAP_VERBOSE=1`). Never use `console.log`
  for secrets or full payloads.
- **Small, named functions.** One function per mapping concern (`extractEfforts`,
  `buildThinkingLevelMap`, `toPiModel`, `parseModelsPayload`). Avoid clever one-liners that
  hide fallbacks — fallback chains should read as explicit, ordered fallbacks.
- **Timeout fallbacks are named constants** (`DEFAULT_DISCOVERY_TIMEOUT_MS`,
  `DEFAULT_POST_TIMEOUT_MS` in `src/http.ts`), never literals at call sites.
- **Error classification is defined once** in `src/http.ts` (`classifyFetchError`:
  timeout → caller-abort → network). Discovery and POST paths format messages from it;
  never re-implement the timeout-vs-abort decision.

## Testing

- **Unit tests with Node's built-in `node:test`** — no test framework dependency. Run via
  `npm test` (`node --experimental-strip-types --test test/*.test.ts`, Node ≥ 22.19); keep test files
  free of pi imports. `npm run typecheck` needs `npm install` first (TypeScript is a
  devDependency); to resolve the host-provided `@earendil-works/*` types locally, install them
  with `--no-save` at the installed pi version — never add them to `package.json`.
- **Fixtures are ground truth.** Record real `GET /v1/models` responses into `test/fixtures/`
  (capture via `curl -s {baseUrl}/v1/models` against a live instance) and test against them.
  Per-kind fixture checklist: enriched entry, bare/cold entry, no-effort-data entry,
  loaded and unloaded states, malformed entries, missing context, input modalities with
  `image`, and the `exclude` regex. Hand-editing fixtures is forbidden.
- **No network in unit tests.** Discovery tests inject a fake `fetch`.
- **Purity is enforced by test** (`test/purity.test.ts`): only `extensions/index.ts` and
  `src/register.ts` may import pi packages.
- **Manual acceptance** before calling work done: run every check in
  `docs/development.md` § "Manual acceptance" live against the real server
  (`pi --list-models`, `/model`, `/thinking` per model, server-down restart,
  env-var baseUrl switch). Report what was actually verified — do not claim
  acceptance criteria pass on inference.
- **Isolated harness for UI testing.** Use `scripts/isolated-pi.sh` (`list` / `ui` /
  `cleanup`) against a throwaway agent dir and the stub provider — never test the UI
  against the real `~/.pi/agent`. `ui` leaves the environment running; tear it down with
  `cleanup <dir>` (guarded by a marker file and a temp-root check). tmux session names must
  not contain `.` (it is tmux's window separator); the script sanitizes them.
  `node scripts/radiance-isolated-test.mjs` runs the automated Radiance load-offer
  scenario; `npm run test:cache-lifecycle` runs the llama-swap cache/restart scenario.
- **Unit tests are not replaced by the sandbox.** The isolated harness complements
  `npm test`, never substitutes for it: the stub only models what it is told, so unit
  tests remain the regression net for parsing, mapping, and sequencing logic.
- **Test matrix discipline.** Flip a status in `docs/test-matrix.md` only after observing
  the behavior (unit, isolated, or live). Live-only rows stay ❌/⚠️ until verified against
  a real server — never mark coverage on inference.

## Packaging & workflow

- `package.json`: name `pi-local-llm-harbor`, `"type": "module"`, `engines.node >= 22.19`,
  `pi.extensions: ["./extensions/index.ts"]`, `files` limited to `extensions/`, `src/`, `docs/`,
  `README.md`, `CHANGELOG.md`, `LICENSE`. Semver; keep a `CHANGELOG.md` from the first release.
- Before editing user config (`~/.pi/agent/settings.json`, `models.json`), back it up with a
  timestamp suffix. `@sidshaytay/pi-llama-swap` has been removed; this extension is the sole
  owner of the `llama-swap` provider ID.
- Commit incrementally (config → discovery → efforts → registration → tests), with messages
  that say *why*, not just *what*. Do not commit secrets, local-only configs, or captured
  payloads containing anything sensitive (local model lists are fine).
- Keep `docs/` as the living spec: if implementation discovers a requirement is wrong or
  incomplete, update the relevant doc in the same commit as the fix, and note the change in
  the commit message.

## Pi API decisions (verified against pi 1.10.0–1.11.0 docs/dist; re-verify on pi upgrades)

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
- **Config file schema** (`settings.json`): an optional `instances` list inside the `"llama-swap"` section plus
  per-kind flat sections (e.g. `"llama-swap"`, `"radiance"`), each with `url`, `provider`,
  `apiKey?`, and kind-specific fallbacks. If `instances` is present it defines the
  structure and env vars do not apply (except `persistCache`, which reads the file only);
  otherwise env vars overlay the flat fields, with the kind's `envPrefix` from the
  descriptor. Radiance has no implicit default instance; llama-swap does. Per-kind env
  vars and defaults are documented in `docs/configuration.md`, not here.
- **Agent dir without pi imports:** `process.env.PI_CODING_AGENT_DIR` (expand a leading
  `~`) ?? `~/.pi/agent`. (`--agent-dir` sets the same env var at startup.) Read it at
  `loadConfig()` call time, not at module load.
- **`apiKey` precedence:** env `${envPrefix}_API_KEY` > settings section `apiKey` >
  read-only literal entry from pi's `auth.json` for the provider (set via
  `/login`; `$VAR`/`!command` references are pi's to resolve and are ignored
  here) > the kind's dummy default. Never logged; never written by the
  extension.
- **`maxTokens` is the fixed fallback** (32768 for llama-swap, 16384 for Radiance); do not
  derive it from context window.
- **`/harbor-refresh`:** re-registering does *not* re-run `refreshModels` (refresh is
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
- **Metadata appears after first load, not by load state.** Fallbacks apply to bare entries;
  an acceptance check for a never-loaded model's effort set requires loading it once first.
  This is expected, not a bug.
- **First-start setup popup.** When no baseUrl is explicitly configured (no env URL, no
  settings section, no `instances` — the localhost default does not count) and the user has
  not dismissed it, `session_start` asks for the base URL via `ctx.ui.input` and writes it
  into `settings.json` via the guarded `writeSettingsSectionUrl`, then re-registers from a
  fresh `loadConfig()`. `/<kind>-setup` re-runs it on demand. The apiKey is never asked for:
  the popup hints at `/login <provider>` instead.

## Definition of done

- All `docs/development.md` acceptance criteria verified live and reported.
- Unit tests green (`npm test`), including fixtures for every effort source and the
  no-effort-data fallback.
- README documents: install, config file keys, every env var, defaults, effort mapping rules,
  and how to override a single model via `models.json`.
- Repo contains no secrets, no `node_modules/`, no local config.