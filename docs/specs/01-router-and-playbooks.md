# Spec 01 — PR 2: Skill router, worker contract, and playbooks

Target: `@sendatz/vega` (`svega`) at `fc3356a` (v0.1.0). Companion: `02-readiness-honest-check-and-cli.md` (PR 3).

## 0. Scope

PR 2 replaces six reference-style skills with one imperative router, one worker contract, one discipline file, and seven playbooks. It changes text under `skills/`, two README link blocks, and adds one test file. It changes no non-test file under `src/`.

Every command in every draft below exists in today's CLI. Nothing in PR 2 depends on PR 3, 4, or 5. Section 5 lists the exact lines that tighten when those PRs ship.

Out of scope: `readiness`, `SKIP`, grouped help, mission prompt changes (PR 3); `svega pack bootstrap` (PR 4); `svega work` (PR 5).

## 1. Decision: all five satellite skills become thin aliases

**Decision.** `svega-autopilot`, `svega-verify`, `svega-pack`, `svega-evolve`, and `svega-help` all stay as directories with a `SKILL.md` of at most 8 lines that points into `skills/svega/`. `BUNDLED_SKILLS` stays the same six names. `svega-pack`, `svega-evolve`, and `svega-help` keep `disable-model-invocation: true` and are marked deprecated in their description.

**Why removal cannot meet the bar.** An installed skill is a per-skill directory symlink `<harness>/skills/<name>` → `<svegaRoot>/skills/<name>` (`installSkill`, `src/adapters/harness-installer.ts:460`). Links are created and removed only inside `installHarnesses` / `uninstallHarnesses`, and only for names in `BUNDLED_SKILLS` (`updateSkills`, `:494-506`). Two consequences follow from that code:

- Deleting `skills/svega-pack/` from the package makes every existing link dangle from the moment the package is upgraded until the user next runs `svega init`. No command that runs in between can repair it.
- Dropping a name from `BUNDLED_SKILLS` means `updateSkills` never visits it again, so neither `init` nor `init --uninstall` would ever remove the orphaned link without a new retired-names list.

| | A. Remove three skills | B. Alias all five (chosen) |
| --- | --- | --- |
| Dangling links after package upgrade | Yes, until the next `svega init` | None, at any time |
| Non-test `src/` changes | `skill-ecosystem.ts` (new retired list), `harness-installer.ts` (prune on install and uninstall), `doctor.ts` (warn on stale links) | None |
| Existing assertions to rewrite | `phase5-mutants.test.ts:14`, `:265`, `:313-336`; `core/discovery.test.ts:313`, `:350`; `adapters/adapters.test.ts:177`, `:205`, `:245`, `:248`, `:283`, `:289`, `:320`, `:496` | None |
| `/svega-pack`, `/svega-evolve`, `/svega-help` typed by a user | "Skill not found" | Works, routes to the playbook |
| Model-visible skill list | 3 entries | 3 entries (the other three stay `disable-model-invocation: true`) |
| Cost | About 60 lines of installer code and tests, plus a migration window | 3 extra user-only slash entries, about 21 lines of text |

The critique's real defect was that the router told the model to use skills the model cannot invoke. That is fixed by the new router naming playbook files, never skills. It does not require deleting the directories.

**Removal path, for a later minor.** When the three deprecated aliases are finally dropped: add `RETIRED_SKILLS` next to `BUNDLED_SKILLS`; have `updateSkills` call `removeSkill` for each retired name on both install and uninstall (`skillOwnership` already recognises a dangling Vega-owned link because it uses `lstat` and `readlink` only); have the `harnesses` doctor check warn when a retired link exists. Ship that in the same release that deletes the directories. Not part of PR 2.

## 2. Directory tree after PR 2

