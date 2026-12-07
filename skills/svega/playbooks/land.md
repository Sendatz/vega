### Land

**You own the merge. Nothing merges on your judgment: `svega work land` decides.**

1. A merge needs the operator's grant in this request. No grant → run steps 2-3, report the action for each item, stop.
2. A stack lands bottom-up. Independent PRs land one at a time. Run `git fetch origin` before each.
3. Check landing impact: `svega work land <id>`. A stack child uses `--mode stack`.
4. Act on the reported action:
   - `merge` → `svega work land <id> --merge`; add `--merge-queue` when the repository uses one. The engine confirms the merge on GitHub and removes clean Vega worktrees.
   - `rebase-required` → rebase, rerun `svega work gate <id>`, then `svega work status`. Still `verified` → step 3. Back in `building` → `verify.md` for the new patch.
   - `check-merge-result` → verify the merged tree in a scratch worktree, rebase onto the tested trunk, return to step 3.
   - `blocked-no-verdict` → `verify.md`. `blocked-unverified-loosening` → restore the gate, or stop and ask the operator for `svega verdict countersign`.
   - `hold-third-rebase` → stop and report to the operator.
5. For any external worktree, remove it after merge: `git worktree remove <path>`.

**Reply:** per PR: the landing action, merged or held and why, the verdict that permitted it, and anything the operator must decide.
