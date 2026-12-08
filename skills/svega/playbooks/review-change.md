### Review change

**You own the independent review of a change you did not write. You do not edit the code.**

1. Find the base revision. Use `HEAD` for uncommitted changes, or `git merge-base <target> HEAD` for a branch or pull request. Read `policy.reviewCriteria` and the `pre-pr` conventions in `svega context --json`.
2. Run `svega check --base <base>`. Read every FAIL, ERROR, SKIP, and excluded command line. Record every skipped check and its reason for the reply.
3. Run `svega test --mode <name>` for each mode defined in `policy.tests`. Add `--isolated` for any mode that defines `isolatedCommand`.
4. Run specialized checks for the changed areas: API clients, routes, or OpenAPI specs → `svega check-api`; UI changes with `policy.verify` configured → `svega test-ui`; covered rules → follow `references/model-checks.md`, rerun `svega check-model --spec <id> --verify-mutants`, and record the observed property and broken case.
5. When you wrote the change, start an independent reviewer per Worker delegation and give it only the expected result and commit, not your explanation. When you did not write it, exercise the change through its real entry point and record the command, expected result, observed result, and each blocking review criterion.
6. When a pull request exists, record the review from its clean checkout: `svega pr record-review --pr <n> --owner <implementer> --verifier <reviewer> --decision pass --summary "<summary>" --evidence "<command -> observed>"` (or `pass-notes` / `fail`).

**Reply:** the base and head reviewed, each command and its result, every skipped check with its reason, blocking findings with file and line, the review decision and reviewer, and what was not verified.
