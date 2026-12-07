---
name: svega-autopilot
description: Run the Inverted Pyramid Autopilot. Reproduce first, dispatch parallel PR owners, verify live behavior, supervise the fleet, and land verified changes.
---

# Inverted Pyramid Autopilot

Go deep first. Invest in codebase structure, types, and deterministic Policy Pack gates. Give small, high-value PRs to low-cost owners who can repair their own changes using gate feedback. Spend independent Verifier time once per passing candidate. Use the ledger to avoid repeating live verification when a rebase preserves the patch.

## Set up the run

1. Run `svega context --json` in the target repository. Read the Git base, effective policy, Repository Trust status, conventions, and available worker routes. Set the same external `SVEGA_CACHE_DIR` in each linked worktree. Fleet and verdict state are shared across linked worktrees and keyed by `git-common-dir`. Run verdict evaluation and landing checks from the candidate's clean checkout so the checked-out tree matches the head under review.
2. If discovery is needed, use `svega scout` for bugs, tickets, technical debt, or change impact. Pick work with a clear payoff and small scope. Park candidates that require approval outside the run's authority.
3. Fix structural causes before dispatching work that would repeat them. Resolve boundary violations in the design or types. Use Policy Pack checks and locked guards for constraints the gate can enforce. Use [the self-evolution playbook](../svega-evolve/SKILL.md) when a mistake recurs.
4. Define the maximum number of attempts and the landing mode. Assign Root, the operator or explicitly delegated policy owner who can authorize a gate loosening. Register each item with its branch, owner, and activity window.

When you upgrade, the shared stores import records from registered linked worktrees as you access them. For duplicate fleet IDs or PR references, an existing shared record takes precedence, followed by the newest legacy record. The original files stay available in the per-worktree cache.

```sh
svega fleet add --id "$item" --title "$title" --branch "$branch" \
  --owner "$owner" --model "$owner_model" --stage repro --stuck-after-ms 900000
```

## Stop-the-Line Repro

Before spending Builder tokens, run the smallest safe check that reproduces the reported failure on the base. For planned work, write an explicit finish contract with the entry point, observable result, and evidence the Verifier will collect. Save the reproduction command and result or the finish contract with the fleet item before dispatch.

For a non-reproducible bug, stop the item with the following command. Use `high-risk` when the authorized environment cannot reproduce or verify the work safely. Use `expected-behavior`, `operator-hold`, or `max-retries` for the corresponding stop. Preserve the evidence so a later owner can resume from it.

```sh
svega fleet update --id "$item" --stage stopped --stop-reason not-reproduced
```

For work that can proceed, set `finish_evidence` to the reproduction evidence or the planned work's finish contract. Dispatch only after the transition succeeds. Set `verify` after the deterministic gate passes and `land` when the independent verdict is valid.

```sh
svega fleet update --id "$item" --stage build --repro "$finish_evidence"
```

For planned work with a recorded finish contract, `svega fleet update --id "$item" --stage build --non-bug` also permits the transition. Once the gate passes, record the candidate PR with `svega fleet update --id "$item" --stage verify --pr "$pr"`.

## Give each PR one owner

Use the least expensive worker that can satisfy the finish contract. Give each owner one PR and one isolated worktree. Run independent PRs in parallel. Sequence dependent PRs on their intended bases.

| Route | Dispatch |
| --- | --- |
| Orchestrator workers (`execution.recommendedMode === "orchestrator-native"`, such as Orca) | Load `execution.companionSkill` when present (for example `orchestration`) and launch workers through the orchestrator's worker API. Let the orchestrator create/own the worktree (`svega mission prepare --mode orchestrator-native --worktree <path>` if using mission gating). Never bypass the orchestrator with raw shell CLI commands (`opencode run`, `claude -p`, `codex exec`) or `svega run` / `svega mission run`; honor agent-specific orchestrator constraints (such as using an existing worktree without `--effort` when passing `--model` to `opencode`). |
| Host-native subagents (`execution.orchestrator === "git-worktree"`, same agent host) | Set the Vega-prepared worktree as the subagent's working directory and verify the path before edits. |
| Headless schedule, CI, or no-orchestrator cross-agent fallback | Set `jobs` to a bounded job manifest and run `svega mission run --jobs "$jobs" --builder "$builder_target" --verifier "$verifier_target"` (or `svega run`). A manifest runs in order. For parallel PRs, run one bounded mission per independent job through the scheduler. |

