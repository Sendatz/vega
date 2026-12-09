# Spec 09: Convergent Upgrade Architecture

**Design decision for `@sendatz/vega` 0.3.0.** Make local upgrade a reconciliation of observed files against the running installation. Construct each proposed change once, including its preconditions, exact effects, and verification criteria. Preview describes that change. Apply executes it, reads the resulting files, and computes a fresh plan. Only a complete final observation can establish that the selected scope is current. Checking for a newer Vega executable is a separate, explicitly requested operation.

## 1. Diagnosis of v0.3.0 false-success failures

Three real failure modes in v0.3.0 caused `svega status`, `svega upgrade`, and `svega upgrade --apply` to contradict each other:

| Input | v0.3.0 preview | v0.3.0 apply (exit 0) | Fresh preview |
|---|---|---|---|
| In `acme/search`, `match.repos = ["search"]` | One `pack-bootstrap-drift`, one `refresh-bootstrap` | `Vega v0.3.0 — Nothing to upgrade.` | Same finding |
| Same, `match.repos = ["acme/*"]` | Same | Same | Same finding |
| Outside Git, local project rule set with no selector | One `pack-missing-match`, zero actions | Same | Same finding |

Root causes:
1. **Split applicability vs write-binding rules**: `inspectUpgradeState` used `matchesPack` (which matches bare short names, wildcards, org/stack/file selectors) to decide whether to scan a repo for bootstrap drift, while `cli.ts` and `buildBootstrapManifest` required exact overlap with `proposal.repo.matchRepos` (`org/name`). Wildcards and short names therefore emitted phantom `pack-bootstrap-drift` findings that apply silently skipped.
2. **Duplicate decision tree in `cli.ts`**: `upgrade()` re-ran `initDrift`, `harnessesOutdated`, `migratePackManifest`, `scanRepository`, and `bootstrapCompatible` independently of the planned `UpgradePlan`, allowing preview and apply to diverge.
3. **Raw proposal count instead of semantic delta**: `diagnosePackUpgrade` counted raw `proposal.items` (`auto && new`) instead of building the actual delta on the migrated manifest (`buildBootstrapManifest`).
4. **False-clean formatting and exit code 0**: `formatUpgradeApplyText` printed `Nothing to upgrade.` and `next: none — Vega is up to date` whenever `applied.length === 0 && skipped.length === 0`, even when manual findings remained unresolved, and `upgrade --apply` exited `0`.
5. **Swallowed observation errors & implicit outside-Git sweep**: `inspectUpgradeState` swallowed corrupted `packs.json` registries and pack read errors, and swept arbitrary registered packs outside Git without `--all-packs`.
6. **Conflated future schema and runtime floor**: A future manifest schema version emitted `pack-min-version-unsatisfied` instead of a distinct `pack-schema-future` diagnostic.

## 2. One reconciliation contract

The public operation takes an explicit scope, skip flags, and installation identity. The private plan includes validated mutation payloads. A JSON preview is a description, never an executable input. Running apply independently plans from fresh local state while holding the writer lock.

Core domain types (`src/types.ts`):

- `UpgradeScope`:
  - `{ kind: 'installation' }`
  - `{ kind: 'repository'; repoSlug: string; worktreeRoot: string }`
  - `{ kind: 'all-packs'; repoSlug?: string; worktreeRoot?: string }`
- `UpgradeAdvice`:
  - `{ kind: 'command'; argv: readonly string[]; command: string; explanation: string }`
  - `{ kind: 'instruction'; text: string }`
- `UpgradeDecision`:
  - `change` (executable unit with `unitId`, `unitKind`, `target`, `summary`, `findings`, `actions`)
  - `manual` (non-auto finding with typed `fix: UpgradeAdvice` and `severity`)
  - `info` (coverage information such as healthy immutable packs)
  - `unavailable` (observation or integrity failure that prevents declaring the scope clean)
- `UpgradeCoverage`: `{ selected, inspected, excluded, outOfScopePackCount }`
- `UpgradeUnitResult`: `applied` | `already-satisfied` | `stale` | `rolled-back` | `recovery-required` | `failed`
- `UpgradeApplyOutcome`: `'clean' | 'needs-attention' | 'incomplete' | 'failed'`
- `UpgradeReconciliation`: `{ scope, coverage, decisions, autoCount, manualCount, unavailableCount, infoCount, digest }`

Reconciliation lifecycle:

