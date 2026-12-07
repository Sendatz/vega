### Change

**You own the finish contract and the verdict. A builder owns the diff. A verifier that did not write it owns the proof.**

1. Write the finish contract: the entry point a user runs, the observable result, the evidence the verifier will collect. More than one deliverable → `fleet.md`.
2. Register: `svega work add "<title>" --change --contract "<contract>" --owner <builder>`.
3. Design. pstack on: poteto-mode's feature playbook, design steps. Off: `discipline.md`.
4. Spawn one builder per the router's Delegation with the worktree, branch, base, finish contract, and scope. It commits on its branch.
5. Gate: `svega work gate <id>`. Fail → a fresh builder with the output. Third builder fails → `svega work stop <id> --reason high-risk --note "max retries"`, report, stop.
6. Spawn one verifier, a different agent from the builder, with the verifier kickoff printed by `svega work gate <id>`. It exercises the entry point in the contract and one neighbouring case, and reports command, expected, observed.
7. Open the PR from the builder's branch and record the verdict: `svega work verdict <id> --pass|--pass-notes|--fail --by <verifier> --evidence "<command → observed>" --summary "<summary>"`. Decision `--fail` → a fresh builder with the verifier's report, then step 5 (three fails stop the item automatically).
8. Stop here unless the request granted merge. Granted → `land.md`.

**Reply:** what changed for the user, the finish contract, the last lines of the gate output, the verdict and who gave it, the PR, what was not verified.
