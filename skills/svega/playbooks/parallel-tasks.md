### Parallel tasks

**You own task decomposition, supervision, and every recorded review. Each pull request has one implementer. No implementer reviews its own pull request.**

1. When check setup is `built-in-only`, run `playbooks/setup.md` first and finish it before starting any parallel task.
2. When no tasks are named, run `svega suggest-tasks --json`. Choose valuable tasks with small scope. Split or sequence tasks that edit the same file. Give each task one responsibility and a closed contract with exact types, inputs, outputs, and boundaries. Plan waves with `svega task plan-waves --tasks <file|->`. Set implementation and full-check slots independently. Four implementers can work with one full-check slot when the machine is busy. See the [runnable wave-planning example](../references/cli.md#planning-waves). Choose cost-optimized targets with `svega select-agent --economics`.
3. Register each task and verify it before implementing: bugs follow `playbooks/bug-fix.md` steps 1-2, and planned changes follow `playbooks/change.md` steps 1-2. A task that stops there stays stopped. Apply the model decision in step 3 of the matching playbook (see `references/model-checks.md`) to each task and sequence changes to a shared model or external rule set.
4. Start all independent implementers in one message per Worker delegation: one worktree and one branch each from the target branch. Base a branch on another task only when it directly depends on that task.
5. Loop on `svega task next` until every task reaches `merged`, terminal `stopped`, or waiting for user approval:
   - `svega task status` and `svega task next` refresh remote branches, CI, and pull request state automatically. `task next` is not a dry run. Use the CLI reference to inspect its action array safely.
   - When notifications repeat, count them once only if the run, recipient, and message identifiers all match. Keep each distinct result, even when the text matches. Preserve each task's branch, evidence, and review state.
   - If each result opens a new conversation turn, stop assigning work to that sender. Collect pending results and release only your own workers as described below. For new work, use the host's parallel workers or batched delivery when `execution.spawn` permits. Send one progress summary per group.
   - Stalled task → close or release the superseded orchestrator worker, then start a fresh implementer from its last commit.
   - Implementer finished → close or release the implementer worker through the orchestrator, then run `playbooks/change.md` steps 5-7 (`svega task run-checks <id>`, independent reviewer, pull request, `svega task record-review <id>`). Close or release each reviewer worker once it reports. When `svega task run-checks <id>` prints a `Scope review advisory` (`needs-ai-scope-review`), include that prompt in the reviewer request and split the task when the reviewer returns `split`.
   - Two consecutive --fail reviews on one task -> challenge the premise, close the contract, or split the task into smaller units before a third attempt.
   - A diff deletes a test, adds a suppression, or weakens rules → record `--fail`, leave the task open and waiting for approval, and ask the user for `svega pr approve-rule-change`.
6. When merging was included in the request, run `playbooks/merge-pr.md` for each task in `review-passed`. Otherwise stop at `review-passed`. Close or release any remaining orchestrator worker when a task stops or merges.
7. Run `svega task status`. When `svega pack find-recurring-issues --json` shows a recurring problem with 2+ occurrences, name it in the reply as the next task.

**Reply:** one row per task (stage, check result, review decision and reviewer, pull request, merge status), merged count, first-review pass rate with denominator, base-failure reproduction rate with denominator, waiting approvals, and every terminal stop with its reason.
