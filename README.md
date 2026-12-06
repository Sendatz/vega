# `@sendatz/vega` (`svega`)

[日本語](README.ja.md)

**Keep AI coding agents fast without letting them break your codebase, weaken your guardrails, or burn frontier-model tokens on lint errors.**

`@sendatz/vega` (`svega`) is an external, zero-touch verification gate, safety guard, and Builder/Verifier workflow for AI-assisted software engineering. It runs **outside** your target repositories, leaves zero config files behind, and works with any coding agent or plain terminal.

---

## Why Vega?

AI coding agents write code fast, and they fail in predictable ways:

- **They quietly cheat around checks** by adding `eslint-disable`, `@ts-ignore`, or `any` instead of fixing the root cause.
- **They ignore prose rules** buried in long `AGENTS.md` or `CLAUDE.md` files once context fills up.
- **They run unsafe commands** (`git push --force`, `terraform apply`, raw DB resets) or edit human-owned files like `db/migrations`.
- **They burn expensive tokens on cheap bugs**, using high-reasoning models to discover type errors or missing imports that a deterministic check catches in two seconds for $0.
- **They pollute brownfield repos** when you try to add agent-specific configs, caches, or harnesses inside the repo itself.

Vega solves this by moving verification, guardrails, and policy **outside the repository** and enforcing them deterministically before an expensive model ever reviews the code.

---

## Four Core Ideas

### 1. Zero-touch, outside the worktree

Vega never writes configs, caches, lockfiles, or evidence into your target repository. All state lives under `~/.cache/svega` (or `SVEGA_CACHE_DIR`) and `~/.config/svega`.

- Adopt it in any brownfield repository today without opening a tooling PR.
- Keep your working tree clean (`git status` stays untouched).
- Prevent agents from weakening or deleting their own guardrails.

### 2. The Inverted Pyramid (deterministic first, reasoning last)

Spend zero tokens on what compilers, linters, and contract checks can decide deterministically. Save expensive reasoning models for verifying live, observable behavior.

```text
  ┌──────────────────────────────────────────────────────────┐
  │  1. Deterministic Gate & Safety Guards   (0 LLM tokens)  │
  │     diff ratchet · suppression audit · path/cmd blocks   │
  │     unit/isolated tests · OpenAPI contracts · Quint      │
  └────────────────────────────┬─────────────────────────────┘
                               │ only when the gate is green
                               ▼
  ┌──────────────────────────────────────────────────────────┐
  │  2. Independent Verifier               (high reasoning)  │
  │     exercises real behavior · records signed verdict     │
  └────────────────────────────┬─────────────────────────────┘
                               │ verdict carries across clean rebase
                               ▼
  ┌──────────────────────────────────────────────────────────┐
  │  3. Safe Landing & Self-Evolution                        │
  │     trunk impact check · fleet brief · mistake -> policy │
  └──────────────────────────────────────────────────────────┘
```

### 3. Prose → Locked Policy Packs

Markdown instructions are polite suggestions. Vega lets you layer enforceable **Policy Packs** on top of built-in defaults:

```text
personal → org → team → product → project → repo
```

