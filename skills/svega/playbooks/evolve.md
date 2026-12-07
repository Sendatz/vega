### Evolve

**You own one mistake class, from evidence to an enforced rule. One class per run.**

1. Run `svega evolve mine --json`. Pick the class with the most hits in the paths this work touches. Read its cited commits and trail records. They share one cause → continue. They do not → stop and report.
2. A failure caused by the pack or by Vega itself is not a mistake class. Report it in one line: symptom and repro command / owner / fix / upstream candidate or local-only. Filing it stays with the operator.
3. Pick the strongest level that prevents the mistake: architecture, then types, then a pack check or locked guard, then a test, then one line of prose. Architecture and types are code changes: run `change.md` for them.
4. Pack rule: `svega evolve apply --pack <pack dir> --ids <class id> --dry-run`. Read the proposal. Run it again without `--dry-run`. Then `svega pack validate <pack dir>`.
5. The output asks for a re-pin → show the operator the manifest diff, wait for a yes, then `svega pack sync --force`.
6. Replay the past mistake outside the target worktree. A guard: `svega pack test-guard <pack dir> --command "<historical command>"` or `--write <historical path>` exits 2 and names the rule. A check or test: it fails on the old code and passes on the fix.
7. Run `svega evolve audit-prose`. Delete each instruction line the rule now enforces. Keep the rationale a person still needs.

**Reply:** the class and its evidence, the rule and its level, the replay result before and after, the prose lines removed.
