# Development

## Setup

```bash
npm install
npm test          # node:test, no network, no pi imports in test files
npm run typecheck # needs npm install first; pi types are installed
                  # with --no-save at the installed pi version, never added
                  # to package.json dependencies
```

`npm test` runs `node --experimental-strip-types --test test/*.test.ts` (Node ≥ 22.19).
`src/` is pure and pi-free except `src/register.ts` and
`extensions/index.ts`, so the logic is unit-testable without pi.

## Testing

- Unit tests use Node's built-in `node:test` only — no framework.
- Discovery tests inject a fake `fetch`; config tests use temp
  `settings.json` files. No test touches the network.
- `test/register.test.ts` uses a fake `ExtensionAPI` and a stubbed
  `globalThis.fetch` serving the recorded fixture.
- Fixtures are ground truth: re-capture real `GET /v1/models` responses
  into `test/fixtures/` when the server's shape or model set changes
  (see `test/fixtures/README.md`). Never hand-edit a fixture to make a
  test pass.
- Coverage targets: all four effort sources, `capabilities.effort` with
  `supported: false` entries, models with no effort data, loaded and
  unloaded models, malformed entries, missing `context_length`,
  `input_modalities` with `image`, and the `exclude` regex.

## Isolated disposable test environment

`scripts/isolated-pi.sh` runs pi against a stub llama-swap
(`scripts/stub-llama-swap.mjs`) with a throwaway agent dir in a fresh
`mktemp -d` directory. The real `~/.pi/agent` is never touched, and
nothing is persisted between runs:

```bash
bash scripts/isolated-pi.sh list     # headless pi --list-models, then cleans up
bash scripts/isolated-pi.sh ui       # interactive pi in tmux; prints attach/cleanup
bash scripts/isolated-pi.sh cleanup <dir>  # tear down a `ui` environment
bash scripts/isolated-pi.sh list --kind radiance  # Radiance-shaped stub catalog
```

For the Radiance load offer, run the automated real-pi/tmux scenario:

```bash
node scripts/radiance-isolated-test.mjs
```

It accepts the `session_start` load offer for a cold model and verifies
admin load → refresh → admin unload (no chat probe), with capabilities
retained after the unload.

For the complete cache lifecycle, run the automated real-pi/tmux scenario:

```bash
npm run test:cache-lifecycle
# equivalent: node scripts/cache-lifecycle-test.mjs
```

It starts with an all-bare catalog, accepts the load-all/sequential prompts,
and verifies the enriched cache. It then restarts both processes and checks
the restart notice, cached context/thinking values, cache preservation, and
zero discovery load POSTs. Further phases cover mixed live/cached catalogs,
new bare IDs and persistent skips, changed live metadata with both mismatch
approval choices, and `/harbor-refresh` live precedence. Everything is
confined to a temporary agent directory and stub; cleanup is automatic.

Pass `--url <url>` to test against a real llama-swap server instead of
the stub. The server must already be running and reachable at that URL.

```bash
bash scripts/isolated-pi.sh list --url http://192.168.1.27:8080
bash scripts/isolated-pi.sh ui --url http://100.113.199.63:8080
```

The stub serves four models: an enriched text model, two bare models,
and an image-capable model. A chat-completion load enriches a bare
model (context + efforts appear, then it is unloaded again with
metadata retained). Control endpoints on the stub port: `GET /__state`,
`GET /__log` (recorded requests), `POST /__reset`, `POST /__add-bare
{ "id": "..." }` (simulate a newly appearing model), `POST
/__set-all-bare` (simulate a llama-swap restart: every model loses its
enrichment metadata), `POST /__set-models { "models": [...] }` (replace the
catalog for a scenario), and `POST /__set-mode { "mode": "ok" |
"http500" | "malformed" | "slow" | "slow-load" }` (failure injection).
Use `ui` to exercise the `session_start` prompt, `/llama-swap-load`,
`/llama-swap-context`, and dialog dismissal against a known-good
catalog, then `cleanup`.
The full scenario/error matrix (what is covered where, and what is
still a gap) is in [test-matrix.md](test-matrix.md).

## Manual acceptance

Before calling work done, verify against a live llama-swap server and
report what was actually checked — do not claim criteria pass on
inference. Status as of the 0.1.0 verification (2026-12-21, pi 1.10.0):

1. `pi --list-models` lists the `llama-swap` provider with all 5 models.
   ✅ Verified.
2. `/model` shows the models; selecting an unloaded model loads it via
   llama-swap on first prompt. ✅ Verified (chat through pi).
