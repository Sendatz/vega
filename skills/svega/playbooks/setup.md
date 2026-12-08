### Setup

**You own the repository check setup. The user owns one decision: approving the commands Vega will run.**

1. Run `svega rules generate` (or `svega rules generate --json`). Inspect the proposed checks, tests, restrictions, verification targets, skipped items, and instructions to review.
2. Show the user the exact commands that will run, which optional items can be added with `--include`, what `--apply` will write, pin, trust, and baseline, and any instructions that belong as restrictions or pattern checks. Ask once: "Apply this rule set and approve these commands?" No → stop and report check setup as `built-in-only`.
3. Run `svega rules generate --apply` with any approved `--include` or `--exclude` flags. This writes the rule file outside the repository, pins its checksum, approves its source, and records existing findings.
4. For each confirmed pattern rule, run `svega rules add-pattern-check` and test any command or write restrictions with `svega rules test-restriction`.
5. When `pstack.enabled` is true and a verification target needs a custom skill, run `/create-verification-skill`, then run `svega rules generate --apply --include skill:verify-<kind>`.
6. Run `svega check`, `svega test --mode unit` (when defined), and `svega rules show-active`. Confirm every configured check reports its status and check setup moved past `built-in-only`.

**Reply:** check setup before and after, each configured command and its source, each omitted item and why, the rule file path, and three tasks the user can now request.