1. **Observe**: Capture global settings, pack registry (never swallowing corruption), raw manifests and verified SHA-256 pins, binding evidence, bootstrap state, repository scan inputs, and harness statuses.
2. **Decide**: Pure planning produces `UpgradePlan` (with `reconciliation`) plus 1-to-1 `PreparedUpgradeUnit` payloads. Every auto-fixable finding belongs to exactly one executable unit. Legacy `plan.actions` contains **only** executable non-skip actions so callers checking `!upToDate && actions.length > 0` never trigger a skip-only apply.
3. **Execute**: `executeUpgradeReconciliation` runs only the prepared `change` units through an exhaustive switch—zero second decision tree. Each unit checks preconditions/pins before writing and rolls back on failure.
4. **Verify**: After executing units, re-observe the exact same scope and options to produce `after`. Classify `outcome`:
   - `'clean'`: zero failed/stale/rolled-back units, zero remaining `change`, `manual`, or `unavailable` items, and `after.upToDate === true`.
   - `'needs-attention'`: no unit failed, but `after` still has `manual` or `unavailable` items.
   - `'incomplete'`: a unit was `stale` or `after` still has residual `change` units (non-convergence).
   - `'failed'`: a unit failed, rolled back, or requires recovery.
5. **Render & Exit**: `formatUpgradeApplyText` must **never** print `Nothing to upgrade.` or `Vega is up to date` unless `outcome === 'clean'`. `svega upgrade --apply` exits `0` only on `outcome === 'clean'`, and `1` otherwise.

## 3. Scope selection and exclusive repository binding

| Invocation | Installation and rule sets examined | Repository-derived bootstrap writes |
|---|---|---|
| Inside Git, default | Installation + applicable registrations for this repository + unresolved registrations. | Only for local-external `project`-scope packs with an exclusive binding to this repository. |
| Outside Git, default | Installation only. Reports `outOfScopePackCount` and prints `Use --cwd to check a repository, or --all-packs to check registered rule sets.` | None. |
| `--all-packs`, outside Git | Installation + all registrations. Selectorless project packs are reported as `manual`. | None. |
| `--all-packs`, inside Git | Installation + all registrations. Never infers missing selectors from `cwd`. | Only for packs with an exclusive binding to the current repository. |

**Exclusive binding rule (`isExclusiveRepoBinding`)**: Policy applicability (`matchesPack`) and permission to write repository-specific bootstrap defaults are distinct decisions. A pack has an exclusive binding to a repository if and only if:
- Both `manifest.scope` and effective `registration.scope` are `'project'`.
- `manifest.match` specifies `repos` with length `1` and no other match selectors (`orgs`, `paths`, `stacks`, `dependencies`, `files`).
- The single `repos[0]` entry has no glob wildcards (`*`, `?`, `[`, `]`) and equals the canonical repository selector (`org/name` when the repository has an org; bare `name` only when originless).

`buildBootstrapManifest` enforces this same `isExclusiveRepoBinding` helper at its public boundary.

**Semantic-delta planning**: For eligible local-external packs, `inspectUpgradeState` runs `migratePackManifest` in memory first, then checks `isExclusiveRepoBinding` on the migrated manifest, then runs `scanRepository` and `buildBootstrapManifest(proposal, { include: [], exclude: [] }, ...)` to compute `built.written`. `pack-bootstrap-drift` is emitted if and only if `built.written.length > 0`.

## 4. Cross-surface parity

All user-facing surfaces read from the same `UpgradePlan` and `reconciliation` summary:
- `svega upgrade` (preview): read-only, offline, prints scope/findings/actions/next; exits `0` on completed observation, `1` on incomplete observation (`unavailableCount > 0`).
- `svega upgrade --apply`: executes prepared units via `executeUpgradeReconciliation`, re-verifies `after`, prints outcome and remaining manual/failed items, exits `0` iff `outcome === 'clean'`.
- `svega status`: distinguishes auto-fixable updates (`run svega upgrade --apply`) from manual-only findings (prints the concrete manual fix command, never `run svega upgrade` when apply cannot fix it).
- `svega doctor`: uses the same `inspectUpgradeState` snapshot for its `upgrade` check.
- `svega context --json`: exposes `upgrade` with `reconciliation` and executable-only `actions`.
- `svega hook session-start`: uses the same `UpgradePlan` within its 2 s budget, distinguishing auto updates from manual-only findings.

## 5. Phased delivery

- **PR 1 (this spec)**: Convergent reconciler types, single `isExclusiveRepoBinding` helper, semantic-delta planning, split `pack-schema-future`, `executeUpgradeReconciliation` with post-apply verification, strict exit codes and truthful formatting, and parity across all CLI surfaces.
- **PR 2 (follow-up)**: Content-addressed desired-state verification for skills/hooks/plugins, journaled multi-file crash recovery, and opt-in `--check-remote` upstream discovery.
