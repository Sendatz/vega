# Deterministic Test Budget

Vega enforces a deterministic, wall-clock-free **Test Budget (`testBudget`)** so high-frequency PR workflows never degrade into slow, subprocess-heavy, or sleep-bound test suites. Instead of gating on noisy wall-clock duration (`maxDurationMs`), Vega meters the exact structural size and runtime I/O/effect counts of every test unit and ratchets legacy debt monotonically toward zero.

For live repository thresholds and legacy ceilings, treat [`scripts/test-budget-baseline.json`](../../scripts/test-budget-baseline.json) and `PINNED_MAX_LEGACY_*` in [`scripts/self-gate.mjs`](../../scripts/self-gate.mjs) as the single source of truth.

## Enforcement layers

1. **Structural & module-footprint gate (`src/core/test-budget.ts`, `src/core/test-module-footprint.ts`)**
   - Enumerates recognized test units via loose-Git tree/index fast-paths (`src/core/test-inventory.ts`) with zero `git` subprocess spawns on clean loose checkouts.
   - Measures normalized UTF-8 `sourceBytes` (`\r\n` normalized to `\n`) and `moduleBytes` (`literal-import-closure-v1`), erasing TypeScript `import type` / `export type` AST nodes so type-only imports cost `0` bytes.
   - Rejects unrecognized test files, duplicate JSON keys (including `\uXXXX` escapes), unsorted `legacyUnits` keys, and symlinked baseline files (`src/core/test-budget-baseline.ts`).
2. **Runtime preload observer (`src/runners/test-budget-preload-source.ts`, `src/runners/test-budget-node.ts`, `scripts/run-tests.mjs`)**
   - Wraps Node built-ins (`node:child_process`, `node:worker_threads`, `node:timers`, `node:timers/promises`, `node:net`, `node:http`, `node:https`, `node:http2`, `node:tls`, `node:dgram`, `node:dns`, `globalThis.fetch`, `Atomics.wait`, `node:fs`, `node:fs/promises`, `FileHandle`, `Dir`) while preserving all own property descriptors and private symbols (`Reflect.ownKeys`, `[util.promisify.custom]`, `realpathSync.native`, `Symbol(customPromisifyArgs)`).
   - Attributes effects per unit via `AsyncLocalStorage` and immediate user-caller stack attribution, excluding internal Node module loader, V8 compile cache, `cpSync`, and `rimraf` frames.
3. **Monotonic Git-base ratchet (`compareTestBudgetBaselines` in `src/core/test-budget-baseline.ts` & `scripts/self-gate.mjs`)**
   - Compares the working tree baseline against `HEAD`, `origin/main` merge-base, and GitHub Actions `pull_request.base.sha`.
   - Adding a new path to `legacyUnits`, raising any numeric ceiling in `newUnitDefaults`, `ratchetCeilings`, or `legacyUnits[unit].limits`, re-introducing any `unboundedEffects` entry, or leaving a graduated unit inside `legacyUnits` fails closed.
4. **Anti-tampering ledger (`detectGateLoosening` in `src/core/verdict-ledger.ts`)**
   - Protects `.svega-test-budget.json`, `scripts/test-budget-baseline.json`, `scripts/run-tests.*`, `scripts/self-gate.*`, and policy configs under `isGateConfigPath`.
   - Pure monotonic tightening of `.svega-test-budget.json` or `scripts/test-budget-baseline.json` sets `safeBaselineChange: true`. Modifying `scripts/self-gate.mjs` (even when lowering `PINNED_MAX_LEGACY_*`) still emits `gate-config-modified` in `svega work` / `evaluateLandingRisk` flows and requires root countersignature when landing via guarded task workflows.
   - Moving tests across files during splits must preserve exact `test('...')` titles; renaming or dropping titles emits `deleted-test`.

## Enforced unit metrics (`schemaVersion: 2`)

Every new test file and every graduated pure unit must stay within `newUnitDefaults`:

| Metric | `newUnitDefaults` | Definition |
| --- | --- | --- |
| `cases` | `64` | Terminal `case` events executed in the file (every loop-generated `test()` counts, even with duplicate titles). |
| `sourceBytes` | `131072` (128 KiB) | CRLF-normalized UTF-8 byte length of the test source file. |
| `moduleBytes` | `12582912` (12 MiB) | Deduplicated runtime literal import closure (`literal-import-closure-v1`). |
| `fsOps` | `2048` | Direct user-code `node:fs` / `node:fs/promises` / `FileHandle` / `Dir` operations. |
| `fixtureBytes` | `2097152` (2 MiB) | Logical payload bytes read or written by direct user-code filesystem calls (sized to accommodate black-box `1 MiB` write + `1 MiB` read guard boundary tests). |
| `spawnAttempts` | `0` | `child_process` (`spawn`, `exec`, `execFile`, `fork`, `*Sync`) invocations. |
| `workerStarts` | `0` | `worker_threads` `Worker` starts. |
| `realTimerRequests` | `0` | Real timer registrations (`setTimeout` / `setInterval`, including `delay <= 0`). `queueMicrotask` and `setImmediate` charge `0`. |
| `requestedDelayMs` | `0` | Cumulative positive milliseconds requested on real timers. |
| `blockingWaits` | `0` | Synchronous blocking waits (`Atomics.wait`). |
| `networkAttempts` | `0` | Socket, HTTP, TLS, datagram, DNS, or `fetch` attempts. |

