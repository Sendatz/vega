# Vega architecture and the Inverted Pyramid

This document records the core thesis behind `@sendatz/vega` (`svega`), the v0.1.0 gaps that motivated v0.2.0, and the division of responsibilities with [`pstack`](https://github.com/cursor/plugins/tree/main/pstack).

## 1. Core thesis

Coding agents generate changes faster than human reviewers can inspect them line by line. Vega builds on [Lauren Tan (`poteto`)](https://github.com/poteto)'s *All Code Is Slop (Except Mine)*, *Loops You Can Trust*, and the Inverted Pyramid constraint hierarchy. To scale autonomous software outcomes without turning codebases into slop or bottlenecking on human line-by-line review, push every failure class into deterministic machine-checked layers.

Vega orders constraints across five layers of the Inverted Pyramid, with the widest machine-checked layer at the top and prose at the narrow tip:

1. **Architecture and types.** Module boundary rules and strict compiler checks reject invalid dependencies and illegal states at build time.
2. **Zero-spawn static checks and `PreToolUse` hooks.** In-process `filePatternChecks`, check-suppression audits, and diff-scoped finding filters catch known defect patterns on changed files. Native `PreToolUse` hooks block writes to protected paths and restricted shell commands before execution.
3. **Runtime tests, `testBudget`, and Quint models.** Configured test suites, API contract checks, and Quint formal specifications verify runtime behavior and state transitions. [`testBudget`](./test-budget.md) enforces zero-spawn, zero-timer, and zero-network limits on unit tests so verification stays fast and deterministic.
4. **Blind independent entry-point verification.** A separate Verifier who did not write the diff exercises the real CLI, API, or UI target (`verify.targets`). Vega records that observed evidence in the patch-bound review ledger before merge.
5. **Minimal prose instructions.** Short skill instructions and review criteria cover only judgment calls that automated checks cannot decide. When a defect recurs in Git or run history, `svega pack find-recurring-issues` turns the lesson into an enforced check.

In v0.1.0, Vega already had Policy Packs, Repository Trust approvals, a review ledger with `git patch-id` carry across rebases, and merge checks. Five daily-use gaps still kept teams from getting the full Inverted Pyramid loop:

1. **Passive skill entry point.** `/svega` was a 34-line reference file with no request routing table, no task playbooks, and no worker contract (`worker.md`). Ordinary requests edited files in the active session and ran `svega check` alone.
2. **Silent bare-repository skips.** On a repository with no Policy Pack, `svega doctor` printed `OK (0 registered policy packs)` and `svega status` gave no setup signal. `svega check` also printed `tsc PASS (0 ms)` on broken TypeScript when no `tsconfig.json` existed.
3. **High Policy Pack setup friction.** Authoring a project rule set took six manual steps across conflicting `policy/` and `packs/` defaults. `pack init --scope project` omitted `match.repos`, so rules leaked across unrelated repositories. Checksum and trust errors also omitted the recovery command.
4. **Manual multi-command task bookkeeping.** Running parallel pull requests required chaining roughly 12 CLI calls across separate `fleet`, `mission`, and `verdict` stores by hand. That left a deterministic check engine dependent on fragile agent bookkeeping.
5. **Missing lightweight daily checks.** Plain JavaScript repositories had no built-in `node --check` syntax check. Recording a newly discovered bug pattern required writing a shell script and approving command trust. UI file edits also gave no reminder to capture visual evidence.

## 2. Separation of responsibilities with `pstack`

> **Vega is the part of an autonomous coding workflow that does not depend on the agent behaving.**

When [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) (`/poteto-mode`) is installed, it guides engineering judgment and prose craft while Vega enforces the external verification loop:

| Responsibility | Owner |
| --- | --- |
| Engineering principles, prose craft, and design judgment | Optional [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) (`/poteto-mode`), or Vega's `discipline.md` when `pstack` is absent |
| Autonomous outcome workflow across task creation, base reproduction or expected result, implementation, checks, independent verification, merge, and recurring-defect rules | Vega, identical with or without `pstack` |
| Coding-tool `PreToolUse` safety hooks, `guard.requirePassingReview`, diff-scoped static checks, and Repository Trust approvals | Vega |
| Declarative `filePatternChecks`, layered Policy Packs, `svega pack generate`, `svega pack export-shared`, and `svega pack add-pattern-check` | Vega |
| Patch-bound review ledger with `git patch-id` rebase carry, merge checks, and self-refreshing `svega task` state | Vega |
| Worker execution routing across worktree managers, active coding tools, and direct noninteractive runs (`svega context --worker-launch`) | Vega |

Three boundaries belong to Vega alone:

- **External storage.** Vega keeps its configuration, caches, worktrees, locks, and review evidence under `~/.config/svega` and `~/.cache/svega` and never writes inside target worktrees.
- **Multi-tool enforcement.** One Policy Pack applies across Claude Code, Codex, Cursor, Gemini CLI, Windsurf, OpenCode, Grok Build, Devin CLI, and T3 through skills and native hooks without requiring an MCP server.
- **Machine-enforced checks.** Hooks, SHA-256 source pins, and deterministic check exit codes block bad changes instead of relying on prompt compliance.

## 3. v0.2.0 delivery sequence

Each specification in `docs/specs/` maps to an independently verifiable delivery step:

| Step | Spec | Deliverable |
| --- | --- | --- |
| 1 | `docs/architecture/` and `docs/specs/01..05` | Architecture rationale and implementation specifications |
| 2 | [01-router-and-playbooks.md](../specs/01-router-and-playbooks.md) | Imperative `/svega` router, `worker.md`, `discipline.md`, seven task playbooks, thin compatibility aliases, and contract tests |
| 3 | [02-readiness-honest-check-and-cli.md](../specs/02-readiness-honest-check-and-cli.md) | Check setup levels, explicit `SKIP` status, built-in JavaScript `node --check`, UI-change reminder, setup and doctor updates, grouped seven-command `--help`, and bare `svega` status |
| 4 | [03-pack-bootstrap-and-pattern-rules.md](../specs/03-pack-bootstrap-and-pattern-rules.md) | Zero-execution `svega pack generate [--apply]`, `svega pack export-shared`, `verify.targets`, in-process `filePatternChecks`, and `svega pack add-pattern-check` |
| 5 | [04-work-state-machine.md](../specs/04-work-state-machine.md) | Unified `svega task` state machine (`add`, `reproduce`, `run-checks`, `record-review`, `check-merge`, `merge`, `status`, `next`, `stop`) with recorded base reproduction and automatic Git and pull request observation |
| 6 | [05-enforcement-and-release.md](../specs/05-enforcement-and-release.md) | `guard.requirePassingReview` `PreToolUse` hook enforcement, `SessionStart` setup reminder, and release verification scripts and workflows |
| 7 | [06-upgrade-and-migration.md](../specs/06-upgrade-and-migration.md) | Version tracking (`lastInitVersion`, `bootstrapVersion`, `minVegaVersion`, skill content fingerprints), upgrade detection, `svega pack migrate`, and `svega upgrade [--apply]` |
| 8 | [07-plain-language-naming.md](../specs/07-plain-language-naming.md) | Plain-language CLI commands, `task-N` identifiers, canonical v0.2 manifest keys, updated skill instructions, English and Japanese documentation, and release audit checks |