```
skills/
  svega/
    SKILL.md                  router                      <= 90 lines
    worker.md                 kickoff contract            <= 12 lines
    discipline.md             craft rules without pstack  <= 14 lines
    playbooks/
      setup.md                                            <= 20 lines each
      change.md
      bug-fix.md
      fleet.md
      verify.md
      land.md
      evolve.md
    references/
      cli.md                  command reference and troubleshooting  <= 90 lines
      pack-templates.md       moved unchanged from skills/svega-pack/references/
  svega-autopilot/SKILL.md    alias -> playbooks/fleet.md   (model-visible)
  svega-verify/SKILL.md       alias -> playbooks/verify.md  (model-visible)
  svega-pack/SKILL.md         alias -> playbooks/setup.md   (user-only, deprecated)
  svega-evolve/SKILL.md       alias -> playbooks/evolve.md  (user-only, deprecated)
  svega-help/SKILL.md         alias -> references/cli.md    (user-only, deprecated)
```

Deleted: `skills/svega/references/routing-matrix.md`, `skills/svega/references/workflow-builder.md`, `skills/svega/references/standalone-discipline.md`, `skills/svega-help/references/recipes.md`, `skills/svega-pack/references/` (its one file moves).

Rules for every file under `skills/`:

1. Links and paths point only inside `skills/`. No `../../SECURITY.md`. A skill is read through the harness symlink, where `../svega/` resolves to the sibling link but `../../` leaves the skills folder.
2. No personal paths. Use `~/.config/svega/...` and `$HOME`.
3. `package.json` `files` already lists `skills/`, so the new nested folders ship with no manifest change.

## 3. File drafts

Each block is the complete file. Line counts are `wc -l` of the block.

#### `skills/svega/SKILL.md`

````markdown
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
````

#### `skills/svega/worker.md`

````markdown
You work for the operator, through a Vega coordinator. These rules hold even where your kickoff does not repeat them.

- Work only in the worktree your kickoff names. Run `pwd` before your first edit.
- The bar is the gate plus the repro or finish contract in your kickoff. Add nothing above it. Accept nothing below it.
- Builder: run `svega check --base <base>` yourself and repair until it passes or you have failed three times. Diagnose each failure before you retry.
- Never loosen the gate: no deleted or skipped tests, no new suppressions, no policy or pack edits, no `svega baseline --update`. If the gate is wrong, stop and report it.
- Verifier: you did not write this code and you do not edit it. Exercise the change through its real entry point. Report the command, the expected result, and the observed result.
- Never show a person a question. Make any choice you can undo and report it. Stop only for a merge, a force-push, a deploy, deleted data, or a trust approval.
- If you start an agent, the first line of its kickoff is `Read <absolute path of this file> before anything else.`
- If your kickoff names a `poteto-mode` path, read it and follow it for how to work. Without one, read `discipline.md` next to this file.
- Report what changed, the last lines of the gate output verbatim, and what you did not verify.
````

#### `skills/svega/discipline.md`

````markdown
# Discipline

Craft rules for a host without pstack. The playbook decides what to do and in what order. These decide how.

1. Restate the goal and the smallest change that meets it before touching code.
2. Read the path end to end first: entry point, callers, existing tests, the conventions in `svega context --json`.
3. Bug: reproduce it through the entry point a user runs. Keep the command and the failing output. Then find the cause, not the first place a patch fits.
4. Planned work: write the finish contract first. Entry point, observable result, evidence.
5. One change per commit. No drive-by refactors, renames, or reformatting.
6. Repository conventions beat outside style advice. Locked policy beats both.
7. After each edit, run the narrowest check that covers it. Before you report, run the gate.
8. Diagnose a failure before you retry. The same fix failing twice means the diagnosis is wrong: stop and report what you learned.
9. Report commands and observed output, not intentions. Name what you did not verify.
````

#### `skills/svega/playbooks/setup.md`

````markdown
### Setup

**You own the gate. The operator owns one decision: trusting the commands it will run.**

