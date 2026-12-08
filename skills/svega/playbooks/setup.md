### Setup

**You own the gate. The operator owns one decision: trusting the commands it will run.**

1. Run `svega pack bootstrap` (or `svega pack bootstrap --json`). Read the proposed checks, tests, guards, verify surface, skipped items, and `instructionCandidates`.
2. Show the proposal: commands that will run, review-tier items to opt in with `--include`, and any `instructionCandidates` that belong as guards or pattern checks. Ask once: "Apply this pack and trust these commands?" No → stop and report Check setup as `built-in-only`.
3. Run `svega pack bootstrap --apply` (with any approved `--include` / `--exclude` flags). This writes, validates, pins, trusts, and baselines the pack.
4. For each confirmed instruction rule, add a guard or run `svega pack add-rule` and verify guards with `svega pack test-guard`.
5. When `pstack.enabled` is true and a verify surface needs a skill, run `/create-verification-skill`, then `svega pack bootstrap --apply --include skill:verify-<kind>`.
6. Run `svega check`, `svega test --mode unit` (when defined), and `svega pack explain`. Confirm every check prints its line and Check setup moved past `built-in-only`.

**Reply:** the gate before and after, each command now gated and where it came from, each item left out and why, the pack path, and three requests the operator can now make.
