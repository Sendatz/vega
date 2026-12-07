# Changelog

This file records user-visible changes to `@sendatz/vega`. [Keep a Changelog format](https://keepachangelog.com/en/1.1.0/)

## [Unreleased]

### Changed

- Rewrote `skills/svega/` into an imperative router (`SKILL.md`), worker contract (`worker.md`), standalone discipline (`discipline.md`), seven focused playbooks (`setup`, `change`, `bug-fix`, `fleet`, `verify`, `land`, `evolve`), and a concise CLI reference (`references/cli.md`).
- Converted `svega-autopilot` and `svega-verify` into thin aliases pointing into `skills/svega/`.

### Deprecated

- `svega-pack`, `svega-evolve`, and `svega-help` are now deprecated user-only aliases (`disable-model-invocation: true`). Use `/svega set up`, `/svega make this a rule`, or ask `/svega` directly instead.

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
