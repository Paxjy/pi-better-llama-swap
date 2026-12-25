# Maintainer code review guide

This guide is for maintainers reviewing the complete extension. It includes a
start-to-finish code flow and a map of every repository file.

## Review order

Start by inspecting `git status` and `git diff` so uncommitted work is not
mistaken for released code. Then read the runtime in dependency order:

1. `types.ts` → `config.ts` → `discover.ts` → `efforts.ts` → `models.ts`
2. `load.ts` → `enrich.ts` → `register.ts`
3. `extensions/index.ts`
4. Tests and fixtures
5. Documentation and manual acceptance status

The dependency order is:

```text
types → config → discover → efforts → models → load → enrich → register → extensions
```

## Start-to-finish code flow

```text
pi loads package.json
  → extensions/index.ts factory
    → loadConfig()
    → registerProviders()
      → discoverModelsDetailed()       GET /v1/models
      → toPiModels()
        → toPiModel()
          → extractEfforts()
          → buildThinkingLevelMap() (llama-swap) / buildThinkingLevelMapFromEfforts() (shared, via src/thinking.ts)
      → pi.registerProvider()

  → refreshModels callback
    → allowNetwork: false → last successful catalog
    → allowNetwork: true  → live discovery and mapping

  → session_start or a registered command
    → refreshAll() or raw discovery
    → consent dialogs / model selection
    → enrichBatch() or enrichModel()
      → loadModel()                    POST /v1/chat/completions
      → refreshInstance()              discover → map → register
      → unloadModel()                  POST /api/models/unload/{id}
    → notifications and status updates
```

### Stage notes

1. **Factory startup:** the extension factory loads configuration, creates a
   verbose-gated logger, and calls `registerProviders`.
2. **Configuration:** settings and environment variables are resolved with
   env > file > default precedence, including flat and multi-instance modes.
3. **Initial discovery:** registration performs a GET-only request to
   `/v1/models` and defensively parses the returned entries.
4. **Model mapping:** server entries become pi model configurations with
   context sizes, modalities, costs, reasoning flags, and thinking-level maps.
5. **Provider registration:** each instance is registered with pi using the
   `openai-completions` API and a base URL ending in `/v1`.
6. **Refresh:** the offline refresh phase serves the last successful catalog;
   the network phase performs live discovery and change detection.
7. **Interactive loading:** `session_start` and commands can open consent
   dialogs. Selected models go through load → refresh → unload choreography.
8. **HTTP operations:** load uses one minimal chat completion; unload uses the
   model-specific unload endpoint. Both return reasoned failure results.
9. **Notifications:** refresh errors, effort changes, load failures, unload
   failures, and still-bare models are reported through the UI.

## Complete file map

### Entry point, manifests, and project files

- [package.json](../package.json): pi extension entry point, Node requirement,
  publishable files, scripts, and development dependencies.
- [tsconfig.json](../tsconfig.json): strict ES2022/NodeNext TypeScript with no
  emit, covering `extensions`, `src`, and `test`.
- [.gitignore](../.gitignore): ignores dependencies, environment files, logs,
  build output, OS metadata, and TypeScript build-info files.
- [AGENTS.md](../AGENTS.md): engineering standard and living specification for
  architecture, constraints, testing, packaging, and design principles.
- [CLAUDE.md](../CLAUDE.md): symlink to `AGENTS.md`; same project instructions.
- [README.md](../README.md): user-facing installation, configuration, commands,
  discovery behavior, model overrides, and troubleshooting entry point.
- [CONTRIBUTING.md](../CONTRIBUTING.md): contributor setup, engineering rules,
  testing/fixture policy, acceptance requirements, and publishing guidance.
- [CHANGELOG.md](../CHANGELOG.md): releases and unreleased changes.
- [LICENSE](../LICENSE): MIT license.

### Runtime source

- [extensions/index.ts](../extensions/index.ts): extension factory, provider
  setup, commands, `session_start`, dialogs, batch wiring,
  notifications, and status UI.
