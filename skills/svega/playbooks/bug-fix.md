### Bug fix

**You own the reproduction and recorded review. One implementer owns the fix. A different reviewer who did not write the fix owns the review.**

1. Register the task: `svega task add "<title>" --bug --owner <implementer>`. If you know the implementer's harness and full model ID, you may add `--harness <harness> --model <full-id>` (see `references/cli.md`); never guess them.
2. First reproduce the failure on the base revision through the real entry point: `svega task reproduce <id> -- <command...>`. Not reproduced → run `svega task stop <id> --reason cannot-reproduce`, report, and stop.
3. Find the root cause using `pstack.skillPath` (when active) or `discipline.md`. When a retry, race, permission change, transfer, or interrupted migration caused the bug, name the forbidden outcome and follow `references/model-checks.md`.
4. Start one implementer per Worker delegation with the worktree, branch, base, reproduction command, root cause, and scope. The implementer writes a failing regression test, implements the fix, and commits both on the task branch.
5. Run checks on the committed change: `svega task run-checks <id>`, and close or release the finished implementer worker through the orchestrator. On failure, start a fresh implementer with the failure output. After three failed implementation attempts, run `svega task stop <id> --reason high-risk --note "implementation retry limit reached"`, close any remaining orchestrator worker for the task, report, and stop.
6. Start one independent reviewer (a different agent from the implementer) with the reviewer instructions printed by `svega task run-checks <id>` and nothing about how the fix works. The reviewer checks out the commit, reruns the reproduction command and one neighboring case, and reports the command, expected result, and observed result.
7. Close or release the finished reviewer worker through the orchestrator. Open the pull request from the task branch and record the review: `svega task record-review <id> --pass --by <reviewer> --evidence "<command -> observed>" --summary "<summary>"` (or `--pass-with-notes` / `--fail`). Before recording `--fail`, follow `references/repeated-review.md`. On `--fail`, start a fresh implementer with the reviewer's report and return to step 5 (three failed reviews stop the task automatically).
8. Stop here unless the request explicitly included merging. When merging is included, continue with `playbooks/merge-pr.md`.

**Reply:** what failed, the root cause, the fix, the failing-then-passing reproduction output verbatim, the review result and reviewer, and the pull request.