1. Run `svega extend suggest --json`. Read `run:` lines in `.github/workflows/*.yml`, `Makefile` targets, and the conventions in the context. List every lint, typecheck, format, and test command with its source file and line.
2. Run each command once on the clean tree. A command that fails now is existing debt: it stays out of the gate and goes in the reply.
3. Show the passing commands as a table: command, source, `check` or `test`. Ask once: "Trust these commands to run in the gate?" No → stop and report the gate as BARE.
4. `<id>` is `<org>-<repo>` from `context.repo` (`<repo>` alone without an org). `<dir>` is `~/.config/svega/packs/<id>`. Run `svega pack init <id> --scope project --out <dir>`.
5. Edit `<dir>/svega-pack.json`: set `match.repos` to `["<org>/<repo>"]`; add each static command to `checks` as `{ "id": "<name>", "command": "<command>" }` with no `ratchetMode`; put the test command in `tests.unit.command`. Structured parsers and guards: `references/pack-templates.md`.
6. Run `svega pack validate <dir>`, `svega pack add <dir>`, then `svega trust add-source <absolute dir>`.
7. Run `svega check`, then `svega test --mode unit`. Every pack check prints its own line and passes. `requires trust approval` → rerun step 6. `SHA-256 mismatch` after an edit → show the operator the diff, then `svega pack sync --force`.
8. Run `svega pack explain`. The pack is listed and each check shows `(project/<id>)`.

**Reply:** the gate before and after, each command now gated and where it came from, each command left out and why, the pack path, and three requests the operator can now make.
````

#### `skills/svega/playbooks/change.md`

````markdown
### Change

**You own the finish contract and the verdict. A builder owns the diff. A verifier that did not write it owns the proof.**

1. Write the finish contract: the entry point a user runs, the observable result, the evidence the verifier will collect. More than one deliverable → `fleet.md`.
2. Register: `svega fleet add --id <id> --title "<title>" --branch <branch> --owner <builder> --stage repro`, then `svega fleet update --id <id> --stage build --non-bug`.
3. Design. pstack on: poteto-mode's feature playbook, design steps. Off: `discipline.md`.
4. Spawn one builder per the router's Delegation with the worktree, branch, base, finish contract, and scope. It commits on its branch.
5. Gate in the builder's worktree: `svega check --base <base>`, then `svega test --mode unit` when `policy.tests.unit` exists. Fail → a fresh builder with the output. Third builder fails → `svega fleet update --id <id> --stage stopped --stop-reason max-retries`, report, stop.
6. Spawn one verifier, a different agent from the builder. It exercises the entry point in the contract and one neighbouring case, and reports command, expected, observed.
7. Open the PR from the builder's branch. From that clean worktree: `svega verdict record --pr <n> --fleet-id <id> --owner <builder> --verifier <verifier> --decision <pass|fail> --summary "<summary>" --evidence "<command → observed>"`. Decision `fail` → a fresh builder with the verifier's report, then step 5.
8. Stop here unless the request granted merge. Granted → `land.md`.

**Reply:** what changed for the user, the finish contract, the last lines of the gate output, the verdict and who gave it, the PR, what was not verified.
````

#### `skills/svega/playbooks/bug-fix.md`

````markdown
### Bug fix

**You own the proof. A builder owns the fix. A verifier you did not brief on the fix owns the verdict.**

1. Reproduce on the base through the real entry point. Keep the exact command and its failing output.
2. Register: `svega fleet add --id <id> --title "<title>" --branch <branch> --owner <builder> --stage repro`. Reproduced → `svega fleet update --id <id> --stage build --repro "<command> → <failing output>"`. Not reproduced → `svega fleet update --id <id> --stage stopped --stop-reason not-reproduced`, report, stop.
3. Find the root cause. pstack on: poteto-mode's bug-fix playbook, diagnosis steps. Off: `discipline.md`.
4. Spawn one builder per the router's Delegation with the worktree, branch, base, repro command, root cause, and scope. Its first commit is a regression test that fails. Its second is the fix.
5. Gate in the builder's worktree: `svega check --base <base>`, then `svega test --mode unit` when `policy.tests.unit` exists. Fail → a fresh builder with the output. Third builder fails → `svega fleet update --id <id> --stage stopped --stop-reason max-retries`, report, stop.
6. Spawn one verifier, a different agent from the builder, briefed with the repro command and nothing about the fix. It reruns the repro and one neighbouring case, and reports command, expected, observed.
7. Open the PR from the builder's branch. From that clean worktree: `svega verdict record --pr <n> --fleet-id <id> --owner <builder> --verifier <verifier> --decision <pass|fail> --summary "<summary>" --evidence "<repro command → observed>"`. Decision `fail` → a fresh builder with the verifier's report, then step 5.
8. Stop here unless the request granted merge. Granted → `land.md`.

