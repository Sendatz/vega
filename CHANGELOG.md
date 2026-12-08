# Changelog

This file records user-visible changes to `@sendatz/vega`. [Keep a Changelog format](https://keepachangelog.com/en/1.1.0/)

## [0.2.0] - 2026-12-08

### Added

- `svega work`: one proof-driven state machine per piece of work (`add`, `repro`, `gate`, `verdict`, `land`, `status`, `next`, `stop`). Stages advance only through recorded proof or observed Git and pull-request state.
- `svega pack bootstrap`: proposes a project Policy Pack from the repository's own scripts, CI workflows, conventions, and Git history; `--apply` writes, pins, trusts, and baselines it atomically.
- `svega pack promote`: bundles a project pack for a team or organization and prints the teammate install commands.
- `guard.patternChecks` and `svega pack add-rule`: trust-free declarative regex rules evaluated in-process on changed files with structural ReDoS checks and automatic SHA-256 re-pinning.
- `guard.requireLandingVerdict`: the PreToolUse hook refuses `gh pr merge`, `gh api .../pulls/<n>/merge -X PUT`, and direct `git push` to protected branches without a valid independent verdict.
- `SessionStart` nudge (`svega hook session-start <claude|codex|gemini>`) for repositories with no applicable Policy Pack on Claude Code, Codex, and Gemini CLI (disable with `SVEGA_SESSION_NUDGE=off`).
- `verify.surfaces`: declare how to launch and smoke-test what the repository ships (`web`, `api`, `cli`, `library`).
- Gate readiness evaluation (`bare`, `bootstrapped`, `governed`) across `svega check`, `svega context`, `svega status`, and bare `svega` inside a repository, reporting effective checks, vacuous/skipped checks, ungated `package.json`/CI commands, and the next concrete action.
- Honest `SKIP` status for checks that ran on zero input (`tsc`/`vue-tsc` with no config, `policy` when preset is `off`, and `js-syntax` when no JS files changed).
- Built-in `node --check` syntax check (`js-syntax`) for `generic` stack repositories on changed `.js`/`.mjs`/`.cjs` files.
- Non-blocking UI-change visual verification advisories in `svega check` when UI files change.
- Grouped 7-verb `svega --help`, `svega help --all`, `svega help <command>`, and `svega status` (and bare `svega` inside a Git repository).
- Explicit `svega pack add <source> --trust` opt-in for registering and trusting a reviewed local external pack source in one operation.
- `execution.spawn` instruction in `svega context --json` and concrete `Next:` guidance in `svega init` and `svega doctor`.
- Release automation: `scripts/tarball-smoke.mjs`, `scripts/release-audit.mjs`, and tag-triggered OIDC provenance `.github/workflows/release.yml`.

### Changed

- `svega --help` shows seven primary commands: `init`, `status`, `check`, `pack`, `work`, `trust`, `doctor`. `svega help --all` shows the rest.
- `svega pack init` defaults to `~/.config/svega/packs/<id>/svega-pack.json` and requires a repository selector for `--scope project` (auto-inferred inside a Git repository, or via `--match-repo`).
- Trust and SHA-256 pin errors now end with an actionable `Run: <command>` fix, and `svega trust status` reports blocked packs alongside repository trust.
- `svega mission prepare` and `svega mission run` require a verifier distinct from the builder by default (pass `--allow-same-verifier` to opt out), and mission prompts inject `worker.md`, `discipline.md` / `pstack.skillPath`, and live entry-point verification guidance.
- `svega verify` text output uses `Verify ` instead of `Playwright ` when running a custom `verify.command` without a Playwright config.
- Rewrote `skills/svega/` into an imperative router (`SKILL.md`), worker contract (`worker.md`), standalone discipline (`discipline.md`), seven focused playbooks (`setup`, `change`, `bug-fix`, `fleet`, `verify`, `land`, `evolve`), and a concise CLI reference (`references/cli.md`).
- Converted `svega-autopilot` and `svega-verify` into thin aliases pointing into `skills/svega/`.

### Deprecated

- `fleet`, `mission`, `verdict`, and `land` remain available as plumbing and are hidden from default help. Use `svega work`.
- `svega-pack`, `svega-evolve`, and `svega-help` are now deprecated user-only aliases (`disable-model-invocation: true`). Use `/svega set up`, `/svega make this a rule`, or ask `/svega` directly instead.

### Security

- `svega pack bootstrap` preview executes nothing from the repository; `--apply` is the explicit trust step.
- `guard.patternChecks` evaluate in-process without spawning shell commands and reject unsafe regex structures (nested quantifiers, quantified alternations, backreferences, and patterns over 512 characters).
- `svega work repro` commands run without receipt-signing keys in their environment.

## [0.1.0] - 2026-12-06

### Added

- Initial Apache-2.0 release of the `svega` CLI.
- External verification with Git baselines, suppression auditing, and dedicated test, browser, OpenAPI, and formal verification commands.
- Hierarchical Policy Packs with locked governance rules, pluggable sources, and SHA-256 repository trust approvals.
- Agent skills, safety hooks, automatic `pstack` detection, and host-native and orchestrator-native agent routing.
- Isolated Builder/Verifier missions with scouting, headless runs, outcome digests, and schedule generation. `svega mission` runs repository procedures and resolves policy for each job worktree.
- Verdict ledger with patch ID carry across rebases, Root countersigns for gate loosening, and opt-in signed receipts.
- Full and stack landing. Full landing verifies merge-queue status with GitHub.
- Fleet activity audits and KPIs, with shared repository state across linked worktrees.
- `svega evolve` mines recurring mistakes and audits prose for instructions covered by enforceable rules.
- `svega pack validate` checks pack assets and path containment without executing pack commands.
- English and Japanese guides, contribution and security policies, and a CI workflow for Linux and macOS (native Windows support tracked in [#6](https://github.com/Sendatz/vega/issues/6)).
