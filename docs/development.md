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
```

The stub serves four models: an enriched text model, two bare models,
and an image-capable model. A chat-completion load enriches a bare
model (context + efforts appear, then it is unloaded again with
metadata retained). Control endpoints on the stub port: `GET /__state`,
`GET /__log` (recorded requests), `POST /__reset`, `POST /__add-bare
{ "id": "..." }` (simulate a newly appearing model), and `POST
/__set-mode { "mode": "ok" | "http500" | "malformed" | "slow" |
"slow-load" }` (failure injection). Use `ui` to exercise the
`session_start` prompt, `/llama-swap-load`, `/llama-swap-context`, and
dialog dismissal against a known-good catalog, then `cleanup`.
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
8. A newly detected (bare) model triggers a one-time load prompt on the
   next `session_start`: yes loads it, discovery then shows its
   context/efforts, and it is unloaded again; no leaves everything
   untouched; first-ever refresh never prompts;
   `LLAMA_SWAP_PROMPT_LOAD=0` suppresses the prompt. ⚠️ Prompt/confirm
   path verified via `/llama-swap-context`; the `session_start` new-ID
   detection itself was not live-tested (requires adding a model to
   llama-swap's `config.yaml`).
9. Changing `capabilities.reasoning_efforts` for an existing model in
   llama-swap's `config.yaml` is picked up on the next refresh with a
   notify (old → new), no load prompt and no reload. ⚠️ Diff logic
   unit-tested; not live-tested (requires editing llama-swap config).
10. `/llama-swap-reprobe <id>` performs unload → load → re-discover →
    unload and reports the new efforts; unknown IDs are reported, not
    loaded. ✅ Verified (cycle + unknown-ID path).
11. Context sizes are set from the server; a bare model's real context
    is obtained via `/llama-swap-context <id>` (or the load prompt)
    after a consent-gated load → discover → unload.
    ✅ Verified (`Qwen4-35b-3a` → 1048576, then unloaded).
12. The load prompt is two-step: load all / choose individually / skip,
    then sequential vs parallel for 2+ (configured default first;
    dismissed dialogs keep skip/default with a notice). The status
    line tracks the batch. ⚠️ Unit-tested (`enrichBatch`, config
    clamp); `select` dialog behavior not live-verified.
13. Parallel loads respect `maxParallelLoads` (default 1, clamp 1–4);
    chunk boundaries preserve input order. ⚠️ Unit-tested only
    (concurrent loads evict each other live, so parallelism is
    opt-in by design).
14. `/llama-swap-load` re-offers still-bare models on demand
    regardless of `promptLoad`; load failures notify reason-specifically
    (timeout/HTTP/connection) and failed cleanup unloads warn.
    ✅ Verified isolated (load-all, choose-individually, skip, parallel,
    slow-load timeout, all-enriched).

## Publishing

Automated via [`.github/workflows/publish.yml`](../.github/workflows/publish.yml)
using npm OIDC trusted publishing (no token secret). Develop on `dev`
(no versions, tags, or publishes needed — clone the repo to develop);
when something is stable, merge `dev` → `main`. The workflow then runs
the tests and typecheck, publishes the `package.json` version (bumping
the patch version first if that one is already on npm), tags it
(`vX.Y.Z`), and commits any bump back to `main`. Docs-only pushes to
`main` are ignored. One-time setup: register the workflow as a trusted
publisher on the package's npmjs.com settings page (Repository:
`Paxjy/pi-better-llama-swap`, Workflow file: `publish.yml`) with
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
