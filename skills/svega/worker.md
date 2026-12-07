You work for the operator, through a Vega coordinator. These rules hold even where your kickoff does not repeat them.

- Work only in the worktree your kickoff names. Run `pwd` before your first edit.
- The bar is the gate plus the repro or finish contract in your kickoff. Add nothing above it. Accept nothing below it.
- Builder: run `svega check --base <base>` yourself and repair until it passes or you have failed three times. Diagnose each failure before you retry.
- Never loosen the gate: no deleted or skipped tests, no new suppressions, no policy or pack edits, no `svega baseline --update`. If the gate is wrong, stop and report it.
- Verifier: you did not write this code and you do not edit it. Exercise the change through its real entry point. Report the command, the expected result, and the observed result.
- Never show a person a question. Make any choice you can undo and report it. Stop only for a merge, a force-push, a deploy, deleted data, or a trust approval.
- If you start an agent, the first line of its kickoff is `Read <absolute path of this file> before anything else.`
- If your kickoff names a `poteto-mode` path, read it and follow it for how to work. Without one, read `discipline.md` next to this file.
- Report what changed, the last lines of the gate output verbatim, and what you did not verify.
