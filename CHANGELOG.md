# Changelog

This file records user-visible changes to `@sendatz/vega`. [Keep a Changelog format](https://keepachangelog.com/en/1.1.0/)

## [Unreleased]

## [0.6.2] - 2026-12-30

### Changed

- Rewrote `README.md` and `README.ja.md` around deterministic autonomous software outcome loops inspired by Lauren Tan (`poteto`), the Inverted Pyramid of Trust, the division of responsibilities with `pstack` (`/poteto-mode`), the five-stage outcome loop, and executable CLI examples (#1160, #1161).
- Restored the Inverted Pyramid constraint hierarchy and `pstack` separation of responsibilities in `docs/architecture/inverted-pyramid-redesign.md` and updated `package.json` `description` (#1162).

## [0.6.1] - 2026-12-29

### Added

- `svega task reproduce` can register two fixed tests for a change with `--existing-test` and `--requirement-test`. On the original code, the existing test must pass and the requirement test must fail at least one assertion. Both tests must then pass completely on the change (#1135 through #1147).

### Changed

- Git, Node.js and GitHub test helpers are now split by use, so CLI test fixtures can load only the helpers they need (#1148, #1149, #1150, #1151, #1152, #1153, #1154, #1155, #1156, #1157, #1158). Across 1,086 test files, the smallest margin under the unchanged 12 MiB module limit went from 85 to 23,465 bytes.

## [0.6.0] - 2026-12-28

### Added

- Attended `svega task merge <id> --merge-commit` (preview with `svega task check-merge <id> --merge-commit`) creates a merge commit. Use it when the reviewed commit SHA must stay in target branch history, such as for a model `syncedCommitSha` anchor. Squash remains the default. It is refused with `--auto-merge`, `--merge-queue`, `--risk-auto`, `--stacked` or `--mode stack`, and `task merge` stops if a merge queue is required or cannot be ruled out (#888).
- The local Vega Dashboard (source repository) adds Windows job timing charts. It loads history in bounded amounts, saves job timing data and fetches missing attempts while the charts are visible (#1003, #1005, #1006, #1007, #1009).

### Changed

- **Migration:** in `svega agents economics --json`, `economics[].totalCostUsd` and `economics[].averageCostUsd` can now be `null`, so handle that before doing arithmetic. The total is `null` unless every run is priced. The average covers priced runs and is `null` only when none are. A measured zero stays `0` (#893).
- `svega test-ui` commands now time out after 30 minutes by default; set `verify.timeoutMs` (positive integer, milliseconds) to change it. A timeout is an error even if the command then exits `0` (#885). TypeScript checks run through an injected executor likewise fail when it reports `timedOut: true` with exit `0` (#886).
- **Migration** for unattended merges (`--risk-auto`, `--auto-merge`, `--merge-queue`). A candidate now needs matched required features that are opted in through `SVEGA_UNATTENDED_FEATURES`, even when its `testBudget` receipt is valid. For a candidate with a valid, current budget proof and an empty effective `verify.featureMap`, `svega pr check-features --pr <n> --mode shadow --json` lists `no-required-features`. Either have a person merge it without those three flags, or map every touched path to a `required: true` feature with a trusted driver, opt in each required feature through `SVEGA_UNATTENDED_FEATURES` and verify again before resuming. A budget receipt does not prove behavior. Attended merges and budget verification are unchanged. See [the migration steps](https://github.com/Sendatz/vega/blob/v0.6.0/docs/architecture/verified-changes.md#budget-only-admission-gap) (#1111, #1114).
- **Migration** for Windows. Bounded verification commands (including `svega test-ui`), generic checks, configured test commands and observed Node test units now run in a Job Object that Vega owns, set up through the system Windows PowerShell. Its startup consumes part of the command's deadline. If the job cannot be set up, Vega does not fall back to launching the command without it (#1120, #1121, #1124, #1126, #1129, #1131, #1132).
- When `testBudget` measures Node test units, Vega now reclaims the foreground child processes of each unit and limits each output stream to 16 MiB per unit. An interrupted, timed-out or oversized unit fails the measurement (#1132).
- Branch and tree setup code that only tests use is now split from production Git code. Production uses the installed Git for operations that the in-process Git does not support, and stops on an interrupted write (#1096, #1097, #1107, #1108).
- The bundled Vega skill now requires every role to clean up its disposable resources. The repository test runner removes per-run test caches and checks the built test suites against their sources (#972, #973, #987).
- A scope decision now applies only to the exact version that was reviewed (#956).

### Fixed

- Invalid reports and timeouts no longer count as success (#873, #880, #881).
- On Linux and macOS, Vega now cleans up the foreground process group of commands it supervises. Cleanup of detached child processes is still not guaranteed (#1112, #1115, #1118).
- On Linux, Vega now compares the boot, PID namespace and process start time to detect a reused PID. When ownership is uncertain, including after a reboot, the check stays held and Vega does not kill processes across the system (#1113).
- If the test measurement observer fails during setup, Vega now lets running test units finish before it reports the failure (#1130).

## [0.5.3] - 2026-12-24

### Added

- `svega pack update <id-or-dir> --from <file|-> [--dry-run] [--force]` validates candidate manifests and assets, publishes the cache snapshot, writes `svega-pack.json`, and updates the pinned SHA-256 in `packs.json` in one command. `svega pack sync [<pack-id>] [--update-checksum]` refreshes or re-pins a single registered pack (#870).
- A cross-repository comparison section (`#/analytics?section=repos`) and a read-only `compare_repositories` Ask Vega tool (`repos-compare` topic and chart) in the local Vega Dashboard (source repository) (#867).

### Changed

- `scripts/run-tests.mjs` now checks and restores `process.platform` and `process.env` between test units (`[test-hygiene/global-state]`). `pack-sources.test.js` and case 1 of `generic-entry-evidence.test.js` now run on `windows-latest` CI (#871).
- `tsconfig.json` now sets `"noImplicitReturns": true`, which brings the `tsconfig-strictness` score of `svega doctor` to `100/100` (#869).

### Fixed

- A Policy Pack that fails to resolve, for example on SHA-256 drift, no longer blocks a repository when the hash-verified snapshot taken at registration proves that the pack does not apply there. Resolution still fails closed when the pack matches the repository, `.svega.json` requests it, an active pack extends it, or it has no verified snapshot (#870).
- `runTsJsTest` and `svega test` now enforce the Repository Trust boundary. They refuse to run the `package.json` `scripts.test` script or repository-local test binaries when trust is `untrusted` or `changed` (#868).
- `suppression-audit` now rejects symlinked parent directories that lead outside the canonical worktree root, and `scout` reads each file through a single `O_NOFOLLOW` descriptor (#866).
- The Terraform runner now limits each subprocess with a default `timeoutMs` of `120_000` ms, removes receipt-signing keys from the environment, and resolves Windows `.cmd` and `.bat` shims. `architecture-function-shape` now emits full 64-hex SHA-256 digests (#865).

## [0.5.2] - 2026-12-24

### Added

- Prometheus `/metrics` Phase 3-6 gauges and Grafana panels in the local Vega Dashboard (source repository): `vega_automation_hold_active`, `vega_active_automation_holds`, `vega_human_intervention_*`, mature-cohort `vega_regression_*`, `vega_cost_per_success_usd`, `vega_failed_retry_cost_usd`, `vega_shift_left_rate_percent`, `vega_defense_catches`, and `vega_metrics_source_available` for `interventions`, `regressions`, `executions` and `holds`. Absent feeds are omitted instead of reported as `0` (#857).
- Multi-repository selection and cross-project comparison in the local Vega Dashboard (source repository): `--repos` / `VEGA_REPOS`, `GET /api/v2/repos`, `?repo=<id>` request scoping with `404` on unknown IDs and per-URL ETags, `GET /api/v2/repos/compare` with a shared window, `staleMinutes` and SLO settings and a `nativeSettingsDiffers` flag, and a TopBar repository switcher (#863).

### Changed

- `formal-concurrency.test.js`, `feature-driver-clock.test.js` and `feature-driver.test.js` now run on `windows-latest` CI, after `defaultFormalExecutor` started resolving Windows `.cmd` shims through `resolveCommandLaunch` (#862).

### Fixed

- The remote batch CI rollup treats completed `NEUTRAL` and `SKIPPED` check runs as non-failing, and `cli-post-merge` strips or rejects Unicode bidi and control/format characters (#858).
- Policy Pack `blockedCommands` now apply recursively to nested shell invocations (`sh -c`, `bash -lc`, wrappers and command chains), and `scripts/release-audit.mjs` rejects NUL-byte content evasion and non-regular tarball entries such as symlinks, hardlinks and special files (#860).
- Windows command lookup checks every `PATH`-cased environment key in mixed environments, and unsafe-filename guards for Git and pack archives reject `CONIN$`, `CONOUT$`, device stems with trailing spaces or dots, and superscript `COM¹`-`³` / `LPT¹`-`³` (#859).
- Windows lock acquisition and release retry transient `EPERM`, `EACCES` and `EBUSY` directory contention a bounded number of times without masking permanent filesystem errors, and repeated `process.platform` overrides in unit tests restore the original platform (#861).

## [0.5.1] - 2026-12-24

### Added

- Declarative Policy Pack `architecture` boundary gate in `svega check`: `modules` and `rules` with `locked`, `default` or `advisory` enforcement, listed by `svega pack show-active` and counted as an `architecture` capability in the readiness report.
- Native Windows (`win32`) support across the CLI (#6): in-process Git, tar and candidate materialization, memoized `PATH` × `PATHEXT` command lookup, harness installers and process-tree teardown, with `windows-latest` CI and release smoke checks.
- `svega task split <id>` creates child tasks after a review marks a task for splitting.
- `svega task intervention`, `svega task record-regression` and `svega task regressions` record human interventions and post-merge regressions.
- Local Vega Dashboard (source repository): Live Factory panel, economics and evolution analytics, bounded read-only Ask Vega investigative tools, human-reviewed structured governance proposals with a before/after recurrence comparison once the linked task merges, and opt-in in-dashboard notifications.

### Changed

- `svega task run-checks` now blocks changes above a hard ceiling of changed lines (600 by default, set with `--hard-max-diff-lines`) and requires a split.
- The release workflow smoke-tests the tarball on `ubuntu-latest` and `windows-latest`, attaches the `.tgz` to the GitHub Release, and publishes to npm only when the `NPM_PUBLISH_ENABLED` repository variable is `true`.

### Fixed

- Windows: policy-pack and cache paths given in `8.3` short form now resolve to the same location, `EPERM`/`EACCES` contention on locks and pack snapshots is handled, explicit POSIX paths stay POSIX, and `cmd.exe` shell commands are passed verbatim.
- An `architecture` policy without modules no longer counts as a configured or locked gate in the readiness report.

## [0.5.0] - 2026-12-22

### Added

- Deterministic test budgets (`testBudget`) that meter test size and runtime effects without wall-clock limits, with `svega pr verify-budget` and `svega pr check-budget`. This repository holds new test units to zero subprocess, worker, timer, blocking-wait and network effects (`newUnitDefaults`) and only lets `scripts/test-budget-baseline.json` tighten.
- Verified Changes admission: `svega pr verify-features` and `svega pr check-features`, signed admission required for unattended PR and task landings, post-merge holds with `svega pr list-holds` and `svega pr resolve-hold`.
- `svega audit-architecture --policy <json-file> --base <rev> [--head <rev>]` audits architecture rules between two committed revisions.
- Validated scope decisions on review (`svega task record-review --scope-target <key> --scope-decision <approve|split> --scope-reason <text>`). A task marked for splitting stays out of the implementation and approval loop.
- Task check results now carry a runtime build-identity receipt, kept in task history.
- Execution charge tracking: `svega agents record-execution <file>` and `svega agents executions` report measured, estimated and missing costs separately.
- Independent approval of executable CI configuration: `ci-approval.yml` and `ci-approval-required.yml` check it against `SVEGA_APPROVED_CONFIG_SHA256`.
- Completed standalone and task test modes record private timings in `test-timings.jsonl`.
- An optional Vega Dashboard served on local loopback only, available from the source repository (`apps/dashboard`).
- `svega agents compare --input <path>` compares recorded model trials from a JSON file. It needs all four arms (`low` and `reference` price tiers, each with `legacy` and `hardened` gates) covering the same task, base and repeat set, with one model per price tier and one observation period. It runs no models. A cost field (`implementationUsd`, `verificationUsd` or `ciUsd`) set to `null` makes that arm's total for the field, `totalUsd` and `costPerSuccessUsd` unknown, while leaving the field out is an error.
- `svega pr watch-post-merge <pr> --release-check <name>` advises investigating the release and gives no revert command when every failed check is a named release check. With `--json` the status is `investigate-release`. The command still exits nonzero. A name cannot be both a release check and an expected check.

### Changed

- This repository's full test suite runs 8.1x faster, with scheduling tuned for cold CI and an incremental `npm run test:changed`.

### Fixed

- Policy exceptions are rechecked for authorization and policy identity before review is invited, and any landing preview involving an exception requires human review.
- `svega task next` now asks for a fresh independent review when no recorded review applies to the current change, for example after the approved base moves.
- The dependency-cruiser check in `svega check` now finds both CLI filenames, `dependency-cruise.mjs` and `dependency-cruiser.mjs`, and picks the nearest installation found from the repository root before falling back to the one available to Vega.
- Read-only lookups such as `svega doctor` can now reopen a local archive rule set that Vega already resolved, including after the archive file moves. The archive contents must be unchanged.
- `svega task plan-waves` now compares owned paths after normalizing separators, dot segments, letter case and Unicode form. A task with an absolute or parent-traversing path gets its own wave.
- `svega agents economics --recommend` now ranks a target by average cost only when every one of its recorded runs has a cost.

## [0.4.1] - 2026-12-12

### Fixed

- Release workflow changelog extraction (`.github/workflows/release.yml`): replaced the multiline regex that matched empty bodies with a heading-slice extractor handling LF/CRLF and EOF sections cleanly.

## [0.4.0] - 2026-12-12

### Added

- Risk-tiered unattended landing (`svega task check-merge` risk tiering and `svega task merge --risk-auto`) that blocks medium/high-risk changes before calling GitHub, plus post-merge CI monitoring (`svega pr watch-post-merge <pr> [--expected-check <name>]`) with automatic revert recommendations.
- Parallel task wave planning (`svega task plan-waves --tasks <file|->`) with dependency DAG ordering and directory-prefix overlap detection, plus scope-budget review advisories (`needs-ai-scope-review`) in `svega task run-checks`.
- Model routing economics: automatic `ModelRunSample` recording on `svega task record-review` and mission runs into `$SVEGA_CACHE_DIR`, default cache-store reading in `svega agents economics`, and opt-in cost-aware target selection via `svega select-agent --economics`.
- Structured agent fix feedback (`formatAgentFixFeedback`) injected into `svega check --agent-feedback`, `svega task run-checks` failures, and headless mission retries while preserving all non-line failures.
- Pattern rule synthesis, backtesting, and verified promotion (`svega pack synth-rule --id <rule-id> --pattern <text> --reason <text> [--samples <path> [--promote <pack-dir>]]`) with external-manifest-only, shared-lock, multi-pin verification, and full-mode rollback guards.
- Repository foundation diagnostics (`tsconfig-strictness` and `repo-hygiene` checks in `svega doctor`) and GitHub ruleset export (`svega pr export-ruleset`).
- Updated `skills/svega/discipline.md` (14-line contract) and playbooks (`setup`, `change`, `parallel-tasks`, `merge-pr`, `prevent-recurring-issues`) integrating all new workflow commands out of the box.

### Fixed

- `post-merge-watch` now requires explicit healthy conclusions instead of treating `completed` + `null` as healthy, and `watch-post-merge` projects only `{name, status, conclusion}` via `--jq` to prevent 1 MiB pagination truncation.
- `assessLandingRiskFromDiff` is now status-aware and rename-aware (deleted test files no longer count as test coverage; renamed lockfiles trigger lockfile risk).
- `task-wave-planner` now catches non-slash directory prefix overlaps (`src/core` vs `src/core/landing.ts`), enforces unique non-blank IDs, and respects `dependsOn` ordering.
- `routing-economics` deduplicates by `(runId, jobId, attempt)` cleanly and breaks ties by measured cost without treating missing costs as zero.

## [0.3.2] - 2026-12-10

### Added

- First-class Devin CLI harness support (`devin`): detects `~/.config/devin`, installs/upgrades/removes `PreToolUse` (`exec`, `edit`, `write`, `create_file`, `delete_file`, `apply_patch`) and `SessionStart` hooks in `~/.config/devin/config.json` while preserving existing keys byte-identically, installs bundled skills, and parses `exec`/`create_file` in `svega hook devin`.
- Repository trust inheritance across verified linked Git worktrees: linked worktrees sharing the same repository and identical executable-config SHA-256 hash inherit trust automatically from the primary checkout, hardened with `.git/worktrees/<name>/gitdir` backlink verification against `.git` symlink and `gitdir:` spoofing.
- Repository-owned Quint formal models under `formal/` (`task-lifecycle` and `upgrade-reconciler`) with witness tests and broken mutants.

### Fixed

- OpenCode v2 (`v2.2.5+`) plugin compatibility: `svega-safety.js` now exports the v2 default plugin definition (`{ id: 'svega-safety', async setup(ctx) }`) registering `ctx.tool.hook('execute.before', ...)` for `bash`, `shell`, `write`, `edit`, and `apply_patch` while keeping the v1 named export and automatic in-place upgrade from legacy v1 files.
- Actionable Apalache warm-up hint when `quint verify` times out (without altering `quint test` witness timeouts).
- Explicit orchestrator worker cleanup instructions in `skills/svega/SKILL.md` and playbooks so finished or superseded worker sessions do not accumulate.

## [0.3.1] - 2026-12-09

### Added

- Convergent upgrade reconciler (Spec 09): single-source `Observe -> Decide -> Execute -> Verify` planning and apply (`src/core/upgrade-apply.ts`) with post-apply convergence verification so `svega upgrade --apply` never reports `Nothing to upgrade.` while manual, stale, or failed items remain.
- Content-addressed skill tree fingerprinting (`skill-tree-v1`) with 3-way managed-copy comparison (auto-refreshing same-semver nested skill updates while preserving user-edited copies as manual) and semantic hook verification (`hook-spec-v1`) across all coding tools.
- Explicit read-only upstream version check: `svega upgrade --check-remote [--channel github-main|npm-latest]`.

### Fixed

- Unified exclusive repository binding (`isExclusiveRepoBinding`) across `doctor`, `pack generate`, and `upgrade`, eliminating phantom `1 item behind` / `Nothing to upgrade.` contradictions for short-name (`repos: ["search"]`), wildcard (`repos: ["org/*"]`), and selectorless packs.

## [0.3.0] - 2026-12-08

### Added

- Practical Quint formal verification (Spec 08): zero-exec model catalog (`src/core/model-catalog.ts`) unioning repository `formal/`, `repositoryModelDirs`, and pack `formalDir`; automatic model selection on covered files in `svega check` and `svega task run-checks`; advisory vs `requiredModelChecks` enforcement; positive `witnessTest` + `*.broken.qnt` mutant verification; safe external `quint` resolution; zero-noise `doctor` and `status` reporting; `svega pack generate --model-hints`; and `skills/svega/references/model-checks.md`.
- AI-driven automatic upgrades: `svega context --json` exposes `upgrade` status so `/svega` auto-applies `svega upgrade --apply` when local hooks, skills, or rule files are behind, and `/svega update` updates the CLI, runs `svega upgrade --apply`, and runs `svega doctor`.
- Convergent upgrade reconciliation, content-addressed skill tree fingerprinting (`skill-tree-v1`) with 3-way local-edit preservation, semantic hook and OpenCode plugin verification (`hook-spec-v1`), and explicit read-only upstream discovery via `svega upgrade --check-remote [--channel <github-main|npm-latest>]`.
- Direct GitHub npm install support via `"prepare": "npm run build"` (`npm install -g github:Sendatz/vega`).

### Changed

- Plain-language CLI and docs overhaul (Spec 07): 7 canonical primary commands (`init`, `doctor`, `status`, `check`, `pack`, `trust`, `task`), `task-N` IDs with titles, plain-language stages and stop reasons, canonical `pack` command aligned with `~/.config/svega/packs/` and `svega-pack.json` (with `rules` and v0.1 names kept as compatibility aliases), and lockstep bilingual `README.md` / `README.ja.md`.
- Serialized concurrent `git worktree` mutations per repository cache with linked-worktree and dangling-symlink zero-write guards.

## [0.2.0] - 2026-12-08

### Added

- `svega task`: track each bug fix or change through recorded evidence and observed Git and pull request state (`add`, `reproduce`, `run-checks`, `record-review`, `check-merge`, `merge`, `status`, `next`, `stop`), using `task-N` IDs and displaying titles alongside IDs.
- `svega pack generate`: preview a project rule set from repository scripts, CI workflows, conventions, and Git history without running repository commands (with optional `--model-hints` for review-only model suggestions); `--apply` writes, pins the checksum, approves the source, and records existing findings.
- Automatic Quint model selection on covered files across `svega check` and `svega task run-checks`, with `repositoryModelDirs`, `requiredModelChecks`, and per-spec `witnessTest` support plus the authoring and review guide in `skills/svega/references/model-checks.md`.
- `svega pack export-shared`: create a standalone shareable copy of a rule set for a team or organization and print teammate registration commands.
- `filePatternChecks` and `svega pack add-pattern-check`: in-process literal and regex pattern checks on changed files with structural ReDoS validation and checksum updates.
- `guard.requirePassingReview`: the `PreToolUse` hook blocks `gh pr merge`, `gh api .../pulls/<n>/merge -X PUT`, and direct `git push` to protected branches without a valid independent review.
- `SessionStart` reminder (`svega hook session-start <claude|codex|gemini>`) for repositories using only built-in checks or awaiting command approval or upgrade attention (disable with `SVEGA_SESSION_REMINDER=off` or legacy `SVEGA_SESSION_NUDGE=off`).
- `verify.targets`: declare verification targets (`web`, `api`, `cli`, `library`) with `startCommand` and `checkInstructions` for reviewers.
- Check setup levels (`built-in-only`, `custom-configured`, `shared-rules-locked`) across `svega check`, `svega context`, `svega status`, and bare `svega` inside a Git repository, reporting configured checks, skipped checks with reasons, excluded `package.json`/CI commands, and the next action.
- Explicit `SKIP` status for checks that ran on zero input (`tsc`/`vue-tsc` with no config, code rule checks when preset is `off`, and `js-syntax` when no JS files changed).
- Built-in `node --check` syntax check (`js-syntax`) for `generic` stack repositories on changed `.js`/`.mjs`/`.cjs` files.
- Non-blocking UI-change verification reminders in `svega check` when UI files change.
- Grouped 7-command default `svega --help`, `svega help --all`, `svega help <command>`, `svega status` (and bare `svega` inside a Git repository), and `svega upgrade [--apply]`.
- Explicit `svega pack register <source> --trust` option for registering and approving a reviewed local external rule source in one step.
- `execution.spawn` guidance in `svega context --json` and concrete next-step guidance in `svega init` and `svega doctor`.
- Release automation: `scripts/tarball-smoke.mjs`, `scripts/release-audit.mjs`, and tag-triggered OIDC provenance `.github/workflows/release.yml`.

### Changed

- Plain-language CLI vocabulary: `svega --help` shows seven primary commands (`init`, `doctor`, `status`, `check`, `pack`, `trust`, `task`). `svega help --all` groups all commands under `Setup`, `Repository`, `Checks`, `Tasks`, `Automation`, and `Advanced`.
- Canonical v0.2 rule file keys: `guard.requirePassingReview`, `filePatternChecks` (at manifest root), `verify.targets` (`startCommand`, `checkInstructions`), and `minVegaVersion`. Existing 0.1 manifests remain valid without changes.
- `svega pack create` defaults to `~/.config/svega/packs/<id>/svega-pack.json` and requires a repository selector for `--scope project` (inferred inside a Git repository or passed with `--match-repo`).
- Command approval and SHA-256 mismatch errors print a copy-paste recovery command, and `svega trust status` reports unapproved rule sets alongside repository configuration approval.
- `svega job-run prepare` and `svega job-run run` require a reviewer distinct from the implementer by default (pass `--allow-same-verifier` to opt out).
- `svega test-ui` prints `Verify ` instead of `Playwright ` when running a custom `verify.command` without a Playwright config.
- Rewrote `skills/svega/` in plain language: router (`SKILL.md`), worker rules (`worker.md`), standalone habits (`discipline.md`), seven task instruction files (`setup.md`, `bug-fix.md`, `change.md`, `parallel-tasks.md`, `review-change.md`, `merge-pr.md`, `prevent-recurring-issues.md`), CLI reference (`references/cli.md`), model checks guide (`references/model-checks.md`), and rule set templates (`references/pack-templates.md`).
- Updated `svega-autopilot` and `svega-verify` to thin aliases pointing into `skills/svega/`.

### Breaking changes and command mapping

- Removed the earlier 0.1 parallel-task report subcommand under `svega fleet`; use `svega parallel-tasks summary` or `svega fleet summary` instead.
- Other 0.1 command spellings remain accepted as compatibility aliases:

| Previous command | Canonical 0.2 command |
| --- | --- |
| `svega work <add\|repro\|gate\|verdict\|land\|status\|next\|stop>` | `svega task <add\|reproduce\|run-checks\|record-review\|check-merge\|merge\|status\|next\|stop>` |
| `svega pack <bootstrap\|init\|promote\|add-rule\|add\|remove\|explain\|test-guard>` | `svega pack <generate\|create\|export-shared\|add-pattern-check\|register\|unregister\|show-active\|test-restriction>` (canonical `pack` with clearer subcommands; `svega rules` also accepted) |
| `svega evolve <mine\|apply\|audit-prose>` | `svega pack <find-recurring-issues\|add-suggestions\|find-covered-instructions>` |
| `svega install` | `svega integrations` |
| `svega verify` / `svega contract` / `svega formal` | `svega test-ui` / `svega check-api` / `svega check-model` |
| `svega scope` / `svega extend` | `svega repositories` / `svega extensions` |
| `svega digest` / `svega log` | `svega run-summary` / `svega check-history` |
| `svega route` / `svega run` / `svega batch` | `svega select-agent` / `svega run-agent` / `svega run-jobs` |
| `svega scout` / `ticket-harvester` / `impact-scout` | `svega suggest-tasks --source <bugs\|tickets\|maintenance\|impact>` |
| `svega nightly-audit` / `svega nightly-fix` | `svega check --full` / `svega fix-suggestions` |
| `svega orchestrators` | `svega worker-tools` |
| `svega verdict` / `svega land` | `svega pr <record-review\|check-review\|list-reviews\|approve-rule-change\|check-merge\|merge>` |
| `svega mission` / `svega fleet` | `svega job-run` / `svega parallel-tasks` |

### Deprecated

- `svega-pack`, `svega-evolve`, and `svega-help` are deprecated user-only aliases (`disable-model-invocation: true`). Use `/svega set up`, `/svega make this a rule`, or ask `/svega` directly instead.

### Security

- `svega pack generate` preview executes nothing from the repository; `--apply` is the explicit approval step.
- `filePatternChecks` evaluate in-process without spawning shell commands and reject unsafe regex structures (nested quantifiers, quantified alternations, backreferences, and patterns over 512 characters).
- `svega task reproduce` commands run without review-signing keys in their environment.

## [0.1.0] - 2026-12-06

### Added

- Initial Apache-2.0 release of the `svega` CLI.
- External checks with Git baselines, suppression checks, and dedicated test, browser, OpenAPI, and formal model verification commands.
- Layered rule sets (`svega-pack.json`) with locked shared rules, pluggable sources, and SHA-256 command approvals.
- Coding-tool skills, safety hooks, automatic `pstack` detection, and native and worktree-manager agent routing.
- Isolated implementer/reviewer runs with task suggestions, noninteractive runs, execution summaries, and schedule generation.
- Review history with patch ID carry across rebases, separate rule-change approvals, and optional signed review records.
- Full and dependent-PR merge checks. Full merges confirm merge-queue status with GitHub.
- Parallel-task tracking with shared repository state across linked worktrees.
- Recurring-issue analysis from commit history and prose-coverage checks for existing rules.
- Rule validation (`svega pack validate`) checking assets and path containment without executing commands.
- English and Japanese guides, contribution and security policies, and a CI workflow for Linux and macOS (native Windows support tracked in [#6](https://github.com/Sendatz/vega/issues/6)).