For manual dispatch, use the native mission procedure to prepare isolated worktrees and collect deterministic evidence. Keep PR publication and finalization with the coordinator when using missions. [Native mission procedure](../svega/references/workflow-builder.md)

For headless execution, set `jobs` to the manifest path and `builder_target` and `verifier_target` to configured target IDs. To generate a nightly cron audit at 02:00, run `svega schedule --target cron --mode nightly-audit --hour 2 --minute 0`. Review the working directory, time zone, cache path, and credentials before activation. For a PR fleet, have the scheduler run the supervision, verdict, and landing steps alongside the missions. Put the live verification steps in each job prompt and require the headless Verifier to include its live proof reference in the verdict summary.

Give the owner the base, permitted scope, reproducible failure or finish contract, applicable policy, and gate commands. The owner runs `svega check` and required pack checks and tests, fixes findings, and repeats until green or the attempt budget runs out. These deterministic runs spend zero model tokens. Diagnose each failure before retrying. For a prepared mission, use the returned `run_id` and `job_id` with `svega mission gate "$run_id" "$job_id"`. Track the candidate, evidence, attempt count, and estimated owner cost.

## Collect one independent live verdict

Assign a fresh, read-only Verifier with a different identity from the PR author. In `svega mission`, Codex uses `--sandbox read-only`. Other harnesses rely on a post-run check that compares the worktree tree to its pre-review state. Give the Verifier the exact candidate tree and base, finish contract, gate results, and applicable review criteria. The Verifier exercises the feature through its normal entry point and records the command or interaction, expected result, observed result, and a durable evidence reference. Use the relevant UI flow, API call, CLI invocation, or behavior test. Compilation and green CI are gate evidence. A passing verdict also requires observed behavior.

For an approved mission, run `svega mission finalize "$run_id" "$job_id" --verdict approve --summary "$summary"` with the Verifier's summary. Finalization commits the approved tree and checks it against the gated tree. From a clean checkout of the finalized candidate, record the verdict with the mission's base, head, identities, summary, and gate evidence.

```sh
svega verdict record --from-mission "$run_id" --job-id "$job_id" --pr "$pr"
```

The import requires the gated base, finalized commit, and verified tree. Use explicit verdict flags to override identities, decision, summary, or evidence for that same patch. Add `--fleet-id "$item"` to associate a fleet item with the PR and advance it to `verify` when appropriate. If the base or head changes, gate and verify the new patch before recording a passing verdict.

Use `pass` when the contract is met, `pass-notes` for nonblocking notes, and `fail` for a blocker. In the following example, set `pr` to the PR number and use the same value for verdict recording, carry, and landing. Set `base` and `head` to the Git refs the Verifier inspected. Include `--model`, `--cost`, `--attempts`, and `--duration-ms` when measured.

```sh
svega verdict record --pr "$pr" --owner "$owner" --verifier "$verifier" \
  --base "$base" --head "$head" --decision pass --summary "$summary" \
  --gate-summary "$gate_summary" --evidence "$evidence"
```

Return a failed candidate to its owner with the evidence. After a rebase, set `base` and `head` to the new refs and run `svega verdict check --pr "$pr" --base "$base" --head "$head"`. A passing verdict can carry to a new head when the stable patch ID, exact delta fingerprint, and effective policy match. Reverify when the patch or policy changes or the earlier evidence no longer covers the finish contract. Check landing against the current trunk even when the verdict carries.

Use `--run-id` on verdict records to identify a verification attempt. By default, verdicts rely on trusted local identity strings. Receipt signing and issuer allowlists are opt-in. Set `SVEGA_VERIFIER_SIGNING_KEY` for Verifier verdicts and `SVEGA_ROOT_SIGNING_KEY` for Root countersigns. `SVEGA_SIGNING_KEY` is the shared fallback. Provide the applicable keys in the trusted environment that runs `svega verdict check` and `svega land` on signed receipts. Keep signing keys out of untrusted workers' reach. Set `SVEGA_REQUIRE_SIGNED_RECEIPTS=1` to require signatures. Use `SVEGA_AUTHORIZED_VERIFIERS` and `SVEGA_AUTHORIZED_ROOTS` to restrict issuers by role. To record an existing signature, pass its hexadecimal value with `--signature`. [Verdict and landing authentication](../../SECURITY.md#verdict-and-landing-authentication)

### Require Root countersign for gate loosening