- Mark non-negotiable org or team rules `enforce: "locked"` so downstream repos cannot override or disable them.
- Distribute packs from local paths, Git, npm, HTTPS, S3, GCS, or a custom scheme—pinned by SHA-256 and gated by explicit [Repository Trust](SECURITY.md#repository-trust-model).
- When a mistake keeps recurring, promote it from prose into a rule with `svega evolve`, prove it catches the old failure, and **delete** the redundant lines from `AGENTS.md`.

### 4. Zero-MCP, Harness-Agnostic

Always-on MCP servers bloat every agent's context window from turn 1. Vega ships lightweight skills, native safety hooks, and an on-demand CLI instead—zero MCP servers required.

- Works with **Claude Code, Codex, Cursor, Windsurf, Gemini CLI, OpenCode, Grok Build, T3**, or plain terminals.
- Works with **Node.js ≥ 22 and Git alone**; orchestrators (Git worktrees, Orca, T3, Conductor, Superset, Vibe Kanban) and `pstack` are strictly optional.

---

## Adopt at Your Own Pace

You do not need every feature on day one. Each level stands on its own:

### Level 1 — Diff-scoped verification in 1 minute (zero config)

Run `svega check` in any existing Git repository. Vega detects the stack, scopes checks to your current Git diff (ratcheting only *new* issues while leaving legacy debt untouched), and flags any newly added lint or TypeScript suppression directives.

```sh
svega context   # inspect detected stack, Git base, and changed scope
svega check     # fail only on new issues or new suppressions in your diff
```

### Level 2 — Team guardrails, safety hooks, and Policy Packs

Install native safety hooks and attach a Policy Pack so agents are stopped *before* running blocked commands or editing protected paths (such as `db/migrations` or `ops/production`):

```sh
svega init                            # install skills & safety hooks for detected agents
svega pack add ~/.config/svega/packs/my-team --scope team
svega pack explain                    # see every active rule and which pack owns it
svega test --mode unit                # run named test modes (add --isolated when configured)
svega contract --spec openapi.json    # verify client calls against OpenAPI or live backend routes
svega verify                          # run pack-bundled Playwright checks with external artifacts
svega formal                          # verify Quint models and detect drift against covered files
```

Use the `/svega-pack` skill to scaffold and validate a new pack, and `svega pack test-guard` to test path and command guards before rollout. See [Policy Pack templates](skills/svega-pack/references/pack-templates.md).

### Level 3 — Autonomous Builder / Verifier loop & self-evolution

When running parallel agents or unattended work, separate low-cost implementation from independent verification:

- **Isolated missions (`svega mission`)**: Give each task its own external worktree, pass repository skills and conventions to the right role, and gate before independent verification.
- **Verdict ledger (`svega verdict`) & safe landing (`svega land`)**: Record independent live verdicts. If trunk moves and a rebase preserves the exact patch ID and policy hash, the verdict carries over without wasting another verification pass. Any gate loosening requires a Root countersign.
- **Operator visibility (`svega fleet ketchup`)**: Read a 30-second brief of active/stalled workers, verdicts, revert rate, and first-pass yield across linked worktrees.
- **Self-evolution (`svega evolve`)**: Mine recurring mistakes from reverts, fix commits, and failed runs; turn them into Policy Pack rules; audit and delete redundant prose.

See the [Inverted Pyramid Autopilot playbook](skills/svega-autopilot/SKILL.md) and [Self-evolution playbook](skills/svega-evolve/SKILL.md).

---

## Quickstart

**Requirements:** Linux or macOS, Node.js 22+, and Git. (`tar` on `PATH` is required for `svega pack bundle` and archive packs. Native Windows support is tracked in [#6](https://github.com/Sendatz/vega/issues/6).)

Install from source:

```sh
git clone https://github.com/Sendatz/vega.git vega
cd vega
npm ci
npm run build
npm link
```

*(Once published to npm, you will also be able to run `npm install -g @sendatz/vega`.)*

Verify your setup inside any Git worktree:

```sh
svega doctor    # check Node, Git, detected agents, and baseline status
svega init      # install skills and safety hooks into detected coding agents
svega check     # verify your current Git diff without modifying the repo
```

### Copy-paste prompts for your coding agent

Once `svega init` installs the skills, use them directly in your agent chat:

```text
/svega Check my current diff against the base branch and separate new findings or suppressions from pre-existing debt.
```

```text
/svega-pack Create an external team Policy Pack under ~/.config/svega/packs/my-team that locks .github/workflows and db/migrations against edits and blocks destructive deploy commands.
```

---

## Command Map

Run `svega --help` (or `svega <command> --help`) for the full list of commands and flags.

| Area | Key commands | What they do |
| --- | --- | --- |
| **Daily verification** | `check`, `context`, `baseline`, `test`, `verify`, `contract`, `formal` | Diff-scoped static checks, suppression audits, isolated tests, UI verification, OpenAPI/route contracts, and Quint models. |
| **Policy Packs & safety** | `pack`, `trust`, `install`, `scope`, `extend`, `config` | Layer locked org/team/project rules, validate pack assets, approve executable configs, install agent hooks/skills, and toggle optional integrations (`pstack` via `SVEGA_PSTACK=0` or `--no-pstack` on `context`/`doctor`/`init`/`mission`). |
| **Autonomous loop** | `scout`, `mission`, `verdict`, `land`, `fleet`, `agents`, `schedule`, `digest` | Isolate Builder/Verifier worktrees, carry verdicts across clean rebases, check trunk impact and merge-queue landing, monitor fleet health, and schedule recurring audits. |
| **Self-evolution & diagnostics** | `evolve`, `doctor`, `orchestrators`, `log` | Promote recurring mistakes into enforceable rules, prune redundant prose, inspect environment readiness, and read the external audit log. |

---

## Security & Trust Model

Vega never executes repository-local executable configs, custom check commands, test runners, or route extractors from an untrusted repository without explicit approval via `svega trust approve` (pinned by SHA-256). Read [SECURITY.md](SECURITY.md) for full details on Repository Trust, test isolation limits, opt-in signed receipts, and private vulnerability reporting.

## Further Reading

- [Security policy & vulnerability reporting](SECURITY.md)
- [Contributing guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Policy Pack authoring & templates](skills/svega-pack/references/pack-templates.md)
- [Inverted Pyramid Autopilot playbook](skills/svega-autopilot/SKILL.md)
- [Self-evolution playbook](skills/svega-evolve/SKILL.md)

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)).
