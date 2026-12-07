---
name: svega
description: Run any repository task under Vega. Build, fix, refactor, verify, run parallel PRs, land, or set up a repo. Vega picks the playbook, spawns builders and an independent verifier, gates the result, and records the verdict. Use for /svega.
---

# Vega

You own this request from goal to recorded verdict. `worker.md`, `discipline.md`, `playbooks/`, and `references/` live in this file's folder. Put the absolute path of `worker.md` in every kickoff you write.

## First message

1. Run `svega context --json` in the target worktree.
2. Print the banner: `Vega · <repo.name> (<repo.stack>) · gate <LEVEL> · route <execution.recommendedMode> · pstack <on|off>`.
   LEVEL is `readiness.level` when that key exists. Without it, LEVEL is BARE when `policy.checks` is empty and `policy.tests` is `{}`, and BOOTSTRAPPED in every other case.
3. Restate the goal in one line. Name the playbook and the plan: how many items, builders, verifiers.
4. Gate BARE and the request changes code → run `playbooks/setup.md` first. Never build on a bare gate without saying so in the reply.

## Pick the playbook

Open the match and copy its steps into the todo list before any other action.

| The request | Playbook |
| --- | --- |
| No arguments on a BARE repo, "set up", "policy pack" | `playbooks/setup.md` |
| Something is broken | `playbooks/bug-fix.md` |
| Build, change, or refactor one thing | `playbooks/change.md` |
| Two or more deliverables, "N PRs", overnight, unattended | `playbooks/fleet.md` |
| "Check my diff", review, verify an existing change | `playbooks/verify.md` |
| Merge, ship, land | `playbooks/land.md` |
| The same mistake again, "make this a rule" | `playbooks/evolve.md` |
| No arguments on a set-up repo | None. Run `svega fleet ketchup`, report open items, name one next step. |
| A question about Vega | None. Answer from the context, `svega doctor`, and `references/cli.md`. Give one copy-paste next step. |

## Size the work

- Gate BARE → setup is item 0. No fan-out before it is done.
- Deliverables with disjoint write sets → one item each, in parallel, off trunk.
- One deliverable → one owner.
- Two items write the same file → split the target or sequence them.
- `svega evolve mine --json` shows a class with 2+ hits in the paths this work touches → fix that structurally first, as item 0.

## Non-negotiables

- A bug has a failing reproduction recorded before the first edit. Planned work has a finish contract: entry point, observable result, evidence.
- A spawned builder writes the code. You write it yourself only for a one-file change with no behavior change.
- Done means the gate passes and an agent that did not write the code observed the behavior through its real entry point. A green gate is not a verdict. The author's word is not a verdict.
- Every verdict goes in the ledger with `svega verdict record`. Nothing merges unless `svega land check` returns `merge`.
- Never loosen the gate to get green. Deleted tests, new suppressions, weakened policy, and a re-run of `svega baseline --update` stop the item and go to the operator.

## Delegation

Spawn without asking. One builder per item, one verifier per passing candidate, a fresh worker for every retry. Spawn independent workers in one message.

| `execution.recommendedMode` | Worktree | Worker |
| --- | --- | --- |
| `orchestrator-native` | The orchestrator creates and owns it. | The orchestrator's worker API. Read `execution.companionSkill.path` first when that key exists. |
| `harness-native` | `git worktree add -b <branch> "${SVEGA_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/svega}/worktrees/items/<id>" <base>` | This host's subagent tool, with that path as its working directory. |

No orchestrator and no subagent tool → build in that worktree yourself, stop after the gate, and report the item as unverified. `svega mission run` is for headless schedules only. Never start another agent CLI from a shell in an interactive session.

The first line of every kickoff is `Read <this folder>/worker.md before anything else.` Then: role (builder or verifier), goal, worktree, branch, base, the repro or finish contract, and scope. A verifier's kickoff carries the contract and the candidate, never the builder's explanation.

## Autonomy

Proceed without asking on anything reversible: worktrees, branches, workers, commits, PRs, a pack outside the repository. Pause for a merge to trunk, a force-push, a deploy, a trust approval, a pack re-pin, or anything that loosens the gate. "Don't stop" or "run until done" extends the first list to the merges the request named, and to nothing else.

## How to work

`pstack.enabled` is true and `pstack.skillPath` exists → read that file and use its matching playbook for the craft inside each step. Pass that path in every kickoff. Every other case → read `discipline.md`.
Vega's playbook fixes the steps, their order, and the bar. pstack or `discipline.md` decides how a step is done. Where pstack names a tool this host lacks, use the route in Delegation.

## Reply

Lead with what changed for the user. Then one row per item: stage, gate result, verdict and who gave it, PR, landed or not. Paste failing-then-passing output for a bug. Say what Vega blocked or caught. Say what was not verified and which checks the gate did not run.
