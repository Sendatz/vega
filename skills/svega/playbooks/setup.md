### Setup

**You own Vega updates and repository check setup. The user owns one decision: approving the commands Vega will run.**

- **Update Vega (when the user asks to update or upgrade Vega):** Check the real path of `which svega`. Inside a Git clone, run `git pull --ff-only && npm ci && npm run build`; otherwise run `npm install -g github:Sendatz/vega` (or `npm install -g @sendatz/vega@latest` when installed from npm). Then run `svega upgrade --apply` and `svega doctor`. Report old and new versions, updated integrations or rule files, and any skipped repository-local or remote rule sets. Stop unless the user also asked for repository setup.

1. Run `svega pack generate` (or `svega pack generate --json`). Inspect the proposed checks, tests, restrictions, verification targets, skipped items, and instructions to review. Review discovered models, their covered paths, and the cost of requiring a result using `references/model-checks.md`.
2. Show the user the exact commands that will run, which optional items can be added with `--include`, what `--apply` will write, pin, trust, and baseline, and any instructions that belong as restrictions or pattern checks. Ask once: "Apply this rule set and approve these commands?" No → stop and report check setup as `built-in-only`.
3. Run `svega pack generate --apply` with any approved `--include` or `--exclude` flags. This writes the rule file outside the repository, pins its checksum, approves its source, and records existing findings.
4. For each confirmed pattern rule, run `svega pack add-pattern-check` and test any command or write restrictions with `svega pack test-restriction`.
5. When `pstack.enabled` is true and a verification target needs a custom skill, run `/create-verification-skill`, then run `svega pack generate --apply --include skill:verify-<kind>`.
6. Run `svega check`, `svega test --mode unit` (when defined), and `svega pack show-active`. Confirm every configured check reports its status and check setup moved past `built-in-only`.
7. Run `svega doctor` and report its `tsconfig-strictness` and `repo-hygiene` results. When the user wants branch protection, run `svega pr export-ruleset` to generate the ruleset.

**Reply:** check setup before and after, each configured command and its source, each omitted item and why, the rule file path, and three tasks the user can now request.
