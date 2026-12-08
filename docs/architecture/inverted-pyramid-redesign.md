# Vega v0.2.0 Architecture Overview

This document records the design rationale behind `@sendatz/vega` (`svega`) v0.2.0 so maintainers and contributors share the same architectural context.

## 1. Core Design

Vega orders verification from highest to lowest leverage:

- **Static checks and architecture rules:** Type checks, dependency boundaries, pattern checks, and command or file restrictions run first with deterministic output.
- **Runtime checks and models:** Configured test suites, UI checks, API contract checks, and Quint models exercise behavior before review.
- **Independent review and prose instructions:** A reviewer who did not write the code checks the live entry point, while short written instructions cover only what code checks cannot.

In v0.1.0, Vega implemented core engines for rule sets, command approval, review history with `git patch-id` carry, and merge checks, but several daily-use gaps remained:

1. **Passive skill guidance.** `/svega` was a short reference file with no request routing table, no task instructions, and no worker rules (`worker.md`), so ordinary requests often fell back to editing in the active session and running `svega check` alone.
2. **Unclear check setup and silent skips.** On a repository with no custom rule set, `svega doctor` reported `OK (0 registered policy packs)` and `svega check` could report a passing TypeScript run when no `tsconfig.json` existed.
3. **High rule setup friction.** Creating a project rule set required manual steps across inconsistent directories, `match.repos` was omitted by default, and approval or checksum errors omitted recovery commands.
4. **Fragmented task bookkeeping.** Tracking parallel pull requests required coordinating separate `fleet`, `mission`, and `verdict` commands by hand.
5. **Missing daily defaults.** Plain JavaScript repositories had no built-in syntax check, adding a quick pattern check required a custom shell script and approval, and UI file edits gave no reminder to run visual checks.

## 2. Separation of Responsibilities with `pstack`

> **Vega enforces the checks, restrictions, and review workflow independently of how a coding agent behaves.**

| Concern | Owner |
| --- | --- |
| Engineering habits, prose craft, design taste | Optional `pstack`, or Vega's `discipline.md` when `pstack` is absent |
| Task workflow (create → reproduce/expected result → implement → run checks → independent review → merge → prevent recurring issues) | **Vega** (identical with or without `pstack`) |
| Coding-tool safety hooks, protected-branch review checks, static checks, command approvals | **Vega** |
| File pattern checks, layered rule sets, `rules generate`, `rules export-shared` | **Vega** |
| Patch-bound review history, rebase carry, merge checks, self-refreshing task state | **Vega** |
| Tool-independent execution routing (`orchestrator-native`, `harness-native`, `headless`) | **Vega** |

Three properties define Vega's boundary: **external storage** (Vega stores its own files outside target worktrees), **multi-tool support** (one rule set across Claude Code, Codex, Cursor, Gemini CLI, Windsurf, OpenCode, Grok Build, and T3), and **enforced checks** (hooks and static checks rather than prose reminders alone).

## 3. v0.2.0 Delivery Sequence

Each specification in `docs/specs/` corresponds to a verifiable delivery step:

| Step | Spec | Deliverable |
| --- | --- | --- |
| 1 | `docs/architecture/` + `docs/specs/01..05` | Architecture overview and implementation specs |
| 2 | [01-router-and-playbooks.md](../specs/01-router-and-playbooks.md) | `/svega` skill router, `worker.md`, `discipline.md`, task instructions, thin compatibility aliases, contract tests |
| 3 | [02-readiness-honest-check-and-cli.md](../specs/02-readiness-honest-check-and-cli.md) | Check setup levels, explicit `SKIP` check status, built-in JS `node --check`, UI-change reminder, setup/doctor/routing improvements, grouped 7-command help and bare `svega` status |
| 4 | [03-pack-bootstrap-and-pattern-rules.md](../specs/03-pack-bootstrap-and-pattern-rules.md) | Zero-execution `rules generate [--apply]`, `rules export-shared`, `verify.targets`, in-process `filePatternChecks` and `rules add-pattern-check` |
| 5 | [04-work-state-machine.md](../specs/04-work-state-machine.md) | Unified `svega task` lifecycle (`add`, `reproduce`, `run-checks`, `record-review`, `check-merge`, `merge`, `status`, `next`, `stop`) with recorded base reproduction and automatic Git/PR observation |
| 6 | [05-enforcement-and-release.md](../specs/05-enforcement-and-release.md) | `guard.requirePassingReview` hook check, `SessionStart` setup reminder, release scripts and workflow |
| 7 | [06-upgrade-and-migration.md](../specs/06-upgrade-and-migration.md) | Version tracking (`lastInitVersion`, `bootstrapVersion`, `minVegaVersion`, skill markers), upgrade detection, `rules migrate`, and `svega upgrade [--apply]` |
| 8 | [07-plain-language-naming.md](../specs/07-plain-language-naming.md) | Plain-language CLI vocabulary, `task-N` IDs, canonical v0.2 manifest keys, rewritten skills, English/Japanese docs, and release audit checks |
