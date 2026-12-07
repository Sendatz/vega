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
  │     pattern checks · isolated tests · contracts · Quint  │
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
  │     landing guard · trunk impact · mistake -> policy     │
  └──────────────────────────────────────────────────────────┘
```

### 3. Prose → Locked Policy Packs

Markdown instructions are polite suggestions. Vega lets you layer enforceable **Policy Packs** on top of built-in defaults:

```text
personal → org → team → product → project → repo
```

- Mark non-negotiable org or team rules `enforce: "locked"` so downstream repos cannot override or disable them.
- Distribute packs from local paths, Git, npm, HTTPS, S3, GCS, or a custom scheme—pinned by SHA-256 and gated by explicit [Repository Trust](SECURITY.md#repository-trust-model).
- Add trust-free declarative regex rules with `svega pack add-rule`, promote a project pack to a team or org pack with `svega pack promote`, or mine recurring mistakes from Git history with `svega evolve`.

### 4. Zero-MCP, Harness-Agnostic

Always-on MCP servers bloat every agent's context window from turn 1. Vega ships lightweight skills, native safety hooks, and an on-demand CLI instead—zero MCP servers required.

- Works with **Claude Code, Codex, Cursor, Windsurf, Gemini CLI, OpenCode, Grok Build, T3**, or plain terminals.
- Works with **Node.js ≥ 22 and Git alone**; orchestrators (Git worktrees, Orca, T3, Conductor, Superset, Vibe Kanban) and `pstack` are strictly optional.

---

## Quickstart

**Requirements:** Linux or macOS, Node.js 22+, and Git. (`tar` on `PATH` is required for `svega pack bundle`, `svega pack promote`, and archive packs. Native Windows support is tracked in [#6](https://github.com/Sendatz/vega/issues/6).)

Install from npm:

```sh
npm install -g @sendatz/vega
```

Set up Vega and bootstrap a project Policy Pack inside any Git repository:

```sh
svega init                    # install skills and safety hooks into detected coding agents
svega pack bootstrap          # preview a project Policy Pack from scripts, CI, and history (executes nothing)
svega pack bootstrap --apply  # write, SHA-256 pin, trust, and baseline the pack
svega check                   # verify your current Git diff without modifying the repo
```

### Skills & SessionStart nudge

`/svega` is the single skill entry point across all installed harnesses. Type `/svega` followed by what you want built, fixed, verified, or configured:

```text
/svega set up
```

```text
/svega Fix the timeout bug in the retry loop and verify it end-to-end.
```

On **Claude Code**, **Codex**, and **Gemini CLI**, `svega init` also registers a lightweight read-only `SessionStart` hook (`svega hook session-start <harness>`). When you start a session in a `bare` repository with no applicable Policy Pack, it emits a single-line reminder to type `/svega` to set one up. Once the repository is `bootstrapped` or `governed` (or outside Git), it stays completely silent. Set `SVEGA_SESSION_NUDGE=off` to disable the nudge.

---

## Adopt at Your Own Pace

Vega reports your repository's readiness level in `svega status` and `svega check`:

### `bare` — Built-in checks in 1 minute (zero config)

Run `svega check` or `svega status` in any Git repository. Vega detects the stack, runs built-in diff-scoped checks (`tsc`/`vue-tsc`, `js-syntax`, policy audit, suppression audit), flags vacuous or skipped checks honestly, and lists ungated `package.json` and CI commands.

```sh
svega status   # inspect readiness level, effective checks, open work, and next step
svega check    # fail only on new issues or new suppressions in your diff
```

### `bootstrapped` — Project Policy Pack, pattern rules, and verify surfaces

Generate a project pack outside the repository with `svega pack bootstrap --apply`, then add trust-free declarative regex rules (`guard.patternChecks`) and runtime `verify.surfaces` as you learn what breaks:

```sh
svega pack bootstrap --apply
svega pack add-rule my-repo --id no-raw-sql --pattern "queryRawUnsafe" --files "src/**/*.ts" --reason "Use parameterized queries"
svega pack explain             # see every active rule and which pack owns it
svega test --mode unit         # run named test modes (add --isolated when configured)
svega verify                   # run pack-bundled browser or surface verification
```

### `governed` — Locked team/org packs, landing guard, and autonomous verification

Promote a proven project pack to your team or organization and lock non-negotiable rules (`enforce: "locked"`):

```sh
svega pack promote my-repo --to org --match-org my-org
```

Combine locked governance packs with `guard.requireLandingVerdict`, `svega work`, and `svega evolve` to enforce independent verification across every repository and agent harness. See the [Fleet playbook](skills/svega/playbooks/fleet.md) and [Self-evolution playbook](skills/svega/playbooks/evolve.md).

---

## One item, one path

`svega work` tracks every bug fix or change through a single proof-driven state machine. Stages advance only through recorded command output, gate proofs, independent verdicts, or observed Git/PR state—never by editing a stage flag by hand.

```text
framed ─► repro-verified ─► building ─► gated ─► verified ─► merged
                                                               │
                                         (stop-the-line) ──────┴─► stopped