3. `/thinking` offers exactly the server-reported efforts:
   `Muse-Glimmer-1.5-30B` → low/medium/high/xhigh;
   `Qwen4-35b-3a` → low/high/xhigh (after its first load);
   `NemoChonk-Nano-95B` → low/high/max. ✅ Verified.
4. A live request at each effort sends the correct `reasoning_effort`
   (identity `thinkingLevelMap`; localhost defaults to
   `thinkingFormat: "openai"` in pi-ai). Server probes confirmed
   `low`/`high` accepted; `reasoning_effort: "none"` does not disable
   thinking, so `off` stays hidden. ✅ Verified (by construction + probes).
5. `Qwen3.8-Flash-Next` offers its full hand-maintained map via
   `models.json` override after refresh. ✅ Verified.
6. Killing llama-swap and starting pi still works (no crash); restoring
   it and refreshing rediscovers models. ✅ Verified with a dead-port URL
   instead of killing the server (exit 0, empty provider, no crash).
7. Changing `baseUrl` via `LLAMA_SWAP_URL` takes effect without code
   changes. ✅ Verified.
8. A bare model — newly detected or bare again after a llama-swap
   restart — triggers a one-time load prompt on the next
   `session_start` (including the first refresh): yes loads it,
   discovery then shows its context/efforts, and it is unloaded again;
   no leaves everything untouched; `LLAMA_SWAP_PROMPT_LOAD=0`
   suppresses the prompt. ✅ Bare-model queueing and the `session_start`
   prompt verified via the isolated harness; new-ID detection against
   a live llama-swap (adding a model to `config.yaml`) is still
   untested live.
9. Changing `capabilities.reasoning_efforts` for an existing model in
   llama-swap's `config.yaml` is picked up on the next refresh with a
   notify (old → new), no load prompt and no reload. ⚠️ Diff logic
   unit-tested; not live-tested (requires editing llama-swap config).
10. Radiance: `pi --list-models` (disposable `--agent-dir`, `RADIANCE_URL`)
    lists the `radiance` provider with `max_model_len` context and 16.4K
    max-out. A resident response with capabilities also enabled thinking
    and images; a live cold response without capabilities used fallbacks
    and showed thinking/images disabled. Discovery issued no load/unload
    POSTs. ✅ Verified against live Radiance (8181 → 8000) and the
    recorded resident fixture.

11. `/llama-swap-reprobe <id>` performs unload → load → re-discover →
    unload and reports the new efforts; unknown IDs are reported, not
    loaded. ✅ Verified (cycle + unknown-ID path).
12. Context sizes are set from the server; a bare model's real context
    is obtained via `/llama-swap-context <id>` (or the load prompt)
    after a consent-gated load → discover → unload.
    ✅ Verified (`Qwen4-35b-3a` → 1048576, then unloaded).
13. The load prompt is two-step: load all / choose individually / skip,
    then sequential vs parallel for 2+ (configured default first;
    dismissed dialogs keep skip/default with a notice). The status
    line tracks the batch. ⚠️ Unit-tested (`enrichBatch`, config
    clamp); `select` dialog behavior not live-verified.
14. Parallel loads respect `maxParallelLoads` (default 1, clamp 1–4);
    chunk boundaries preserve input order. ⚠️ Unit-tested only
    (concurrent loads evict each other live, so parallelism is
    opt-in by design).
15. `/llama-swap-load` re-offers still-bare models on demand
    regardless of `promptLoad`; load failures notify reason-specifically
    (timeout/HTTP/connection) and failed cleanup unloads warn.
    ✅ Verified isolated (load-all, choose-individually, skip, parallel,
    slow-load timeout, all-enriched).
16. Persistent last-good cache: after a successful discovery the
    sidecar cache file is written; stopping llama-swap and restarting
    pi still lists the cached models, with the warning naming the cache
    age. ✅ Verified isolated (stub killed → `--list-models` served
    cached context/thinking). `persistCache: false` writes no file.
    ✅ A bare live response retains cached enriched context/thinking for
    the same ID and does not persist fallback values over them
    (`cache.test.ts`, `register.test.ts`). ⚠️ Live server-down restart
    not yet re-verified on the real host.
17. Metadata mismatch against the cache (same ID, changed efforts or
    context) holds the cached catalog at `session_start` until the user
    approves the switch (confirm yes applies live; no keeps cached
    metadata); `/harbor-refresh` and enrichment loads count as
    approval. ✅ Verified isolated (hand-seeded stale cache → confirm →
    No kept cached, `/harbor-refresh` applied live); the automated
    lifecycle also verifies affirmative approval and live cache updates.
