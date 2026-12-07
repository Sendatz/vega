### Bug fix

**You own the proof. A builder owns the fix. A verifier you did not brief on the fix owns the verdict.**

1. Register: `svega work add "<title>" --bug --owner <builder>`.
2. Reproduce on the base through the real entry point: `svega work repro <id> -- <command...>`. Not reproduced → `svega work stop <id> --reason not-reproduced`, report, stop.
3. Find the root cause. pstack on: poteto-mode's bug-fix playbook, diagnosis steps. Off: `discipline.md`.
4. Spawn one builder per the router's Delegation with the worktree, branch, base, repro command, root cause, and scope. Its first commit is a regression test that fails. Its second is the fix.
5. Gate: `svega work gate <id>`. Fail → a fresh builder with the output. Third builder fails → `svega work stop <id> --reason high-risk --note "max retries"`, report, stop.
6. Spawn one verifier, a different agent from the builder, with the verifier kickoff printed by `svega work gate <id>` and nothing about the fix. It reruns the repro and one neighbouring case, and reports command, expected, observed.
7. Open the PR from the builder's branch and record the verdict: `svega work verdict <id> --pass|--pass-notes|--fail --by <verifier> --evidence "<repro command → observed>" --summary "<summary>"`. Decision `--fail` → a fresh builder with the verifier's report, then step 5 (three fails stop the item automatically).
8. Stop here unless the request granted merge. Granted → `land.md`.

**Reply:** what was broken, the root cause, the fix, the failing-then-passing repro output verbatim, the verdict and who gave it, the PR.