**Reply:** what was broken, the root cause, the fix, the failing-then-passing repro output verbatim, the verdict and who gave it, the PR.
````

#### `skills/svega/playbooks/fleet.md`

````markdown
### Fleet

**You own the fleet: decomposition, supervision, and every verdict. Each PR has one builder. No builder verifies its own PR.**

1. Gate BARE → run `setup.md` as item 0 and finish it before any other item starts.
2. No items named → `svega scout --json`. Take the candidates with a clear payoff and a small scope. Split or sequence any two items that write the same file.
3. Per item, register it and prove it is worth building: a bug follows `bug-fix.md` steps 1-2, planned work follows `change.md` steps 1-2. An item that stops there stays stopped.
4. Spawn every builder in one message per the router's Delegation: one worktree and one branch each, off trunk. Stack a branch only on the item it builds on.
5. Loop until every item is `merged`, `stopped`, or waiting on the operator:
   - Branch pushed → `svega fleet update --id <id> --pushed-sha <remote sha>`. Then `svega fleet audit --json`.
   - An id in `replaceIds` → stop that owner and spawn a fresh builder from its last commit: `svega fleet update --id <id> --owner <new> --attempts <n>`. Third attempt fails → `--stage stopped --stop-reason max-retries`.
   - Builder done → `change.md` steps 5-7 for that item: gate, independent verifier, PR, verdict.
   - A diff deletes a test, adds a suppression, or weakens policy → record `--decision fail`, hold the item, ask the operator for `svega verdict countersign`.
6. Merge granted → `land.md` for each PR with a `pass` verdict. Not granted → stop at verified.
7. Run `svega fleet ketchup`, then `svega fleet metrics`. `svega evolve mine --json` shows a class with 2+ hits → name it in the reply as the next item.

**Reply:** one row per item (stage, gate, verdict and verifier, PR, landed or not), then merged count, first-pass yield, revert rate, cost per merged PR, and every stop with its reason.
````

#### `skills/svega/playbooks/verify.md`

````markdown
### Verify

**You own the verdict on a change you did not write. You do not edit it.**

1. Find the base. Uncommitted work → `HEAD`. A branch or PR → `git merge-base <trunk> HEAD`. Read `policy.reviewCriteria` and the `pre-pr` conventions in the context.
2. Run `svega check --base <base>`. Read every FAIL, ERROR, and SKIP line. A BARE gate, a SKIP, and a JS or TS repo with no `tsconfig.json` or `jsconfig.json` are coverage gaps: name each in the reply.
3. Run `svega test --mode <name>` for each mode in `policy.tests`. Add `--isolated` when the mode has an `isolatedCommand`.
4. Changed inputs select the specialized checks: API calls, routes, or an OpenAPI file → `svega contract`; browser behavior with `policy.verify` set → `svega verify`; a modelled invariant → `svega formal --spec <id>`.
5. You wrote the change → spawn one verifier per the router's Delegation and give it the contract, not your reasoning. You did not write it → you are the verifier. Exercise the change through its real entry point. Record command, expected, observed, and each blocking review criterion as met or unmet.
6. A PR exists → from its clean checkout: `svega verdict record --pr <n> --owner <author> --verifier <verifier> --decision <pass|pass-notes|fail> --summary "<summary>" --evidence "<command → observed>"`.

**Reply:** the base and head reviewed, each command with its result, blocking findings with file and line, the verdict and who gave it, what was not verified.
````

#### `skills/svega/playbooks/land.md`

````markdown
### Land

**You own the merge. Nothing merges on your judgment: `svega land check` decides.**

