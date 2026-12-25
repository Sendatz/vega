# AGENTS.md

`@sendatz/vega` (`svega`) is a standalone, zero-touch external deterministic verification gate, hierarchical Policy Pack engine, multi-harness safety guard, and autonomous Builder/Verifier loop for AI-assisted software engineering.

## Architecture layers (enforced by `.dependency-cruiser.cjs`)

1. `src/types.ts` (leaf): Pure domain types only. May not import from `src/`.
2. `src/core/*`: Git diffing, config & `pstack` toggle, Repository Trust store, hierarchical Policy Pack loader & pluggable pack sources, declarative guard engine, stack/PM/monorepo detection, cache, ratchet, audit log, suppression audit, agent router, outcome trail. May not import from `src/runners/*`, `src/adapters/*`, or `src/cli.ts` (only `src/core/doctor.ts` aggregates adapters/runners).
3. `src/runners/*`: Universal TS/JS, generic declarative runner, Flutter, Terraform, generic OpenAPI contract, generic Playwright verify, generic Quint formal, scout, mission, agent-dispatch. May not import from `src/adapters/*` or `src/cli.ts`.
4. `src/adapters/*`: Harness installers (Zero-MCP: Skills + Hooks), hook bridge, orchestrators, schedules. May not import from `src/runners/*` or `src/cli.ts`.
5. `src/cli.ts`: Top-level CLI entrypoint wiring core, runners, and adapters.

## Non-negotiable invariants

1. Never write, modify, or leave untracked files inside any target repository worktree. All temporary configs, caches, lockfiles, pack caches, worktrees, and evidence live under `SVEGA_CACHE_DIR` (default `$XDG_CACHE_HOME/svega` or `~/.cache/svega`) and `$XDG_CONFIG_HOME/svega` (default `~/.config/svega`).
2. Vendor-neutral OSS core: zero company-specific, customer-specific, or legacy brand references in `src/` (enforced by `scripts/self-gate.mjs`). Domain-specific rules belong in external Policy Packs (`svega-pack.json`).
3. Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`). Zero `any`, zero `!` non-null assertions, zero `@ts-ignore`/`@ts-expect-error`, zero `eslint-disable`, zero `console.*`, zero hardcoded `/Users/<name>/` paths in `src/`.
4. Zero-bloat, Zero-MCP core: Node.js >= 22 + Git only. Orchestrators (`orca`, `t3`, `conductor`, `superset`, `vibe-kanban`), cloud CLIs (`aws`, `gcloud`), and `pstack` are strictly optional.
5. Repository Trust boundary: never auto-execute arbitrary shell commands declared inside a cloned repository (`.svega.json` or untrusted packs) without matching SHA-256 trust approval.
6. Keep comments to zero unless documenting a non-obvious external constraint. Prefer clear names and small functions.
7. Every change must pass `npm run check` (`tsc --noEmit && node scripts/self-gate.mjs && npm run build && npm test`) and `node scripts/tarball-smoke.mjs`.
8. Deterministic Test Budget (`testBudget`): every new test unit must satisfy `scripts/test-budget-baseline.json` `newUnitDefaults` (`spawnAttempts: 0`, `workerStarts: 0`, `realTimerRequests: 0`, `requestedDelayMs: 0`, `blockingWaits: 0`, `networkAttempts: 0`, `cases <= 64`, `sourceBytes <= 131072`, `moduleBytes <= 12582912`, `fsOps <= 2048`, `fixtureBytes <= 2097152`). Never add entries to `legacyUnits` or raise any baseline/ratchet ceiling, preserve exact `test('...')` titles when splitting test files, never mutate global `process.env` across tests, and re-anchor `formal/manifest.json` `syncedCommitSha` whenever modifying a mapped `coveredFiles` source. See `docs/architecture/test-budget.md`.
9. All contributors must follow the [cleanup rule](skills/svega/references/cleanup.md) and verify cleanup before reporting completion, including after failure, cancellation, or interrupted handoff.

## Commands

```bash
npm ci              # install dependencies in a fresh worktree
npm run typecheck   # strict TypeScript check
npm run lint:self   # dependency-cruiser layer rules + AST policy check
npm run build       # compile src/ to dist/
npm run check       # full gate: typecheck + lint:self + build + all tests
```
