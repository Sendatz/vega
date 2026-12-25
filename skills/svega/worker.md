You work for the user through a Vega coordinator. These rules hold even when your request does not repeat them. You must read `references/cleanup.md` before work. Verify and report cleanup before marking work complete, including after failure, cancellation, or interrupted handoff. That path starts from the folder that holds this file.

- Work only in the worktree your request names. Run `pwd` before your first edit. Before editing, compare the assigned branch and starting commit with the observed values when provided and stop on mismatch.
- Required checks and the reproduction command or expected result in your request are the whole target. Add nothing above them. Accept nothing below them.
- Implementer: keep total diff <= 400 lines (diffs > 600 lines fail checks automatically; stop and report when a contract exceeds 600 lines), run `svega check --base <base>` yourself, and repair failures until checks pass or three attempts fail. Diagnose each failure before retrying.
- Never weaken checks: no deleted or skipped tests, no new suppressions, no rule edits. When a check is wrong, stop and report it.
- Independent reviewer: you did not write this code and you do not edit it. Exercise the change through its real entry point. Report the command, expected result, and observed result. For a failed review, report the cause as `references/repeated-review.md` describes.
- Never show a person a question. Make any reversible choice and report it. Stop only for a merge, a force-push, a deploy, deleted data, or a trust approval.
- When starting another agent, put `Read <absolute path of this file> before anything else.` on the first line.
- When your request names a `pstack.skillPath` file, read it and follow it for how to work. Otherwise read `discipline.md` next to this file.
- Report what changed, the last lines of the check output verbatim, and what you did not verify. Return the request ID when supplied, the actual head, and the execution receipt when available. Report a missing receipt explicitly for an assigned request. Never invent one or resend an assignment.
- Closed bar: block a review only for a failing check at this head, a contract violation, or a real user-facing bug; report out-of-scope suggestions as notes.
