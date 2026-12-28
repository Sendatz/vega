# Vega CLI reference

## Primary commands

| Command | What it does | Example |
| --- | --- | --- |
| `init` | Set up Vega and install its integration in detected coding tools | `svega init` |
| `doctor` | Find problems with the installation or this repository's settings | `svega doctor` |
| `status` | Show check settings, open tasks, and the next step | `svega status` |
| `check` | Run static checks on the current changes | `svega check --base <base>` |
| `pack` | Create and manage rule packs for checks, tests, and restricted operations | `svega pack show-active` |
| `trust` | Manage approvals to run commands from this repository or a rule source | `svega trust status` |
| `task` | Track a bug fix or change from creation through review and merge | `svega task status` |

## Everything else

| Area | Commands |
| --- | --- |
| Setup | `integrations` installs or removes tool integrations. `config` manages user settings. `upgrade` previews or applies updates (`--check-remote` reads upstream versions). `help` lists options. |
| Repository | `context` prints settings and execution routes. `repositories` selects organizations and folders. `extensions` registers instructions and procedures. |
| Checks | `svega test --mode <name>` runs a suite. `test-ui` runs UI or custom checks with a time limit (`verify.timeoutMs`, a positive integer, default 1800000 ms or 30 minutes). A timeout is an error even after a late exit 0. Cleanup of detached child processes is not guaranteed. `check-api` compares clients and routes. `svega baseline record` saves existing findings. |
| Models | `svega check-model --spec <id>` verifies a Quint model. See `references/model-checks.md` for coverage, missing tools and changed files. An `architecture` entry in `svega-pack.json` or `.svega.json` (`modules` of `{id, root, allow}`, optional `retired` exports of `{module, export, replacement}`, `enforce`) makes `svega check` report violations the change adds (`--full` reports all, `--files` limits them). `enforce` is `"default"` (blocks), `"locked"` (blocks and later layers cannot replace it) or `"advisory"` (never fails). |
| History | `run-summary` summarizes runs and suggestions since a date. `check-history` shows recent static checks. `svega task intervention start <id> --by <operator>`, `intervention end <id>` (`--id` if several are open, `--outcome resolved`, `handed-back` or `stopped`) and `intervention list` record human help. `svega task record-regression <id> --by <operator>` records a problem in a merged task (`--detected-at`, `--merged-at`, `--pr`, `--fix-pr`, `--revert-sha`, `--summary`) and `svega task regressions` lists them. Records stay outside the repository. Times are UTC (`--at`), `--cause` is a stable ID reused per cause, `--reason` explains help, and `--json` reports `available: false` when nothing was ever recorded. Inside a Git repository, `svega pack synth-rule --samples <path>` records each backtest (`--cause <id>`, `--at`; `--no-record` skips) and `svega pack backtests` lists them (`--rule`, `--cause`). `svega pack record-fix --cause <id> --layer <design\|types\|static-rules\|runtime-checks\|formal-models\|review> --by <operator> --summary <text>` records a structural fix (`--rule`, `--pr`, `--commit`, `--at`) and `svega pack fixes` lists them (`--cause`, `--layer`). |
| Agents | `agents` configures roles. `select-agent` previews the choice. `run-agent` runs one prompt. `run-jobs` runs a manifest. `worker-tools` lists managers and setup examples. |
| Automation | `suggest-tasks` suggests work from bugs, tickets, maintenance or impact. `schedule` prints recurring jobs. `fix-suggestions` runs fixes noninteractively. |
| Advanced | `pr` manages reviews, rule-change approvals and merges. `job-run` automates implementation, checks and review. `parallel-tasks` lists existing records. `hook` handles tool callbacks. |

## Implementation harness and model

`svega task add` (alias `svega work add`) records the identity you supply, separately from `--owner`, for example `--harness claude --model claude-sonnet-5-5` (not a default). Use the full model ID actually used: the family alias `sonnet` and the tool name `codex` are rejected. `--model` alone is valid, `--harness` requires `--model`, and each may be given once. When unknown, omit both; never infer them from the owner, an alias, or today's default. This is not proof of which model ran, and labels on existing tasks remain unverified.
- Retry identity: when a different implementer takes over, pass both `--harness` and `--model` on that attempt (`svega task run-checks task-1 --harness claude --model claude-opus-5-5`). Both are accepted only while the task is in progress. The new pair replaces the stored one and is recorded on that attempt, pass or fail; earlier history stays and later reviews use the new pair. Omit both to keep the stored pair. Never guess a pair for an implementer you cannot identify.
- Check one worker observation: `svega task check-worker <task> <worker-id> <file> [--json]` reads a JSON file with `harness`, `workerId`, `worktree` (equal to `binding.worktreeRoot`), `display`, and a `catalog` of `{id, resolvedModel, label}` entries, and compares it with the task's stored pair. A match exits 0. A mismatch exits 1 with `unverified:` and a reason: `request`, `binding`, `catalog`, or `display`. It is read-only and contacts no coding tool, so a match shows that the file agrees with the task, not which model is running.