1. A merge needs the operator's grant in this request. No grant → run steps 2-3, report the action for each PR, stop.
2. A stack lands bottom-up. Independent PRs land one at a time. Run `git fetch origin` before each.
3. From the PR's clean checkout: `svega land check --mode full --pr <n> --rebased <count>`. A stack child uses `--mode stack --base <parent ref>`.
4. Act on the reported action:
   - `merge` → `svega land merge --mode full --pr <n> --rebased <count>`; add `--merge-queue` when the repository uses one. Forge confirms the merge → `svega fleet update --id <id> --stage merged --pr <n>`.
   - `rebase-required` → rebase, rerun `svega check --base <base>`, then `svega verdict check --pr <n>`. Valid → step 3 with `<count>` plus one. Invalid → `verify.md` for the new patch.
   - `check-merge-result` → verify the merged tree in a scratch worktree, rebase onto the tested trunk, return to step 3.
   - `blocked-no-verdict` → `verify.md`. `blocked-unverified-loosening` → restore the gate, or stop and ask the operator for `svega verdict countersign`.
   - `hold-third-rebase` → stop and report to the operator.
5. Remove the worktree of each merged item: `git worktree remove <path>`.

**Reply:** per PR: the landing action, merged or held and why, the verdict that permitted it, and anything the operator must decide.
````

#### `skills/svega/playbooks/evolve.md`

````markdown
### Evolve

**You own one mistake class, from evidence to an enforced rule. One class per run.**

1. Run `svega evolve mine --json`. Pick the class with the most hits in the paths this work touches. Read its cited commits and trail records. They share one cause → continue. They do not → stop and report.
2. A failure caused by the pack or by Vega itself is not a mistake class. Report it in one line: symptom and repro command / owner / fix / upstream candidate or local-only. Filing it stays with the operator.
3. Pick the strongest level that prevents the mistake: architecture, then types, then a pack check or locked guard, then a test, then one line of prose. Architecture and types are code changes: run `change.md` for them.
4. Pack rule: `svega evolve apply --pack <pack dir> --ids <class id> --dry-run`. Read the proposal. Run it again without `--dry-run`. Then `svega pack validate <pack dir>`.
5. The output asks for a re-pin → show the operator the manifest diff, wait for a yes, then `svega pack sync --force`.
6. Replay the past mistake outside the target worktree. A guard: `svega pack test-guard <pack dir> --command "<historical command>"` or `--write <historical path>` exits 2 and names the rule. A check or test: it fails on the old code and passes on the fix.
7. Run `svega evolve audit-prose`. Delete each instruction line the rule now enforces. Keep the rationale a person still needs.

**Reply:** the class and its evidence, the rule and its level, the replay result before and after, the prose lines removed.
````

#### `skills/svega-autopilot/SKILL.md`

````markdown
---
name: svega-autopilot
description: Run parallel PRs under Vega. Reproduce first, one builder per PR, an independent verdict for each, land what verifies. Alias for the Fleet playbook of /svega.
---

Read `../svega/SKILL.md` in full. Then run `../svega/playbooks/fleet.md` for this request.
````

#### `skills/svega-verify/SKILL.md`

````markdown
---
name: svega-verify
description: Verify an existing change under Vega with the gate, the policy's test modes, and an independent verdict. Alias for the Verify playbook of /svega.
---

Read `../svega/SKILL.md` in full. Then run `../svega/playbooks/verify.md` for this request.
````

#### `skills/svega-pack/SKILL.md`

````markdown
---
name: svega-pack
description: Deprecated alias. Use /svega set up. Creates or extends a Policy Pack for this repository.
disable-model-invocation: true
---

Read `../svega/SKILL.md` in full. Then run `../svega/playbooks/setup.md`. For an org, team, or product pack, use `../svega/references/pack-templates.md` for the manifest and its distribution.
````

#### `skills/svega-evolve/SKILL.md`

````markdown
---
name: svega-evolve
description: Deprecated alias. Use /svega make this a rule. Turns one recurring mistake into an enforced Policy Pack rule.
disable-model-invocation: true
---

Read `../svega/SKILL.md` in full. Then run `../svega/playbooks/evolve.md` for this request.
````

#### `skills/svega-help/SKILL.md`

````markdown
---
name: svega-help
description: Deprecated alias. Ask /svega your question. Explains Vega setup, Policy Packs, trust, and troubleshooting.
disable-model-invocation: true
---

Read `../svega/SKILL.md` in full. Run no playbook and change nothing. Answer in the user's language from `svega context --json`, `svega doctor`, and `../svega/references/cli.md`. Give exactly one copy-paste next step.
````