Treat deleted tests, new suppressions, weakened policy, and disabled checks as gate loosening. Record the held patch as `fail`. Send Root the exact patch, reason, and the independent Verifier's proof. Root runs `svega verdict countersign --pr "$pr" --by "$root_id" --reason "$reason" --proof "$proof"`. Use a Root identity distinct from the author. The countersign binds to the PR reference, base, head, patch ID, and delta fingerprint. After Root signs and live evidence supports approval, record the passing verdict on the same patch.

## Supervise by side effects

On each tick, gather remote branch SHAs, CI state, and timestamped trail entries. Write the observations to an external JSON file keyed by fleet item ID. Set `pushedSha`, `ciState` (`pending`, `pass`, or `fail`), and `trailAt` when observed. Use `waitingOnHuman` for an explicit decision hold and `error` for observation failures.

```sh
svega fleet audit --observations "$observations" --json
```

Act on `replaceIds` immediately. Stop the stalled owner's writes and dispatch a replacement from the last usable commit. Set `new_owner` and `new_model` to the new assignment and record it in the trail. Include the new attempt count and trail timestamp with the assignment when available.

```sh
svega fleet update --id "$item" --owner "$new_owner" --model "$new_model" \
  --attempts "$attempts" --trail-at "$trail_at"
```

If the retry budget is exhausted, stop the item with `svega fleet update --id "$item" --stage stopped --stop-reason max-retries`. Leave explicit operator holds with the decision maker. Use `changedSinceLastTick` to keep unchanged ticks silent.

Use `svega fleet ketchup --observations "$observations"` at handoff or when the operator needs to act. Keep the brief readable in 30 seconds. Lead with landed PRs, owners to replace, stops and decisions, and the next action for each blocked PR. Link to the underlying evidence.

## Land against current trunk

Fetch the latest trunk and candidate head. Set `trunk` to the updated trunk ref, `base` to the candidate's base, and `rebases` to the number of rebase attempts for this item. Read the reported action.

```sh
svega land check --mode full --pr "$pr" --base "$base" --head "$head" \
  --trunk "$trunk" --rebased "$rebases"
```

For a stacked PR, set `stack_base` to its parent ref. Run `svega land check --mode stack --pr "$pr" --base "$stack_base" --head "$head" --trunk "$trunk"` to evaluate the child delta against trunk activity.

| Action | Next step |
| --- | --- |
| `merge` | Land in the authorized mode. |
| `rebase-required` | Rebase, rerun affected gates, check verdict carry, and reevaluate trunk impact. |
| `check-merge-result` | Verify the combined tree in isolation. If needed, rebase onto the tested trunk and reevaluate before attempting a full merge. |
| `hold-third-rebase` | Escalate to Root after two rebase attempts. |
| `blocked-no-verdict` | Obtain a valid independent live verdict for the current patch. |
| `blocked-unverified-loosening` | Restore the gate or obtain the matching Root countersign. |

For an authorized trunk merge, run `svega land merge --mode full --pr "$pr" --base "$base" --head "$head" --trunk "$trunk" --rebased "$rebases"`. Full mode uses an authenticated `gh` CLI to squash merge into the default branch. For repositories with a merge queue, add `--merge-queue` to request automatic merge. When GitHub confirms the PR merged into trunk, run `svega fleet update --id "$item" --stage merged --pr "$pr"` from `verify` or `land`. Check the provider state before retrying an unconfirmed merge.

For a stack handoff, run `svega land merge --mode stack --pr "$pr" --base "$stack_base" --head "$head" --trunk "$trunk"`. Record the verified handoff and any pending trunk work.

## Measure what lands

Run `svega fleet metrics` after the run. Use actual PR state and record reverts with `svega fleet update --id "$item" --reverted`. Record cost and attempts for failed and stopped work as well as successful work. Carry earlier attempt costs forward when updating an item or replacing a verdict so the report covers the full cost of the PR.

| KPI | Definition |
| --- | --- |
| Merged PRs | Fleet items confirmed merged to trunk. |
| Revert rate | Reverted merges divided by merged PRs. |
| First-pass yield | Items that reach landing or merge in one attempt, divided by all fleet items. |
| Cost per merged PR | Total recorded owner and Verifier cost divided by confirmed merges. |

Report the run's scope and sample size alongside the rates. Treat missing costs as incomplete accounting and cost per merge as unavailable when no PR lands. Use yield and revert rate alongside cost when choosing owner models and investing in new deterministic rules.