18. Llama-swap restart case: same ID set, every previously-enriched
    model bare → one restart notice, no load prompt, and cached context/
    thinking retained. ✅ Verified isolated (`__set-all-bare` + pi restart
    against a cached enriched snapshot) for the notice/no-prompt behavior;
    `npm run test:cache-lifecycle` also restarts both processes and checks
    the cached catalog and zero discovery load POSTs;
    ✅ additional isolated regression with a seeded enriched snapshot and
    all-bare live response showed cached contexts/thinking in
    `pi --list-models`, preserved them in the cache, and made no chat
    POSTs; ✅ unit-tested in `register.test.ts`; ⚠️ live llama-swap
    restart not yet verified.
19. New bare ID after a cached start prompts once ever: skipping
    records a persistent `askedIds` flag and later starts do not
    re-prompt; load failure does not set the flag. ✅ Unit-tested and
    verified by `npm run test:cache-lifecycle` (skip, restart, no re-prompt).
20. Dropped IDs are pruned from the cache and from `/model` on the
    next successful refresh. ✅ Unit-tested; ⚠️ isolated/live not yet
    verified.
21. First-start setup popup: with no base URL configured anywhere,
    `session_start` asks for one; saving writes `url` into
    `settings.json`'s `"llama-swap"` section (timestamped backup,
    other keys preserved) and re-registers; skipping records a
    dismissal; `/llama-swap-setup` re-runs it. ✅ Verified isolated
    (dialog, write, backup, preservation). apiKey is never asked for;
    `/login <provider>` keys are picked up read-only from `auth.json`
    (literal values only). ✅ Unit-tested; ⚠️ live `/login` pickup
    not yet verified.
22. First-start welcome menu: a fresh disposable agent directory shows
    the provider/skip menu; llama-swap setup returns with `✅ llama-swap —
    done`, Radiance setup returns with both ticks, coming-soon returns to
    the menu, and Skip persists dismissal while preserving both URLs.
    ✅ Verified with real pi/tmux in a disposable agent directory; no
    model load/unload commands were issued (Radiance reported loads=0,
    unloads=0). Pure labels/choice parsing are unit-tested in
    `test/welcome.test.ts`.
23. Explicit local unloads and model-change offers: `/llama-swap-unload
    [modelId]` and `/radiance-unload [modelId]` target only registered local
    models, ask before POSTing, and report failures; `model_select` offers
    to unload only the previous local model, never a cloud model or a
    restored session. ✅ Target filtering and both HTTP routes are unit-tested
    in `test/load.test.ts` (190 tests total). Isolated pi/tmux verified the
    llama-swap command’s yes/no paths (including one stub unload POST), the
    previous-local-model prompt, and no prompt for cloud-to-cloud changes.
    ⚠️ Radiance/live unload behavior and no-UI handling are not yet verified;
    no live unload POST was issued. Radiance was not running during the last
    read-only route check.

## Publishing

Automated via [`.github/workflows/publish.yml`](../.github/workflows/publish.yml)
using npm OIDC trusted publishing (no token secret). Develop on `dev`
(no versions, tags, or publishes needed — clone the repo to develop);
when something is stable, merge `dev` → `main`. The workflow then runs
the tests and typecheck, builds an npm tarball, publishes the
`package.json` version (bumping the patch version first if that one is
already on npm), tags it (`vX.Y.Z`), creates a GitHub release with the
tarball attached, and commits any bump back to `main`. Docs-only pushes to
`main` are ignored. One-time setup: register the workflow as a trusted
publisher on the package's npmjs.com settings page (Repository:
`Paxjy/pi-local-llm-harbor`, Workflow file: `publish.yml`) with
"allow npm publish" checked. `CHANGELOG.md` entries remain manual.

- Bump `version` in `package.json` and add a `CHANGELOG.md` entry.
- `npm pack --dry-run` should list only `extensions/`, `src/`,
  `README.md`, `CHANGELOG.md`, `docs/`, and `LICENSE`.
- The package has no runtime dependencies and no build step; pi loads
  the TypeScript via jiti.
- Release: `git tag vX.Y.Z && git push --tags`, then watch the workflow.
  Manual fallback: `npm publish` locally (requires 2FA/OTP).
- Commit incrementally (config → discovery → efforts → registration →
  tests → docs), with messages that say *why*. Never commit, push, open
  a PR, or open an issue unless explicitly asked.
- Before editing a user's `~/.pi/agent/settings.json` or `models.json`,
  back it up with a timestamp suffix.
