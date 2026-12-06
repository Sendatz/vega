# Standalone discipline

1. Define the outcome and how to observe it. Use the resolved policy, repository instructions, and user requirements to choose acceptance checks. Break a multi-step change into units you can verify independently.
2. Inspect the current behavior and affected callers. For a reproducible bug, capture a failing test or a focused reproduction before editing when the repository's working agreement calls for it or the test is practical.
3. Make the smallest change that meets the acceptance criteria. Keep scratch files and Vega evidence in the external cache. For parallel work, give each builder its own prepared worktree.
4. Run the focused check from the changed worktree, then the applicable Vega gate and repository checks. Review the diff against the intended base and reproduce the original behavior through its normal entry point. Load `svega-verify` if you need to choose specialized checks.
5. Read the `pre-pr` and `any` conventions, including the PR template when present. Check every blocking `reviewCriteria` item against the diff and evidence. Report the change, commands, results, and any checks that could not run.

If a required workflow is blocked by Repository Trust, surface the command and its origin for review. Continue with permitted checks and record the blocked result.
