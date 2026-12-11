### Change

**You own the expected result and recorded review. One implementer owns the diff. A different reviewer who did not write it owns the review.**

1. Write the expected result: the entry point a user runs, the observable result, and the evidence the reviewer will collect. For two or more deliverables, use `playbooks/parallel-tasks.md`. Define a closed contract (exact types, inputs, outputs, and boundary rules) for one responsibility.
2. Register the task: `svega task add "<title>" --change --expected-result "<expected result>" --owner <implementer>`.
3. Plan the change using `pstack.skillPath` (when active) or `discipline.md`. Name the rule and the sequence that can break it. For mapped paths or a concrete sequence, follow `references/model-checks.md`.
4. Start one implementer per Worker delegation with the worktree, branch, base, expected result, and scope. The implementer implements the change, runs local checks, and commits on the task branch.
5. Run checks on the committed change: `svega task run-checks <id>`, and close or release the finished implementer worker through the orchestrator. On failure, start a fresh implementer with the failure output. After three failed implementation attempts, run `svega task stop <id> --reason high-risk --note "implementation retry limit reached"`, close any remaining orchestrator worker for the task, report, and stop.
6. Start one independent reviewer (a different agent from the implementer) with the reviewer instructions printed by `svega task run-checks <id>`. The reviewer exercises the entry point in the expected result plus one neighboring case, and reports the command, expected result, and observed result. When `svega task run-checks <id>` prints a `Scope review advisory`, include it in the reviewer instructions and split the task when the reviewer returns `split`.
7. Close or release the finished reviewer worker through the orchestrator. Open the pull request from the task branch and record the review: `svega task record-review <id> --pass --by <reviewer> --evidence "<command -> observed>" --summary "<summary>"` (or `--pass-with-notes` / `--fail`). On `--fail`, start a fresh implementer with the reviewer's report and return to step 5 (three failed reviews stop the task automatically). After two consecutive --fail reviews on the same task, challenge the premise and narrow the contract or split the task before starting a third implementer.
8. Stop here unless the request explicitly included merging. When merging is included, continue with `playbooks/merge-pr.md`.

**Reply:** what changed for the user, the expected result, the last lines of the check output, the review result and reviewer, the pull request, and what was not verified.
