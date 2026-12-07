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
