### Prevent recurring issues

**You own one observed recurring problem, from history evidence to one enforceable fix. Handle one problem per run.**

1. Run `svega pack find-recurring-issues --json`. Pick the recurring problem with the most occurrences in the paths this work touches. Read its cited commits and run history. Confirm they share one cause; otherwise stop and report.
2. A failure caused by a rule file or by Vega itself is not a project coding pattern. Report it in one line with the symptom, reproduction command, owner, fix, and whether it is local or upstream. The user decides whether to file it.
3. Choose the strongest layer that prevents the problem: architecture, types, a rule check or locked restriction, a test, or one line of instructions. Architecture and type fixes are code changes: run `playbooks/change.md`.
4. To add a suggested rule, preview first: `svega pack add-suggestions --rules-file <rules-dir> --ids <issue-id> --dry-run`. Review the diff, run again without `--dry-run`, and run `svega pack validate <rules-dir>`. Synthesize and backtest a new pattern rule with `svega pack synth-rule --id <rule-id> --pattern <text> --reason <text> --samples <file>` before adding it to the external rule pack. To promote a backtest-verified rule into that pack, run the same command with `--promote <pack-dir>`.
5. When a saved checksum changed, show the user the rule file diff, wait for confirmation, and then run `svega pack sync --update-all-checksums`.
6. Replay the past failure outside the target worktree. For a restriction, confirm `svega pack test-restriction <rules-dir> --command "<past command>"` or `--write <past path>` exits 2 and names the rule. For a check or test, confirm it fails on the old code and passes on the fix.
7. Run `svega pack find-covered-instructions`. Remove each prose instruction now enforced by the new rule while keeping the rationale a human still needs.

**Reply:** the observed problem and its evidence, the enforceable fix and its layer, the replay result before and after, and any instructions removed.