#### `skills/svega/references/cli.md` (contract, not a full draft)

At most 90 lines, three parts:

1. **Primary commands.** One table row per command the playbooks use: `init`, `doctor`, `context`, `check`, `test`, `pack`, `trust`, `fleet`, `verdict`, `land`, `evolve`. Columns: command, what it decides, the one form to copy.
2. **Everything else.** One line per remaining command, grouped as Gate, Work and landing, Automation, Setup and plumbing. The one-line summaries are the ones fixed in spec 02 section 7, so PR 3 can pin this file to `svega help --all`.
3. **Troubleshooting.** Exactly these rows, each ending in one command:

| Symptom | Next step |
| --- | --- |
| `requires trust approval for <pack>` | `svega trust add-source <pack source>` |
| `requires trust approval for .svega.json` | `svega trust approve` |
| `SHA-256 mismatch for pack <id>` | Review the pack diff, then `svega pack sync --force` |
| `requires a SHA-256 pin` | `svega pack sync` |
| A pack applies to the wrong repositories | Add `match.repos` to its manifest, then `svega pack sync --force` |
| pstack must be off for one repository | `{"pstack":{"enabled":false}}` in `.svega.json` |
| pstack must be off everywhere | `svega config set pstack off` |

The pstack section is two rows. The router reads `pstack.enabled` and nothing else. Signing-key environment variables are not repeated here: `SECURITY.md` owns them.

## 4. What each old file became

| Old | New home |
| --- | --- |
| `svega/SKILL.md` sections 1-4 | Router `First message`, `Delegation`, `How to work` |
| `svega/references/standalone-discipline.md` | `discipline.md`, hedges removed |
| `svega/references/routing-matrix.md` | Router `Delegation` table. Its verification-by-capability table is `verify.md` steps 2-4. |
| `svega/references/workflow-builder.md` | Deleted. Interactive playbooks use `fleet` + `check` + `verdict record`. The mission state machine stays documented by `svega mission --help` for headless use. |
| `svega-autopilot/SKILL.md` (140 lines) | `fleet.md` (18 lines), `land.md`, router non-negotiables |
| `svega-verify/SKILL.md` | `verify.md` |
| `svega-pack/SKILL.md` | `setup.md`. The five-scope interview is gone. Org and team authoring stays in `pack-templates.md`. |
| `svega-evolve/SKILL.md` | `evolve.md`. The duplicated "record adoption" paragraph survives once, as step 2. |
| `svega-help/SKILL.md` + `recipes.md` | `references/cli.md` |

Engine facts the drafts rely on, each checked against `fc3356a`:

- `fleet add` requires `--id --title --branch --owner`; `repro → build` requires `--repro` or `--non-bug` (`src/core/fleet.ts:202`).
- `fleet update` without `--stage` keeps the stage, so `--pushed-sha` alone is a liveness update (`src/cli.ts:1239`). This lets `fleet.md` supervise without a hand-written observations file.
- `verdict record` requires at least one `--evidence`, a clean checkout of the candidate, and with `--fleet-id` an integer `--pr`; it advances the item to `verify` on a non-fail decision (`src/cli.ts:1108-1137`, `:948-963`).
- `land check` defaults to `--mode full`; `land merge` defaults to `--mode stack`, so `land.md` passes `--mode full` explicitly (`src/cli.ts:1173`).
- A custom check with the default `exit-code` parser reports its finding at file `.` line 1 (`src/core/finding-parsers.ts:266-271`). With `ratchetMode` `diff-lines` or `diff-files` that finding is never in the diff, so the check never blocks. `setup.md` step 5 therefore says "with no `ratchetMode`", and step 2 keeps commands that fail today out of the gate, because an `exit-code` check cannot ratchet existing debt.
- A worktree under `<cache>/worktrees/items/<id>` passes Vega's own state-path guard: mission worktrees already live under `<cache>/worktrees/mission/` and are gated in place.

## 5. Lines that tighten when later PRs ship

The drafts are correct before and after each PR. These are the lines to simplify afterwards. None of them breaks if left alone.