```

A six-step bug fix from reproduction to verified merge:

```sh
svega work add "Fix retry timeout on 503" --bug
svega work repro w1 -- npm test -- retry.test.ts
svega work gate w1
svega work verdict w1 --pass --by verifier-1 --evidence "npm test retry.test.ts passed"
svega work land w1 --merge
svega work status
```

---

## Landing guard

Enable `guard.requireLandingVerdict` in any Policy Pack to make the installed PreToolUse hook refuse unverified landings—even when an agent never invokes `/svega`:

```json
{
  "guard": {
    "requireLandingVerdict": {
      "enabled": true,
      "enforce": "locked",
      "branches": ["main", "release/*"]
    }
  }
}
```

- **Blocked without a valid independent verdict:** `gh pr merge` (by number, URL, branch, or current branch), `gh api repos/<org>/<repo>/pulls/<n>/merge -X PUT`, and direct `git push` (including refspecs, `--all`/`--mirror`, deletes, `git -C`, wrappers, and nested `sh -c`) targeting protected branches. If `branches` is omitted, Vega resolves the repository's default branch automatically.
- **Allowed:** pushes to non-protected feature branches, tag pushes, `gh pr view`/`gh pr create`, merges with a valid passing independent verdict whose trunk impact is `merge`, and Vega's own `svega work land <id> --merge`.
- **Not intercepted:** merges via the GitHub web UI, direct HTTP clients (`curl`), or merge tools exposed by MCP servers. The PreToolUse hook is a seatbelt for shell-based agents; server-side branch protection and rulesets remain the control that cannot be bypassed.

---

## Command Map

`svega --help` shows the seven primary commands. Run `svega help --all` for every command, or `svega <command> --help` for options.

| Command | Key subcommands | What it does |
| --- | --- | --- |
| `init` | `--dry-run`, `--preset`, `--no-pstack` | Install skills, PreToolUse hooks, and `SessionStart` nudges into detected harnesses. |
| `status` | *(default inside a Git repo)* | Show readiness level (`bare`/`bootstrapped`/`governed`), ungated commands, open work, and next step. |
| `check` | `--base`, `--files`, `--full` | Run the diff-ratcheted deterministic gate, suppression audit, and `guard.patternChecks`. |
| `pack` | `bootstrap [--apply]`, `promote`, `add-rule`, `add`, `sync`, `explain`, `validate`, `test-guard` | Create, bootstrap, promote, pin, explain, and test hierarchical Policy Packs. |
| `work` | `add`, `repro`, `gate`, `verdict`, `land`, `status`, `next`, `stop` | Drive work through the proof-driven Builder/Verifier/Landing state machine. |
| `trust` | `status`, `approve`, `revoke`, `add-source`, `remove-source` | Manage SHA-256 Repository Trust approvals and trusted pack sources. |
| `doctor` | `--pstack`, `--no-pstack` | Diagnose Node, Git, harnesses, locks, trust, packs, and baseline status. |

<details>
<summary>Additional &amp; plumbing commands (<code>svega help --all</code>)</summary>

- **Gate &amp; configuration:** `context`, `config`, `install`, `test`, `verify`, `contract`, `formal`, `baseline`, `scope`, `extend`
- **Evolution &amp; history:** `evolve`, `digest`, `log`
- **Automation:** `agents`, `route`, `run`, `batch`, `scout`, `schedule`, `nightly-audit`, `nightly-fix`, `ticket-harvester`, `impact-scout`, `orchestrators`
- **Plumbing:** `hook` (`<harness>` and `session-start <claude|codex|gemini>`), `fleet`, `verdict`, `land`, `mission`

</details>

---

## Security & Trust Model

Vega never executes repository-local executable configs, custom check commands, test runners, or route extractors from an untrusted repository without explicit SHA-256 approval via `svega trust approve`. `svega pack bootstrap` preview executes nothing from the repository (`--apply` is the explicit trust step), and `guard.patternChecks` run in-process without shell execution. Read [SECURITY.md](SECURITY.md) for full details on Repository Trust, bootstrap and pattern-check boundaries, landing-guard limits, opt-in signed receipts, and private vulnerability reporting.

## Further Reading

- [Inverted Pyramid architecture redesign](docs/architecture/inverted-pyramid-redesign.md)
- [Security policy & vulnerability reporting](SECURITY.md)
- [Contributing guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Policy Pack authoring & templates](skills/svega/references/pack-templates.md)
- [Fleet playbook](skills/svega/playbooks/fleet.md)
- [Self-evolution playbook](skills/svega/playbooks/evolve.md)

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)).
