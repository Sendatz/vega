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
