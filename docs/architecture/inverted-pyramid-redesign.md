# Vega v0.2.0 Architecture: Realizing the Inverted Pyramid

This document records the first-principles critique of `@sendatz/vega` (`svega`) v0.1.0 and the architectural design for v0.2.0 so future maintainers and coding agents retain the exact design rationale.

## 1. Core Thesis

Inspired by Lauren Tan's (`@poteto`) *All Code Is Slop (Except Mine)* and the **Inverted Pyramid** constraint hierarchy:

- **Widest layer (highest leverage):** Repository architecture, types, and deterministic machine-checked gates.
- **Middle layer:** Runtime / live verification and formal invariants.
- **Narrowest layer (lowest leverage):** Prose rules, markdown instructions, and manual human review.

In v0.1.0, Vega built a strong deterministic engine (guards, ratcheted gates, Repository Trust, Verdict Ledger with `git patch-id` carry, safe landing), but failed to deliver the Inverted Pyramid in daily use because:

1. **All brakes, no steering.** `/svega` was a 34-line passive reference file with no trigger table, no playbooks, no worker kickoff contract (`worker.md`), and hedged delegation ("for authorized parallel work"). Ordinary requests fell through to editing in the active session and running `svega check` alone.
2. **Silent bare-gate degradation.** On a repository with no Policy Pack, `svega doctor` printed `OK (0 registered policy packs)`, `svega context` emitted no readiness signal, and `svega check` printed `tsc PASS (0 ms)` on a TypeScript error when no `tsconfig.json` existed. New users who never read the README had no way to discover Policy Packs.
3. **High authoring friction and four traps.** Hand-authoring a gated test required six manual steps across two conflicting default directories (`policy/` vs `packs/`), `pack init --scope project` omitted `match.repos` (leaking across unrelated repositories), trust and SHA-256 mismatch errors omitted the recovery command, and `trust status` printed `not-needed` while pack checks were blocked on source trust.
4. **Manual bookkeeping for parallel PRs.** The v0.1.0 autopilot loop required ~12 manual CLI invocations carrying ~10 variables across three stores (`fleet`, `mission`, `verdict`) plus hand-written observation JSON for `fleet audit`, making the deterministic engine depend on non-deterministic agent bookkeeping.
5. **Missing lightweight daily-loop ergonomics.** Vanilla JS (`generic` stack) had zero built-in syntax checking, recording a newly discovered bug as a permanent rule required authoring a custom shell check and handling trust/pinning, and UI edits gave no prompt to capture visual verification evidence.

## 2. Clear Division of Labor with `pstack` (`/poteto-mode`)

> **Vega is the part of an agentic workflow that does not depend on the agent behaving.**

| Concern | Owner |
| --- | --- |
| Engineering principles, prose craft, design taste | `pstack` (`/poteto-mode`), or Vega's short `discipline.md` when `pstack` is absent |
| Workflow spine (frame -> repro/contract -> build -> gate -> independent verdict -> land -> evolve) | **Vega** (identical with or without `pstack`) |
| Pre-tool safety guards, landing guard, ratcheted diff gate, Repository Trust | **Vega** |
| Declarative pattern rules, Policy Packs, `pack bootstrap`, `pack promote` | **Vega** |
| Patch-bound Verdict Ledger, rebase carry, trunk landing, self-observing work state machine | **Vega** |
| Host-agnostic execution routing (`orchestrator-native` vs `harness-native` vs `headless`) | **Vega** |

Three properties are Vega's alone: **zero-touch** (never writes inside target worktrees), **cross-harness** (one policy across Claude Code, Codex, Cursor, Gemini CLI, Windsurf, OpenCode), and **enforced** (hooks and gates, not prose).

## 3. v0.2.0 Delivery Sequence

Each specification in `docs/specs/` corresponds to an independently verifiable PR:

| PR | Spec | Deliverable |
| --- | --- | --- |
| PR 1 | `docs/architecture/` + `docs/specs/01..05` | Permanent architecture record and implementation-ready specs |
| PR 2 | [01-router-and-playbooks.md](../specs/01-router-and-playbooks.md) | Imperative `/svega` router, `worker.md`, `discipline.md`, 7 playbooks, thin backwards-compatible aliases, contract tests |
| PR 3 | [02-readiness-honest-check-and-cli.md](../specs/02-readiness-honest-check-and-cli.md) | `readiness` module, honest `SKIP` check status, `generic` JS `node --check`, UI-change advisory, `doctor`/`init`/`execution.spawn`, 4 authoring-trap fixes + `pack add --trust`, mission prompt & distinct-verifier defaults, grouped 7-verb `--help` & bare `svega` status |
| PR 4 | [03-pack-bootstrap-and-pattern-rules.md](../specs/03-pack-bootstrap-and-pattern-rules.md) | Deterministic zero-exec `svega pack bootstrap [--apply]`, `svega pack promote`, `verify.surfaces`, trust-free declarative `patternChecks` + 1-line `svega pack add-rule` |
| PR 5 | [04-work-state-machine.md](../specs/04-work-state-machine.md) | Unified `svega work` state machine (`add`, `repro`, `gate`, `verdict`, `land`, `status`, `next`, `stop`) with executed fail-to-pass repro and self-observing remote status |
| PR 6 | [05-enforcement-and-release.md](../specs/05-enforcement-and-release.md) | `guard.requireLandingVerdict` PreToolUse hook guard (works even without `/svega`), `SessionStart` bare-repo nudge, release workflow, README/CHANGELOG, v0.2.0 |
| PR 7 | [06-upgrade-and-migration.md](../specs/06-upgrade-and-migration.md) | Version provenance (`lastInitVersion`, `bootstrapVersion`, `minVegaVersion`, skill markers), drift detection across `doctor`/`status`/`SessionStart`, `svega pack migrate`, and `svega upgrade [--apply]` |