`fuel` (deterministic instruction count) is reported honestly as `unsupported` on stock Node.js 22 rather than approximated with wall-clock time. Note that `STANDARD_UNIT_DEFAULTS` and `STRICT_UNIT_DEFAULTS` in `src/core/test-budget.ts` intentionally leave `fsOps` and `fixtureBytes` opt-in via baseline or Policy Pack configuration for external repositories.

## How to write fast, zero-effect tests

1. **In-process CLI execution (`spawnAttempts: 0`)**: Call target modules directly or use `runCliInProcess` (`src/cli-test-runner.test.fixture.ts`) instead of spawning `node dist/cli.js`.
2. **Loose Git & shared read-only fixtures (`spawnAttempts: 0`, `fsOps <= 2048`)**: Use `initCommittedGitRepo` (template-cloned via `cpSync`) and in-process helpers in `src/core/git.ts` (`tryCommitAllLooseSync`, `tryExecGitSyncInProcess`, `tryListLooseCommitTreeEntries`). Always pass `GIT_CONFIG_GLOBAL: '/dev/null'`, `GIT_CONFIG_NOSYSTEM: '1'`, and `GIT_ATTR_NOSYSTEM: '1'` inside the test's `env` (and wrap direct `execGit` calls in `withAmbientEnv(env, ...)`) so host `/etc/gitconfig` `[filter "lfs"]` entries on Linux CI runners never disable loose-Git fast-paths. Build read-only fixtures once in `before()` and clean up in `after()` rather than recreating identical repositories per case.
3. **Deterministic clocks & lock contention (`realTimerRequests: 0`, `requestedDelayMs: 0`)**:
   - Never sleep on wall-clock `setTimeout`.
   - `t.mock.timers.enable({ apis: ['setTimeout'] })` virtualizes global `setTimeout`, **not** static ESM `import { setTimeout as delay } from 'node:timers/promises'` on Node 22, and must not wrap concurrent libuv FS lock loops that cannot reach `tick()`. For lock-backoff or polling loops, inject a narrow `sleep` / `clock` port or resolve in-process lock waiters via microtasks.
4. **In-memory transport ports (`networkAttempts: 0`)**: Inject narrow transport/port functions for HTTP, GitHub API, and port reservation rather than binding loopback TCP servers or triggering `dns.lookup('127.0.0.1')`. Keep true subprocess/socket end-to-end tests in explicit driver lanes (`verify.drivers`).
5. **Narrow leaf imports & isolated environments (`moduleBytes <= 12 MiB`)**:
   - Import the narrowest leaf module under test and mark type imports with `import type`.
   - Never leave global `process.env` or `process.platform` mutated: `scripts/run-tests.mjs` loads and runs many test files in one worker process, starts it with hermetic `GIT_*` settings, and fails any unit whose changes outlive it with `[test-hygiene/global-state]` before restoring the baseline. A root-level `after()` runs only at the end of the worker, so restore in `t.after()` or a `describe`-level `after()`. Prefer per-call `env` objects, and use `realpathSync` (`/private/tmp/...` on macOS) when overriding `SVEGA_CACHE_DIR`.
   - Run `git add -N <new-file>` before `npm test` so `src/phase5-mutants.test.ts` (`git ls-files` snapshot build) sees newly created tracked candidates, and keep `src/phase5-mutants.test.ts`'s top-level `test()` count aligned with `scripts/run-tests.mjs` 4-core Wave-1 isolation.

## Repository-specific operational boundaries

- **`dist/**/*.test.js` vs `apps/dashboard/*.test.mjs`**: `collectWorkingTreeTestInventory` recognizes both `src/**/*.test.ts` and `apps/dashboard/*.test.mjs` for structural `sourceBytes`/`moduleBytes` checks, whereas `scripts/run-tests.mjs` executes and runtime-meters `dist/**/*.test.js` (and `scripts/self-gate.mjs` restricts `legacyUnits` keys to `src/**/*.test.ts`).
- **Formal model drift (`formal/manifest.json`)**: Modifying any source listed in `formal/manifest.json` `coveredFiles` (`src/core/work.ts`, `src/core/landing-guard.ts`, `src/core/upgrade-apply.ts`, `src/core/automation-hold.ts`, `src/runners/mission.ts`, `src/core/task-wave-planner.ts`, `src/runners/feature-step.ts`, `src/core/dispatch-state.ts`, `src/core/dispatch-store.ts`) causes `scripts/ci-self-check.mjs` to fail with `driftStatus=drift` unless `syncedCommitSha` is anchored to an ancestor commit (and re-anchored if squash-merged). Prefer test-side or non-covered helper changes when graduating legacy tests.
- **Graduating or tightening legacy units**:
  1. Measure full-suite usage with `SVEGA_MEASURE_BUDGET_PATH=/private/tmp/budget-dump.json npm test`.
  2. Before lowering any `newUnitDefaults` field, explicitly pin `limits.<metric>` (`<=` the prior inherited default) on any remaining `legacyUnits` entry that omitted that field and exceeds the new default.
  3. Delete graduated entries from `legacyUnits`, lower `ratchetCeilings` in `scripts/test-budget-baseline.json`, and lower `PINNED_MAX_LEGACY_*` in `scripts/self-gate.mjs` together.
