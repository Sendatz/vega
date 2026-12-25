### Merge pull request

**You own the merge process. Nothing merges on your judgment alone: `svega task check-merge` evaluates eligibility and `svega task merge` requests the merge.**

1. Merging requires explicit approval in this request. Without approval, run steps 2-3, report the merge assessment for each task, and stop.
2. Merge dependent pull requests bottom-up. Merge independent pull requests one at a time. Run `git fetch origin` before each assessment.
3. Check merge eligibility: `svega task check-merge <id>`, which reports the risk tier (`low`/`medium`/`high`). For a pull request that depends on a parent pull request, run `svega task check-merge <id> --stacked` (assessment only; never merge a dependent PR before its parent merges).
4. Act on the reported assessment:
   - Eligible to merge (`merge`) → run `svega task merge <id>` (add `--auto-merge` when the repository uses a merge queue or auto-merge; add `--risk-auto` when the request approves low-risk unattended merges, and hold `medium` and `high` for human review). Report whether GitHub confirmed the merge, added it to the queue, or enabled auto-merge. Vega removes clean Vega-owned worktrees after a confirmed merge. Then verify post-merge `main` checks with `svega pr watch-post-merge <pr>`.
   - Rebase required (`rebase-required`) → rebase onto the updated target branch, rerun `svega task run-checks <id>`, then `svega task status`. Still `review-passed` → return to step 3. Back in `in-progress` → run `playbooks/review-change.md` for the new commit.
   - Test combined changes (`check-merge-result`) → test the merged tree in a scratch worktree, rebase onto the tested target branch, and return to step 3.
   - Missing review (`blocked-no-verdict`) → run `playbooks/review-change.md`. Weakened checks (`blocked-unverified-loosening`) → restore the checks, or stop and ask the user for `svega pr approve-rule-change`.
   - Rebase limit reached (`hold-third-rebase`) → stop and report to the user for a decision.
   - Merge already requested (`hold-merge-request`) → inspect the PR on GitHub and run `svega task status`. Vega records an attempt before sending it. Even if delivery is uncertain, keep the record and do not retry. If the PR stays open, hold for a human decision. A new commit needs fresh checks and review. Use one local cache for the PR because other caches cannot see this record.
5. Remove any externally created worktree after a confirmed merge: `git worktree remove <path>`.

**Reply:** per pull request: the merge assessment, whether GitHub confirmed the merge, queued it, enabled auto-merge, or held it for a parent pull request or user decision, the review that allowed it, and any action needed from the user.
