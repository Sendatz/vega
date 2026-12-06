---
name: svega-evolve
description: Mine recurring mistakes, turn them into durable Policy Pack rules, prove the rules on past failures, and remove redundant instructions.
disable-model-invocation: true
---

# Turn repeated mistakes into policy

Work on one mistake class at a time. Use the repository's effective policy and make changes in the Policy Pack layer that owns the rule.

## 1. Mine and confirm the recurrence

When you adopt a pack or fix a failure encountered during a run, pick one owner (target code, private pack, Vega core, environment, or unknown). Keep pack and tool failures out of `svega evolve apply`. Verify each changed capability with a passing case, a known violation, and a tool failure such as a missing dependency. Use this format for one line in the pack change's existing completion summary.

`symptom & repro command / owner / fix & positive+negative results / upstream disposition (local-only reason or OSS candidate)`

For an OSS candidate, build a minimal synthetic reproducer before proposing an upstream issue or PR. Strip private paths, repository names, secrets, and raw logs. Leave submission to the user.

Run `svega evolve mine --json` in the target worktree. Review the classes mined from Git reverts, fix commits, and rejected or failed outcome-trail entries. Read the cited commits or trail records. Confirm that they share a cause and select one concrete past mistake to replay. Treat the suggested level and rule as proposals.

## 2. Choose the strongest effective enforcement

Use the first level that prevents or reliably detects the confirmed mistake.

1. **Architecture.** Remove the invalid path through the system, such as a dependency across a forbidden module boundary.
2. **Types.** Make invalid states unrepresentable or reject them at an input boundary.
3. **Structured check or locked guard.** Use a required check for a pattern in code. Use a locked guard for a forbidden command or protected path. Give the finding a rule ID and a message that names the fix.
4. **Test.** Assert observable behavior when the mistake requires executing the code. Put the test in a required check or named test mode.
5. **Prose.** Keep a short instruction only where enforcement needs human judgment. Name the evidence the reviewer should inspect.

When architecture or types prevent the mistake, make that change in the code and use the pack to run the boundary or type check where needed.

## 3. Apply the rule and replay the mistake

Set `pack` to the authorized external `svega-pack.json`, `pack_dir` to its directory, and `class_id` to the confirmed class ID. Use the same mining options for mine and apply. Review the proposed changes before applying.

```sh
svega evolve apply --pack "$pack" --ids "$class_id" --dry-run
svega evolve apply --pack "$pack" --ids "$class_id"
svega pack validate "$pack_dir"
```

Validate the directory for packs with bundled assets. For a standalone manifest without bundled assets, pass `"$pack"` to `svega pack validate`.

Keep changes that fit the chosen enforcement level. A suggested review criterion can require regression evidence. Add the actual test if the rule needs mechanical enforcement. Review and approve the executable source under Repository Trust before running new check commands.

If apply reports `repinRequired: true` in JSON or asks you to refresh the pin, review the manifest diff and confirm the registered sources. Run `svega pack sync --force` to refresh their SHA-256 pins. Use `svega pack explain` to confirm the rule's origin and effective enforcement after registration or repinning. An unknown `class_id` exits with an error and leaves the pack unchanged.

Replay the exact past failure in a disposable checkout or fixture outside the target worktree. Confirm that the previous policy accepts it and that the new rule rejects it for the intended reason. Confirm that the repaired case passes. For a guard, evaluate the historical input without executing a blocked command or writing to a protected path.

```sh
svega pack test-guard "$pack" --write "$historical_path"
svega pack test-guard "$pack" --command "$historical_command"
```

Choose the command matching the mistake. A blocked guard preview returns exit code 2 and identifies the rule. Run a path preview from the target repository so relative patterns match against its Git root. For types, structured checks, and tests, run the enforcing command against the historical mistake or an equivalent mutant, then run it again with the fix. Record the commit or trail reference, the rule ID, and both results.

## 4. Delete redundant instructions

With the new policy active, run `svega evolve audit-prose`. Inspect the reported file, line, and enforcing rule. Delete the lines in `AGENTS.md` or `CLAUDE.md` whose full requirement is covered by the proven rule. Keep any rationale or exception that a person still needs. Rerun the effective check and prose audit and report the mistake class, proof, and removed lines.
