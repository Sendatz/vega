# Discipline

Craft rules for a host without pstack. The playbook decides what to do and in what order. These decide how.

1. Restate the goal and the smallest change that meets it before touching code.
2. Read the path end to end first: entry point, callers, existing tests, the conventions in `svega context --json`.
3. Bug: reproduce it through the entry point a user runs. Keep the command and the failing output. Then find the cause, not the first place a patch fits.
4. Planned work: write the finish contract first. Entry point, observable result, evidence.
5. One change per commit. No drive-by refactors, renames, or reformatting.
6. Repository conventions beat outside style advice. Locked policy beats both.
7. After each edit, run the narrowest check that covers it. Before you report, run the gate.
8. Diagnose a failure before you retry. The same fix failing twice means the diagnosis is wrong: stop and report what you learned.
9. Report commands and observed output, not intentions. Name what you did not verify.