| File and line | Today | After |
| --- | --- | --- |
| Router, First message 2 | Fallback LEVEL rule from `policy.checks` and `policy.tests` | **PR 3:** delete the fallback sentence; `readiness.level` always exists |
| Router, table row "No arguments on a set-up repo" | `svega fleet ketchup` | **PR 3:** `svega` (bare) prints readiness, open items, and the next step |
| Router, Delegation table | Two rows of route prose and one `git worktree add` line | **PR 3:** replace the table with "Do what `execution.spawn` says." **PR 5:** `svega work add` creates the worktree and prints the kickoff |
| `verify.md` step 2 | Names the missing-`tsconfig.json` gap by hand | **PR 3:** delete that clause; the gate prints `SKIP` and `Not gated:` itself |
| `setup.md` step 5 | Sets `match.repos` by hand | **PR 3:** `pack init --scope project` writes it; the step only confirms it |
| `setup.md` step 7 | Maps two error strings to their fix | **PR 3:** delete both mappings; each error ends with its own `Run:` line |
| `setup.md` steps 1-2, 4-6 | Six commands and a JSON edit | **PR 4:** `svega pack bootstrap` prints the proposal, step 3 asks, `svega pack bootstrap --apply` does the rest |
| `change.md`, `bug-fix.md` steps 2, 5, 7 | `fleet add`, `fleet update`, `check`, `verdict record` with carried ids | **PR 5:** `svega work add`, `svega work repro <id> -- <command>`, `svega work gate <id>`, `svega work verdict <id>` |
| `fleet.md` step 5 | Hand-fed `--pushed-sha`, then `fleet audit` | **PR 5:** loop on `svega work next`; the engine observes remotes and CI |
| `land.md` steps 3-4 | `land check`, `land merge`, `fleet update --stage merged` | **PR 5:** `svega work land <id> [--merge]` |
| `worker.md` builder rule | "no `svega baseline --update`" is prose | **PR 5:** the engine owns the baseline per item; delete the clause |

## 6. Layer compliance and test changes

**`AGENTS.md` layers.** PR 2 adds no import and touches no file in layers 1-5. The one new file is a test at the `src/` root. It imports only `node:*` modules and locates the CLI the way `src/phase5-mutants.test.ts:12` does (`new URL('./cli.js', import.meta.url)`), so `no-cli-imports` and every other `.dependency-cruiser.cjs` rule is untouched.

**Invariants.** Zero-touch holds: the drafts create packs under `~/.config/svega/packs/` and worktrees under the cache root. The tracked-files personal-path test (`src/phase5-mutants.test.ts:303`) covers `skills/` and stays green: the drafts contain no absolute home path. Vendor neutrality: the only third-party names are `pstack` and `poteto-mode`, which `src/core/skill-ecosystem.ts` already names.

**Existing tests.** No existing assertion changes. All six directories still hold a `SKILL.md` whose frontmatter `name:` equals the directory name, which is everything `phase5-mutants.test.ts:265`, `:335`, `core/discovery.test.ts:313`, and the `adapters.test.ts` fixtures check.

**New test: `src/skills-contract.test.ts`.** It turns the rules above into structure, so a later edit cannot quietly bring the hedges back.

1. The six skill directories exist. `svega-pack`, `svega-evolve`, and `svega-help` have `disable-model-invocation: true`. `svega`, `svega-verify`, and `svega-autopilot` do not.
2. Each alias `SKILL.md` is at most 8 lines and contains `../svega/SKILL.md`.
3. `skills/svega/playbooks/` holds exactly `setup.md`, `change.md`, `bug-fix.md`, `fleet.md`, `verify.md`, `land.md`, `evolve.md`.
4. Each playbook is at most 20 lines. Its first non-blank line after the heading starts and ends with `**`. Its last non-blank line starts with `**Reply:**`.
5. Budgets: `SKILL.md` ≤ 90, `worker.md` ≤ 12, `discipline.md` ≤ 14, `references/cli.md` ≤ 90, and router + worker + discipline + playbooks ≤ 300 lines in total.
6. No hedge words in the router, `worker.md`, `discipline.md`, or any playbook. Pattern, case-insensitive, on word boundaries: `should|could|might|consider|try to|if possible|when practical|as needed|when present|where appropriate|as appropriate|authorized`.
7. The router contains the literal `Read <this folder>/worker.md before anything else.` and names every playbook file.
8. Every relative path in a skill file that starts with `../`, `playbooks/`, or `references/`, or equals `worker.md` or `discipline.md`, resolves to a tracked file. No path contains `../../`.
9. Every `svega <word>` not preceded by `/` in any file under `skills/` (excluding `pack-templates.md`) names a real command (`/svega set up` is a prompt, not a command): the test runs `<cli> <word> --help` and expects exit 0. This holds unchanged across the PR 3 help rewrite, and it fails the day a playbook names `svega work` before PR 5 ships.

