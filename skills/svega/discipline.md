# Discipline

Engineering habits when `pstack` is not active. The task instructions decide what to do and in what order. These rules decide how.

1. Restate the goal and the smallest change that meets it before touching code.
2. Read the path end to end first: entry point, callers, existing tests, and the conventions in `svega context --json`.
3. Bug: first reproduce the failure on the base revision through the entry point a user runs. Keep the command and failing output, then find the root cause.
4. Planned work: write the expected result first with the entry point, observable result, and evidence.
5. One change per commit. Keep edits within this task with no unrelated refactors, renames, or reformatting.
6. Repository conventions take priority over outside style advice. Locked rules take priority over both.
7. After each edit, run the narrowest check that covers it. Before reporting, run `svega check`.
8. Diagnose a failure before retrying. When the same fix fails twice, the diagnosis is wrong: stop and report what you learned.
9. Record what ran and what happened, not intentions. Name what you did not verify.
10. Close the contract before coding (exact types, inputs, outputs, and boundary rules). Split multi-concern work after two failed reviews before a third attempt.