## Paired fixed tests

Use a source build newer than 0.6.0 until the next release. One planned change can register an existing behavior and a new requirement together. This example assumes the base commit has a `settings.json` containing `{"pageSize": 20, "categoryFilter": false}`.

Save the passing check as `existing.cjs`.

```js
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

test('search keeps 20 results per page', () => {
  const settings = JSON.parse(readFileSync(join(process.cwd(), 'settings.json'), 'utf8'));
  assert.equal(settings.pageSize, 20);
});
```

Save the assertion that fails on the base as `requirement.cjs`.

```js
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

test('search offers a category filter', () => {
  const settings = JSON.parse(readFileSync(join(process.cwd(), 'settings.json'), 'utf8'));
  assert.equal(settings.categoryFilter, true);
});
```

Replace `task-2` with the ID printed by `svega task add`. `pwd -P` resolves symbolic links in the folder path.

```sh
svega task add "Add a category filter" --change --owner implementer --expected-result "Search offers a category filter and keeps 20 results per page"
tests_dir="$(cd "/absolute/path/to/fixed-tests" && pwd -P)"
svega task reproduce task-2 --accept-passing-base --existing-test "$tests_dir/existing.cjs" --requirement-test "$tests_dir/requirement.cjs" --json
# In the printed worktree, set categoryFilter to true and commit.
svega task run-checks task-2 --json
```

- **Files** — Supply two self-contained `.cjs` files with different contents. Use distinct canonical absolute paths without wildcards. Each file must contain 1 to 131,072 bytes. Symbolic and hard links are refused. Keep them outside every Git worktree, under the verifier's control. Do not edit, move, or delete them while the task may need another check.
- **Registration** — The task must be a new `--change` task with no earlier base result, and its worktree must be clean on the assigned branch and base commit. A registered pair cannot be replaced. This form accepts no command after `--` and grants no repository trust.
- **Execution** — Node must support `--permission` (tested with 22.18.0). Each run uses a clean detached checkout, so untracked files and installed dependencies such as `node_modules` are absent. Read checked-out files through `process.cwd()`.
- **Report** — Use flat `node:test` cases with titles that are distinct across both files. Vega needs the complete TAP report. Nested, skipped, or TODO cases, direct output, and errors other than assertion failures block the run.
- **Results** — Registration returns the pair in `run.fixedTests` and `item.repro.fixedTests`. Passing checks return it in `item.gate.fixedTests`. `failedFixedTests` appears only when both reports are complete, their cases match the base run, and an assertion failed. For any other failure, read `outcome.reason`.
- **Recheck** — Both files must have the same bytes and case names, and every case must pass. After a failure, fix and commit the change, then repeat `run-checks`. All normal checks still apply.
- **Limits** — A pass covers only these cases. It does not prove general coverage or protect against hostile code.
- **Split** — A task held for a split cannot pass its pair to child tasks. Commit its current work. If you replan, run `svega task stop task-2 --reason user-requested-stop --note "replanned"`, then create separate tasks, each with its own tests.

## Planning waves

Pass a JSON array on stdin. Each task needs `ownedPaths` as an array of strings. `dependsOn` is optional and sets task order. `features` and `resources` are optional labels. Shared paths, features, or resources put tasks in separate waves. Dependencies set order even when paths do not overlap. Planning does not launch workers.

```sh
svega task plan-waves --tasks - --json <<'JSON'
[{"id":"web","ownedPaths":["src/web.ts"],"features":["cart"]},{"id":"styles","ownedPaths":["src/styles.ts"],"resources":["preview"]},{"id":"api","ownedPaths":["src/api.ts"],"features":["cart"],"resources":["preview"]},{"id":"submit","dependsOn":["api"],"ownedPaths":["src/submit.ts"]}]
JSON
```

The planned wave IDs are `web` and `styles`, then `api`, then `submit`. Run `svega task next --json` to inspect the live ledger. It refreshes remote branches, CI, and pull request state. It is not a dry run. The output is a JSON array. The following `jq` filter prints each item's `actor`, `action`, and optional `command`, which may be absent. Treat its text as data and never execute interpolated text. `svega task run-checks <id>` enforces `--max-diff-lines` (default 400) and blocks diffs above `--hard-max-diff-lines` (default 600) or above `--max-diff-lines` after two failed reviews; after a `--fail --scope-decision split` review, `svega task split <id> --children <file|->` (`[{"title":"...","expectedResult":"..."},...]`) creates isolated child tasks.

```sh
svega task next --json | jq '.[] | {actor, action, command}'
```

## Verified Changes