**Docs.** `README.md` and `README.ja.md`, lines 107, 118, 155, 182-184: point the three links at `skills/svega/references/pack-templates.md`, `skills/svega/playbooks/fleet.md`, and `skills/svega/playbooks/evolve.md`, and replace the `/svega-pack` prompt with `/svega set up`. Add a `CHANGELOG.md` entry: router rewrite, three aliases deprecated.

## 7. Acceptance checks

Each is a command or a transcript property that can fail.

1. `npm run check` passes with no change to any existing test file.
2. `git diff --stat fc3356a -- src ':!src/skills-contract.test.ts'` is empty.
3. `wc -l skills/svega/SKILL.md skills/svega/worker.md skills/svega/discipline.md skills/svega/playbooks/*.md` totals at most 300, and no playbook exceeds 20.
4. `grep -rniwE 'should|could|might|consider|authorized' skills/svega/SKILL.md skills/svega/worker.md skills/svega/discipline.md skills/svega/playbooks` prints nothing.
5. After `svega init --home <tmp>` on a build of this PR, `find <tmp> -xtype l` prints nothing: no dangling link. The same holds when `init` ran on `fc3356a` first and the package was then replaced by this PR with no second `init`.
6. In a host's model-visible skill list after install, exactly `svega`, `svega-autopilot`, and `svega-verify` appear.
7. Transcript, pack-less repository, request `/svega fix <bug>`: the first reply contains the banner with `gate BARE`, names `setup.md`, and shows the trust table before any edit to the repository.
8. Transcript, set-up repository, request `/svega fix <bug>`: in order, a failing repro output, `svega fleet update ... --repro`, a spawned builder whose kickoff starts with `Read ` and ends its first line with `worker.md before anything else.`, `svega check --base`, a verifier with a different identity, `svega verdict record`.
9. Transcript, request with five disjoint deliverables: five `svega fleet add` calls and five builders spawned in one message, with no clarifying question first.
10. Transcript with pstack removed from the host: the same steps in the same order as check 8, with `discipline.md` read instead of `poteto-mode`.
11. After following `setup.md` in repository A, `svega pack explain` in an unrelated repository B does not list the pack.

Checks 7-9 become skill evals. Checks 1-6 run in CI.

## 8. Risks

- **Two routers when pstack is on.** The agent reads the Vega router and then `poteto-mode`. The router settles precedence in two sentences: Vega fixes steps, order, and bar; pstack decides how. If transcripts still show the agent abandoning the Vega playbook for poteto-mode's, the fallback is to pass the pstack path only in worker kickoffs and keep the coordinator on the Vega playbook alone.
- **Worktree for harness-native hosts is one raw `git` line.** It is the only non-`svega` command the router mandates. It exists because no `svega` command creates a bare worktree today without also opening a mission. PR 3's `execution.spawn` and PR 5's `work add` remove it.
- **Existing debt and `exit-code` checks.** `setup.md` leaves failing commands out of the gate instead of baselining them. This is stricter than the critique's "seed the baseline" and is forced by the parser behavior in section 4. PR 4's bootstrap can use structured parsers where the tool is known and then ratchet properly.
- **Copy-mode installs on Windows are not refreshed by an upgrade.** A copied skill directory stays at the old version until reinstalled. This predates PR 2 and each copied skill remains internally consistent. CI covers Linux and macOS only.
- **Not verified here.** These drafts were checked against the CLI source, not run in a live host. Section 7 checks 7-10 are the first live evidence.