- [src/types.ts](../src/types.ts): shared pi model shape, instance/resolved
  configuration types, and pi thinking levels (per-kind raw entry types
  live in each kind's module).
- [src/providers.ts](../src/providers.ts): the kind registry — descriptor
  table with behavioral switches, network facts (auth, load/unload
  request shapes), and config defaults.
- [src/http.ts](../src/http.ts): shared fetch plumbing — signal+timeout
  combination, failure classification, and the `GET /v1/models` envelope
  transport.
- [src/guards.ts](../src/guards.ts): shared type guards for untrusted JSON.
- [src/finalize.ts](../src/finalize.ts): shared finalize pipeline (exclude,
  first-occurrence dedup, mapping, deterministic sort).
- [src/thinking.ts](../src/thinking.ts): shared thinking-level map builder
  parameterized by each kind's verified `off` disabling value.
- [src/config.ts](../src/config.ts): loads and validates settings, environment
  variables, URLs, regexes, numeric values, and timeouts.
- [src/discover.ts](../src/discover.ts): live `GET /v1/models` discovery,
  aborts/timeouts, and defensive entry parsing.
- [src/radiance.ts](../src/radiance.ts): separate Radiance parser (discovery,
  defensive parsing, pi model mapping); admin load/unload via the
  descriptor, no approval hold.
- [src/welcome.ts](../src/welcome.ts): pure first-start welcome menu labels
  and choice parsing.
- [src/efforts.ts](../src/efforts.ts): extracts efforts from the four supported
  server shapes and builds the identity-based thinking-level map.
- [src/models.ts](../src/models.ts): llama-swap entry → pi model mapping
  (context fallbacks, modalities, reasoning) and bare-entry detection;
  the shared finalize pipeline lives in `src/finalize.ts`.
- [src/register.ts](../src/register.ts): registers providers, maintains
  per-instance refresh state, performs two-phase refresh via per-kind
  refresh adapters, and detects new/changed models.
- [src/load.ts](../src/load.ts): consent-gated load and unload HTTP requests
  with reasoned `LoadResult` failures.
- [src/enrich.ts](../src/enrich.ts): enrichment and reprobing choreography:
  pre-checks, load, refresh, cleanup unload, keep-loaded decisions, and batches.
- [src/notify.ts](../src/notify.ts): pure outcome-notice wording
  (first-load hint vs. raw error, API-key reminders).
- [src/cache.ts](../src/cache.ts): persistent last-good catalog sidecar —
  per-kind sections, atomic best-effort writes, bare-entry merge policies.
- [src/setup.ts](../src/setup.ts): setup/asked-ids state file and the guarded
  `writeSettingsSectionUrl` settings write.

### Tests and fixtures

- [test/config.test.ts](../test/config.test.ts): configuration defaults,
  precedence, URLs, instances, numeric/timeout validation, parallelism, regexes,
  and booleans.
- [test/discover.test.ts](../test/discover.test.ts): fixture parsing, failures,
  malformed entries, aborts, timeouts, invalid timeout fallback, and GET-only
  behavior.
- [test/efforts.test.ts](../test/efforts.test.ts): effort source priority,
  filtering, malformed values, identity mapping, hidden levels, and `off`
  behavior.
- [test/enrich.test.ts](../test/enrich.test.ts): keep-loaded behavior, ordering,
  cleanup, failures, aborts, reprobing, batching, and progress.
- [test/load.test.ts](../test/load.test.ts): request shapes, authorization,
  failures, timeout/abort distinction, URL encoding, and secret-free logging.
- [test/models.test.ts](../test/models.test.ts): enriched detection, context
  fallback, modalities, reasoning maps, filtering, sorting, and fixture mapping.
- [test/register.test.ts](../test/register.test.ts): provider setup, offline
  catalog retention, new IDs, effort changes, refresh failures, unknown
  providers, Radiance cache fill and load-offer queueing.
- [test/cache.test.ts](../test/cache.test.ts): sidecar sections, atomic
  writes, defensive reads, and bare-entry merge policies.
- [test/http.test.ts](../test/http.test.ts): envelope transport, error
  classification, timeout/abort distinction, ID segment encoding.
- [test/notify.test.ts](../test/notify.test.ts): outcome-notice wording and
  API-key reminders.
- [test/providers.test.ts](../test/providers.test.ts): descriptor exhaustiveness
  and network-fact consistency.
- [test/purity.test.ts](../test/purity.test.ts): only `extensions/index.ts`
  and `src/register.ts` may import pi packages.
- [test/radiance.test.ts](../test/radiance.test.ts): Radiance parsing,
  capability mapping, and bare-entry detection.
- [test/setup.test.ts](../test/setup.test.ts): setup/asked-ids state and
  guarded settings writes.
- [test/welcome.test.ts](../test/welcome.test.ts): welcome menu labels, green
  ticks, and provider/skip/coming-soon/close choice parsing.
- [test/fixtures/README.md](../test/fixtures/README.md): fixture capture and
  recapture rules; fixtures must not be hand-edited to make tests pass.
- [test/fixtures/models-live.json](../test/fixtures/models-live.json): recorded
  five-model payload used by discovery, mapping, and registration tests.
- [test/fixtures/radiance-models.json](../test/fixtures/radiance-models.json):
  recorded Radiance payload (resident + cold entries).

### Documentation

- [configuration.md](configuration.md): flat/multi-instance configuration,
  environment precedence, validation, overrides, and migration guidance.
- [how-it-works.md](how-it-works.md): main runtime specification covering
  lifecycle, two-phase refresh, mapping rules, enrichment, refresh scenarios,
  and the module map.
- [development.md](development.md): setup, testing guidance, manual acceptance
  checks with verification status, and publishing instructions.
- [troubleshooting.md](troubleshooting.md): troubleshooting and FAQ for missing
  models, missing efforts, non-autodetect upstreams, `off`, timeouts, and load
  failures.
- [test-matrix.md](test-matrix.md): scenario/error test matrix — what is
  covered by unit tests, the isolated stub harness, or live acceptance,
  and what remains untested.
- [maintainer-review-guide.md](maintainer-review-guide.md): this guide, with
  review order, start-to-finish flow, complete file map, and checkpoints.

## Review checkpoints

- Confirm discovery never loads models; POST requests should only occur after
  explicit consent.
- Check offline refresh behavior: it returns the last successful catalog rather
  than persisting a new catalog.
- Verify effort mapping remains identity-only, with unsupported base levels
  hidden and no invented aliases.
- Check keep-loaded and cleanup-unload behavior after load, refresh, timeout,
  and abort failures.
- Review timeout validation, fallback behavior, and timeout-versus-caller-abort
  distinction.
- The entry point has no direct automated UI/command tests; several behaviors
  are intentionally left to manual acceptance in `development.md`.
- Check documentation precision: `reasoning: true` can also come from
  `capabilities.thinking.supported` without an effort map. Keep the README
  configuration table complete or link to the full configuration reference.
- The entry point registers `session_start` but no `session_shutdown` handler:
  intentional, not a gap. There are no session-scoped resources (no timers,
  watchers, sockets, or child processes) to clean up. Add an idempotent
  `session_shutdown` only if future code introduces one (see AGENTS.md,
  "No background work in the factory").

## Validation

Run the available checks and report exactly what was verified:

```bash
npm test
npm run typecheck
npm pack --dry-run
```

Use `development.md` for live acceptance criteria. Do not claim live behavior
was verified when it was only unit-tested or inferred.
