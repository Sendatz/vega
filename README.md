# `@sendatz/vega` (`svega`)

[日本語](README.ja.md)

**Run deterministic loops that ship verified software outcomes autonomously.**

`@sendatz/vega` (`svega`) brings [Lauren Tan (`poteto`)](https://github.com/poteto)'s engineering philosophy in *All Code Is Slop (Except Mine)*, *Loops You Can Trust*, and the Inverted Pyramid of Trust to any Git repository and any coding agent. Vega is an external autonomous software outcome engine that verifies changes outside the target checkout:

- **Autonomous loops that remove human diff review as the bottleneck.** Vega discovers work with `suggest-tasks`, plans conflict-free parallel waves with `plan-waves`, anchors a base reproduction, and runs an isolated Builder. A separate Verifier exercises the live entry point before merge checks and post-merge watch close the loop.
- **An Inverted Pyramid of Trust that turns generation speed into shippable outcomes.** Strict types, dependency boundaries, zero-spawn pattern checks, external paired tests, deterministic `testBudget` caps, and bounded Quint models reject false greens mechanically. Fast, low-cost models self-correct toward valid outcomes without prompt pleading.
- **Policy Packs that turn recurring fixes into compounding memory.** `find-recurring-issues` and `synth-rule` extract repeated failure patterns from history and backtest candidate checks against clean files. The codebase stays fast and safe across hundreds or thousands of pull requests because each wave hardens the rules for the next change.
- **Zero-touch external storage across coding tools with no MCP server.** Vega keeps all configuration, rules, isolated worktrees, and evidence under `~/.config/svega` and `~/.cache/svega` outside the target repository. Vega runs on Node.js 22+ and Git across Claude Code, Codex, Cursor, Gemini CLI, Windsurf, OpenCode, Grok Build, Devin CLI, and T3.
- **Outcome economics instead of raw token counts.** `svega agents economics` and the local [Vega Control Plane](docs/architecture/control-plane.md) measure total cost per verified outcome with failed retries included. Vega also tracks human intervention minutes, 7-day and 30-day cohort regression rates, and catch rates at each layer of the Inverted Pyramid.

---

## Autonomous outcome loop in 15 seconds

Vega does not exist to slow coding agents down. Vega lays deterministic tracks so agents deliver verified software outcomes in parallel without constant human supervision:

```sh
# 1. Discover maintenance tasks automatically, or plan conflict-free waves from a jobs manifest and run in parallel
$ svega suggest-tasks --source maintenance --json
$ svega task plan-waves --tasks ~/jobs.json
$ svega job-run run --jobs ~/jobs.json --parallel 4

# 2. Reject non-null assertions (!), banned patterns, and unreviewed merges mechanically so the agent self-corrects
$ svega check
[svega] node-ts FAIL (394 ms)
  policy FAIL (12 ms, 0 suppressed)
    src/search.ts:42:52 [error ts/no-non-null-assertion] Check for null or undefined before using this value.
  pattern FAIL (2 ms, 0 suppressed)
    src/search.ts:18 [error no-raw-env] Use config module instead.

$ gh pr merge 42 --squash
svega blocked landing/required (org-core, org) [locked]: No valid passing independent review for head commit. Try svega pr check-merge --pr 42
```

Inside an interactive coding tool, invoke `/svega` for one change or `/svega-autopilot` to run parallel pull requests through the same closed loop:

```text
/svega-autopilot Fix the empty search state bug, the CSV export timezone offset, and the missing settings form validation in parallel pull requests
```

---

## Why Vega and loops you can trust

As coding agents accelerate, typing speed stops limiting engineering throughput. Verification limits throughput instead. Teams stall when a person must read every diff to confirm that a generated change delivers a real outcome and does not fill the codebase with slop.

Running agents in parallel with prose reminders in `AGENTS.md` fails as context windows grow. An unguarded agent weakens assertions to pass a failing test, mocks out a broken screen, and adds `sleep` calls that slow the test suite. A human still ends up reading every line by hand.

Lauren Tan (`poteto`) states the core rule in *All Code Is Slop (Except Mine)* and *Loops You Can Trust*:

> Do not plead in prompts. Make the environment and verification deterministic so you can trust the autonomous loop and scale verified outcomes.

### How Vega complements `pstack`

Vega pairs directly with [`pstack`](https://github.com/cursor/plugins/tree/main/pstack) and `/poteto-mode`. Vega detects an installed `pstack` setup automatically and falls back to its bundled `discipline.md` rules when `pstack` is absent.

| Area | Owner |
| --- | --- |
| Agent reasoning principles, design taste, and task decomposition | `pstack` and `/poteto-mode`, or Vega's bundled `discipline.md` when `pstack` is absent |
| External deterministic checks and autonomous execution that hold regardless of agent behavior | Vega (`svega`), with cross-tool hooks, Inverted Pyramid checks, separate Builder and Verifier sessions, parallel waves, post-merge watch, and outcome economics |

### The inverted pyramid of trust

Whenever a human or reviewer agent catches a failure class once, push that check down into the lowest deterministic layer. Human review time stays reserved for product decisions that cannot be mechanized. Read the [Inverted Pyramid architecture overview](docs/architecture/inverted-pyramid-redesign.md) for the full design rationale.

```text
  High leverage   +----------------------------------------------------------------------------+
  (fast, certain) | 1. Architecture, strict types, and dependency boundaries                   |  Reject broken designs at compile time
        ^         +----------------------------------------------------------------------------+
        |         | 2. Zero-spawn static rules, suppression audit, and PreToolUse hooks        |  Block violations in milliseconds
        |         +----------------------------------------------------------------------------+
        |         | 3. External paired tests, testBudget, UI and API contracts, and Quint      |  Stop test tampering and state bugs
        |         +----------------------------------------------------------------------------+
        |         | 4. Blind live entry-point review by a separate agent (Builder != Verifier) |  Prove real CLI, API, and UI behavior
        |         +----------------------------------------------------------------------------+
        v         | 5. Capability proof, graduated landing, and watch (Verified Changes)       |  Automate low-risk merges and holds
  Keep minimal    +----------------------------------------------------------------------------+
                  | 6. Short playbooks and human judgment                                      |  Focus humans on product decisions
                  +----------------------------------------------------------------------------+
```

Vega builds itself through this loop. Parallel Builder and Verifier waves have merged over 1,150 pull requests while `testBudget` keeps the suite of over 6,400 tests at roughly 18 seconds.

---

## Five stages of autonomous outcome generation

```text
  1. Discover & wave-plan     2. Reproduce & anchor      3. Build & self-correct     4. Blind live review        5. Land, watch & compound
suggest-tasks / plan-waves -> svega task reproduce ----> Builder + run-checks -----> Verifier record-review ---> merge / watch / synth-rule
```

### 1. Discover tasks and plan conflict-free waves

`svega suggest-tasks --source <bugs|tickets|maintenance|impact>` extracts candidate work from repository history and static checks, then saves candidates for `svega fix-suggestions`. Pass `--tracker <github|linear> --backlog <path|->` with `--source tickets` to import exported GitHub or Linear issue JSON. `svega task plan-waves --tasks <file|->` inspects `ownedPaths`, dependencies, and shared resources in a job manifest so non-overlapping tasks run together in conflict-free waves. Follow the [parallel tasks playbook](skills/svega/playbooks/parallel-tasks.md) for wave execution details, and run non-interactive batches with `svega job-run` and `svega schedule`.

### 2. Reproduce bugs and anchor external paired tests

Vega locks expected behavior before an agent edits application code:

- **Bug fixes.** A bug task cannot enter implementation until `svega task reproduce` records a failing reproduction on the base commit.
- **New capabilities and specification updates.** Register an existing regression test that passes on the base commit with `--existing-test` and a new requirement test that fails there with `--requirement-test`. Both files live outside every Git worktree so the Builder cannot rewrite tests to fake a pass. Read the [paired fixed tests reference](skills/svega/references/fixed-tests.md).

### 3. Self-correct on fast checks and run blind live verification

Each Builder works inside an isolated worktree and self-corrects against deterministic gates via `svega task run-checks` in milliseconds to seconds. After gates pass, a separate Verifier session that neither wrote the diff nor saw the Builder's rationale exercises the live CLI, API, or browser entry point. The Verifier records commit-bound proof with `record-review`. Clean rebases preserve valid review proof automatically when `git patch-id` and the active rule hash match.

### 4. Land low-risk changes unattended and watch post-merge health

Teams do not need to read every routine pull request by hand forever. [Verified Changes](docs/architecture/verified-changes.md) graduates explicitly opted-in, low-risk capabilities with deterministic drivers to unattended landing:

- Issue candidate behavior proof per capability with `svega pr verify-features` and evaluate unattended merge eligibility and audit sampling rates with `svega pr check-features`.
- Re-verify merged commits and manage automatic holds on regression with `svega pr watch-post-merge --recheck-features --record-holds`, `svega pr list-holds`, and `svega pr resolve-hold` with `--recheck-ref`.

### 5. Compound rules, enforce test budgets, and measure outcome economics

Vega keeps long-lived repositories fast and auditable as autonomous volume grows:

- **Backtested rule synthesis.** `svega pack find-recurring-issues` and `svega pack synth-rule` mine past failures for recurring defect patterns and backtest candidate checks against clean files to prevent false positives. Proven rules promote into external Policy Packs ordered from `personal` to `org`, `team`, `product`, `project`, and `repo`, where `enforce: "locked"` blocks local overrides. Read the [prevent recurring issues playbook](skills/svega/playbooks/prevent-recurring-issues.md).
- **Deterministic test budgets.** `testBudget` caps structural size and scarce effects per test file instead of flaky wall-clock timers, while a monotonic ceiling blocks new legacy exemptions. New unit tests default to `0` child spawns, `0` workers, `0` real timers, `0` network calls, at most `64` cases, and at most `128 KiB` of source. Read the [deterministic test budget guide](docs/architecture/test-budget.md).
- **Outcome economics.** `svega agents economics`, `svega agents compare`, and the local dashboard in `apps/dashboard` measure total cost per verified regression-free outcome with failed retries and human intervention time included. Read the [Vega Control Plane architecture guide](docs/architecture/control-plane.md).

---

## Quickstart

Install `@sendatz/vega` on macOS, Linux, or Windows with Node.js 22+ and Git:

```sh
npm install -g @sendatz/vega
```

Set up Vega and generate an external Policy Pack from inside your target repository. Vega creates zero configuration files and zero untracked files inside the repository checkout:

```sh
svega init                   # install skills and PreToolUse safety hooks in detected coding tools
svega pack generate          # preview candidate rules from package.json, CI, and Git history without running commands
svega pack generate --apply  # save rules outside the repository and approve commands by SHA-256 hash
svega status                 # inspect setup level, active checks, and the next action
```

### Scale from ordinary chat to parallel autonomous waves

After you run `svega init`, the `PreToolUse` safety hook stays active during ordinary chat. Raise the automation level as the workload grows:

| Scope | How to run | Active loop |
| --- | --- | --- |
| Everyday questions, research, and design chat | Talk to your coding tool normally | `PreToolUse` hooks block destructive commands, protected-path edits, and unreviewed merges |
| Independent review of an existing diff | `/svega-verify` | Static gates, configured test suites, and blind live entry-point verification |
| One bug fix or capability change | `/svega <goal>` | Base reproduction or paired fixed tests, isolated Builder, deterministic gates, and blind Verifier |
| Parallel autonomous pull requests | `/svega-autopilot <goals>` or `svega job-run` | Conflict-free wave plan, parallel worktree Builders and blind Verifiers, and merge eligibility checks |
| Continuous discovery and scheduled runs | `svega suggest-tasks`, `svega fix-suggestions`, or `svega schedule` | Automated extraction of tickets, bugs, and maintenance drift on a recurring schedule |

---

## Design boundaries

Production autonomy requires clear boundaries between what Vega enforces and what external controls enforce:

- **Graduated opt-in autonomy.** Vega never turns on blanket unattended merges in an untested repository. Unattended landing through Verified Changes applies only to explicitly opted-in capabilities backed by deterministic drivers and current behavior proof.
- **Client-side hooks paired with server-side branch protection.** `PreToolUse` hooks block unreviewed merges and protected-branch pushes inside supported coding tools. Server-side GitHub branch protection, repository rulesets, and required CI checks that run `svega check` remain the final authority against direct pushes from a raw shell.
- **SHA-256 Repository Trust and zero worktree writes.** Vega never executes commands from `.svega.json` or untrusted rule packs in a cloned repository until you approve their SHA-256 digest with `svega trust approve`. Vega also writes zero files into target worktrees. Read the [command approval security policy](SECURITY.md#approving-commands).

---

## Command reference

Run `svega --help` for the seven primary commands, or run `svega help --all` and read the [CLI command reference](skills/svega/references/cli.md) for the full command set.

### Primary commands

| Command | Purpose |
| --- | --- |
| `svega init` | Install skills and `PreToolUse` safety hooks in detected coding tools |
| `svega status` | Show repository check setup level, active tasks, and the next step |
| `svega check` | Run static checks on the current diff to block TypeScript and ESLint suppression comments, non-null assertions (`!`), dependency violations, and banned patterns |
| `svega pack` | Generate external Policy Packs, synthesize rules with `synth-rule`, export shared packs, and validate rules |
| `svega trust` | Manage SHA-256 execution approvals for repository commands and external pack sources |
| `svega task` | Track task creation, base reproduction, checks, blind review, `plan-waves`, and merge eligibility |
| `svega doctor` | Diagnose tool hooks, installation health, and rule alignment, paired with `svega upgrade --apply` for updates |

### Automation, verification, and economics commands

| Command | Purpose |
| --- | --- |
| `svega suggest-tasks` and `svega fix-suggestions` | Extract candidate tasks from bugs, exported GitHub and Linear ticket backlogs (`--backlog`), maintenance drift, and change impact, then run non-interactive fixes |
| `svega job-run`, `svega run-jobs`, and `svega schedule` | Execute manifest-driven parallel Builder and Verifier cycles and generate recurring job schedules |
| `svega agents` | Configure per-role models, compute cost per verified outcome with `economics`, and compare models on matched tasks with `compare` |
| `svega test-ui`, `svega check-api`, and `svega check-model` | Run Playwright UI verification, OpenAPI contract checks, and bounded [Quint](https://quint.sh/) formal model checks per the [Quint model checks guide](skills/svega/references/model-checks.md) |
| `svega pr` | Manage pull-request review proof, `verify-features`, `check-features`, and post-merge watch and holds with `watch-post-merge` |

---

## Documentation

Explore the architecture guides, command references, and project policies:

- [Architecture overview and Inverted Pyramid design](docs/architecture/inverted-pyramid-redesign.md)
- [Deterministic test budgets (`testBudget`)](docs/architecture/test-budget.md)
- [Verified Changes operator guide](docs/architecture/verified-changes.md)
- [Vega Control Plane and outcome economics](docs/architecture/control-plane.md)
- [Architecture structural audit guide](docs/architecture/analysis.md)
- [CLI command reference](skills/svega/references/cli.md)
- [Policy Pack templates](skills/svega/references/pack-templates.md)
- [Security policy](SECURITY.md)
- [Contributing guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)

Licensed under the [Apache License, Version 2.0](LICENSE).
