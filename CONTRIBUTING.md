# Contributing

Thanks for considering a contribution. This is a pi harness extension
that discovers models from llama-swap and maps their reasoning efforts
and context sizes into pi. It is small on purpose, and the rules below
keep it that way.

## Start with the living spec

Two documents define how this project works — read them before changing
behavior:

- [`AGENTS.md`](AGENTS.md) — the engineering standard: hard constraints,
  architecture rules, and pi API decisions verified against a specific pi
  version. Where a document and the code disagree, stop and ask instead
  of silently diverging.
- [`docs/`](docs/) — the living spec: [how-it-works.md](docs/how-it-works.md)
  (lifecycle, mapping rules, refresh scenarios), [configuration.md](docs/configuration.md),
  and [development.md](docs/development.md) (setup, testing, manual
  acceptance, publishing).
- [`docs/maintainer-review-guide.md`](docs/maintainer-review-guide.md) —
  complete start-to-finish code flow, file map, and review checkpoints for
  maintainers.

If your change discovers a requirement is wrong or incomplete, update
the relevant doc in the same commit as the fix.

## Ground rules

The non-negotiables, in one place (full versions in `AGENTS.md`):

- **Never crash pi.** A down, slow, or malformed llama-swap must not
  break startup. Discovery is best-effort; pi starts with an empty
  provider.
- **Discovery never loads models.** Only `GET {baseUrl}/v1/models` in
  discovery paths. Loads happen only behind an explicit
  `ctx.ui.confirm()` yes, in `session_start` / command handlers.
- **Never invent reasoning efforts.** Map only effort words the server
  reports, identity only — no aliasing. Aliasing belongs in user
  `models.json` overrides.
- **Never hardcode model IDs, context sizes, or effort sets.** Everything
  comes from the live payload or config.
- **No runtime dependencies, no build step.** Host-provided packages
  (`@earendil-works/*`, `typebox`) stay out of `dependencies`.
- **Purity boundaries.** Only `src/register.ts` and
  `extensions/pi-better-llama-swap.ts` may import pi types. Everything else in `src/`
  is pi-free and unit-testable. Strict TypeScript, no `any` — use
  `unknown` plus type guards for untrusted JSON.
- **No secrets in code, logs, or commits.** `apiKey` is a literal dummy
  from config/env only; never log it or full payloads.
- **No shelling out, no `eval`, no dynamic code execution.** Node
  built-ins and global `fetch` only.

## Getting set up

```bash
npm install
npm test          # node:test, no network, no pi imports in test files
npm run typecheck # needs npm install first
```

Requires Node ≥ 22.19. `npm test` runs
`node --experimental-strip-types --test test/` — no test framework, no
build step. For `typecheck` to resolve the host-provided
`@earendil-works/*` types, install them locally with `--no-save` at the
installed pi version (never add them to `package.json`); see
[`docs/development.md`](docs/development.md) for the details.

To try the extension live, install it into pi with
`pi install /path/to/pi-better-llama-swap` and run `pi --list-models`.

## Making changes

- **Small, focused changes.** One concern per commit, incremental
  (e.g. config → discovery → efforts → registration → tests → docs).
  Commit messages should say *why*, not just *what*.
- **New files need a reason.** A new file is justified when it carries
  one clear responsibility that does not fit an existing module. Put
  pure logic in `src/`, pi-facing wiring in `register.ts` or
  `extensions/pi-better-llama-swap.ts`, tests in `test/` mirroring the module name.
  Update the layout diagram in `AGENTS.md` in the same commit, and add
  tests for new pure logic.
- **Tests come with the change.** Use Node's built-in `node:test` only.
  Discovery tests inject a fake `fetch`; no test touches the network.
  `test/fixtures/` are ground truth — record real `GET /v1/models`
  responses there (see [test/fixtures/README.md](test/fixtures/README.md))
  and never hand-edit a fixture to make a test pass. Coverage targets
  are listed in [`docs/development.md`](docs/development.md).
- **Manual acceptance for behavior changes.** Verify against a live
  llama-swap server (`pi --list-models`, `/model`, `/thinking` per
  model, server-down restart) and report what was actually verified —
  do not claim criteria pass on inference. The checklist, with the
  current ✅/⚠️ status, lives in
  [`docs/development.md`](docs/development.md) § Manual acceptance.
  Acceptance criteria 8–9 need a llama-swap `config.yaml` edit, so they
  are unit-tested only until someone live-verifies them.
- **Docs and changelog.** User-facing changes get a README/docs update;
  every change gets a `CHANGELOG.md` entry under `[Unreleased]`.
- **Don't touch user config.** Never edit
  `~/.pi/agent/settings.json` or `models.json` as part of a change —
  and if you must edit your own copy while testing, back it up first
  with a timestamp suffix.

## Proposing a change

1. Open an issue first for behavior changes (new prompt, new command,
   different mapping rules) so the approach can be agreed before code
   is written. Bug reports and obvious fixes can go straight to a PR.
2. Branch off `main`, keep the diff focused, and make sure
   `npm test` and `npm run typecheck` pass.
3. In the PR description, state what you changed, why, what tests you
   added, and what you verified live (or explicitly that a live check
   was not possible and what covers it instead).
4. If your change contradicts a decision in `AGENTS.md`, call it out
   explicitly — those decisions are version-sensitive and were verified
   against installed pi/llama-swap versions.

## Publishing

Releases are cut by the maintainer only: version bump in `package.json`,
`CHANGELOG.md` entry, `npm pack --dry-run` to confirm the file list.
See [`docs/development.md`](docs/development.md) § Publishing.