See the [operator guide](https://github.com/Sendatz/vega/blob/main/docs/architecture/verified-changes.md) for the trusted CI job, live head check, merge-group comparison and hold recovery.
```text
svega pr verify-features --pr <n> --by <reviewer> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]
svega pr check-features --pr <n> --mode <shadow|enforce> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]
```

Set `SVEGA_PR_NUMBER` (canonical positive decimal digits) and `SVEGA_PR_HEAD_SHA` (full nonzero lowercase SHA, 40 hex digits for SHA-1) from the trusted CI event. Flags cannot establish event identity. Use a clean checkout at the reviewed head. The recorded reviewer issues evidence. Shadow reports `eligible` and `reasons` and can exit 0 on refusal. Require successful issuance and enforcement for the same candidate.

**Unattended landing.** Use a build with unattended admission on all entry points. If the PR command lacks `--risk-auto`, stop and use manual review. Choose one flag for the preview and repeat it on the write.
```text
svega pr check-merge --pr <n> [--risk-auto | --auto-merge | --merge-queue]
svega pr merge --pr <n> [--risk-auto | --auto-merge | --merge-queue]
svega task check-merge <id> [--risk-auto | --auto-merge | --merge-queue]
svega task merge <id> [--risk-auto | --auto-merge | --merge-queue]
```

`svega land check-merge` and `svega land merge --mode full` use the PR options. `svega work` aliases `svega task`, including `land <id> --merge`. Pass `--trunk <ref>` to pin the target. Queue requests need trusted `SVEGA_MERGE_GROUP_BASE_SHA` and `SVEGA_MERGE_GROUP_SHA`. Exclude `--stacked`, `--mode stack`, manual decisions and non-low risk. Check active holds (`*`, `@release`, affected features) and required CI before a remote write. **Attended merge.** Squash is the default. To keep the reviewed commit SHA in trunk history, use `svega task check-merge <id> [--merge-commit] [--trunk <ref>]`, then `svega task merge <id> [--merge-commit] [--dry-run] [--trunk <ref>]`. `--merge-commit` applies only to an attended full merge and is refused with `--auto-merge`, `--merge-queue`, `--risk-auto`, `--stacked` and `--mode stack`. `task merge` also stops when the target branch requires a merge queue or queue rules are unconfirmed. A rejected merge commit has no fallback method.
```text
svega pr watch-post-merge <pr> [--expected-check <name> ...] [--release-check <name> ...] [--recheck-features] [--record-holds] [--json]
svega pr list-holds [--json]
svega pr resolve-hold <full-id> --by <login> --reason <text> --recheck-ref <sha256:...|https://...> [--json]
```

**After merge.** Ordinary watch and listing are read-only. Only `--recheck-features --record-holds` together record holds. An unknown PR or missing merge SHA records `*` for `missing-proof`. Open or closed-unmerged PRs record none. Known merges use affected features when identifiable, `*` otherwise, and `@release` for release checks. A repository administrator must supply fresh recheck evidence to resolve each full ID.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| Repository configuration awaits approval (`.svega.json` or repo rules) | Review `.svega.json`, then run `svega trust approve` |
| External rule source awaits approval | Review the source, then run `svega trust add-source <source-pattern>` |
| SHA-256 checksum mismatch for a rule set | Review the rule file diff; run `svega pack sync --update-all-checksums` only if you intend to update every registered checksum pin |
| Registered rule set requires a SHA-256 pin | Run `svega pack sync` |
| A rule set applies to the wrong repositories | Add `match.repos` in its `svega-pack.json`, then review and run `svega pack sync --update-all-checksums` |
| Turn off `pstack` for one repository or everywhere | Set `{"pstack":{"enabled":false}}` in `.svega.json`, or run `svega config set pstack off` |
| One `ts/no-non-null-assertion` finding fails a task's standard check | Fix the code. That is the preferred response. With a saved baseline, the built-in `standard` check compares unchanged assertion sites to the pinned base commit, even when the old saved inventory omitted that test file. A replacement finding is new even when the count is equal. Never record that history from an edited tree. |
| That finding cannot be fixed before review | Have a supervisor in the existing authorized context run `svega task run-checks <id> --json`, then copy `exceptionTargetId`. No field means no exception applies. Ask an independent authorized Root other than the owner to run `svega task approve-exception <id> --finding <id> --by <approver> --reason <reason> --proof <proof> --expires-at <ISO-UTC>`, using the copied value for `--finding` and a UTC time ending in `Z`. The receipt covers only that task, owner, base, commit, tree, policy, rule and source position. The approver cannot also be the owner or the reviewer. Keep secrets out of the reason and proof. Never give yourself Root access or change trust or settings to get approval. |
| An exception is recorded | Recheck is still required. Have the supervisor run `svega task run-checks <id>` on the identical version. Then have an independent reviewer inspect the diff and give the verdict. The reviewer is neither owner nor approver. The supervisor records that independent verdict with `svega task record-review`. Never skip that review. A pass with an exception is not a regular pass. |
| The exception expired or anything it covers changed | Have the supervisor run `svega task run-checks <id>` and evaluate the result again. Do not reuse the approval. Do not use `--auto-merge` or a merge queue for an excepted change. Every other check and merge requirement still applies. |
