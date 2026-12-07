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
