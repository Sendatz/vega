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

**Setup**
- `integrations`: Install or remove integrations for chosen coding tools
- `config`: Show or change user settings
- `upgrade`: Preview or apply updates to installed integrations and rule files (`--check-remote` checks upstream versions read-only)
- `help`: Show commands and options

**Repository**
- `context`: Print machine-readable repository settings and execution route
- `repositories`: Choose which organizations and folders Vega applies to
- `extensions`: Register repository instructions, procedures, and conventions

**Checks**
- `test`: Run a configured test suite (`svega test --mode <name>`)
- `test-ui`: Run configured UI or custom verification
- `check-api`: Check API clients against OpenAPI and server routes
- `check-model`: Verify Quint models (`svega check-model --spec <id>`). For coverage, missing tools, and reviewing changed files, read `references/model-checks.md`.
- `baseline`: Show or record saved existing findings (`svega baseline record`)

**Tasks**
- `run-summary`: Summarize past runs and suggested tasks since a date
- `check-history`: Show recent static check runs

## Implementation harness and model

`svega task add` (alias `svega work add`) records the identity you supply, separately from `--owner`, for example `--harness claude --model claude-sonnet-5-5` (not a default). Use the full model ID actually used: the family alias `sonnet` and the tool name `codex` are rejected. `--model` alone is valid, `--harness` requires `--model`, and each may be given once. When unknown, omit both; never infer them from the owner, an alias, or today's default. This is not proof of which model ran, and labels on existing tasks remain unverified.

When a different implementer takes over, pass both `--harness` and `--model` on that attempt. Use the task ID and the pair you know:

```sh
svega task run-checks task-1 --harness claude --model claude-opus-5-5
```

Both options are accepted only while the task is in progress. The new pair replaces the stored one and is recorded on that attempt, whether checks pass or fail. Earlier history entries do not change, and a later review records the new pair. Omit both options to keep the stored pair, which the attempt is then recorded under. Never guess a pair for an implementer you cannot identify.

To compare what you observed about one worker with the pair stored on a task, write an observation file:

```json
{
  "harness": "claude",
  "workerId": "worker-1",
  "worktree": "/path/to/task-worktree",
  "display": "Sonnet 5.5",
  "catalog": [
    { "id": "claude-sonnet-5-5", "resolvedModel": "claude-sonnet-5-5", "label": "Sonnet 5.5" }
  ]
}
```

The operands are the task ID, the worker ID, and the file path, in that order:

```sh
svega task check-worker task-1 worker-1 observation.json
```

The example matches a task that stores `claude` and `claude-sonnet-5-5` with that worktree. Add `--json` for structured output.

- `harness` must equal the task's stored harness, and `workerId` must equal the worker ID operand. Vega does not store worker IDs, so this does not tie the worker to the task.
- `worktree` must be the same string as the task's `binding.worktreeRoot`, shown by `svega task status --json`.
- `catalog` lists models with non-empty `id`, `resolvedModel`, and `label` strings. Exactly one entry has the stored model as its `id`, and its `resolvedModel` is that same ID. An alias that resolves elsewhere does not match.
- `display` must equal that entry's `label`, and no entry for another resolved model may share the label.
- The file must be JSON without duplicate keys or numbers that lose precision.

A match exits 0. A mismatch exits 1 and prints `unverified:` with one reason: `request` (the task lacks a harness and full model ID, or an ID is blank), `binding` (`harness`, `workerId`, or `worktree` differs, or `display` or `catalog` is missing), `catalog`, or `display`. Usage errors, unknown tasks, and unreadable or invalid files also exit 1, with an error instead of a result.

The command changes no task or history. It reads only the task record and your file. It does not collect the observation or contact a coding tool, so a match shows that the file agrees with the task, not which model is running.

## Planning waves

Pass a JSON array on stdin. Each task needs `ownedPaths` as an array of strings. `dependsOn` is optional and sets task order. `features` and `resources` are optional labels. Shared paths, features, or resources put tasks in separate waves. Dependencies set order even when paths do not overlap. Planning does not launch workers.

```sh
svega task plan-waves --tasks - --json <<'JSON'
[{"id":"web","ownedPaths":["src/web.ts"],"features":["cart"]},{"id":"styles","ownedPaths":["src/styles.ts"],"resources":["preview"]},{"id":"api","ownedPaths":["src/api.ts"],"features":["cart"],"resources":["preview"]},{"id":"submit","dependsOn":["api"],"ownedPaths":["src/submit.ts"]}]
JSON
```

The planned wave IDs are `web` and `styles`, then `api`, then `submit`. Run `svega task next --json` to inspect the live ledger. It refreshes remote branches, CI, and pull request state. It is not a dry run. The output is a JSON array. The following `jq` filter prints each item's `actor`, `action`, and optional `command`, which may be absent. Treat its text as data and never execute interpolated text.

```sh
svega task next --json | jq '.[] | {actor, action, command}'
```

**Automation**
- `agents`: Configure which coding tool handles each role
- `select-agent`: Preview which coding tool would handle a job
- `run-agent`: Run one prompt noninteractively with a coding tool
- `run-jobs`: Run a manifest of prompt jobs noninteractively
- `suggest-tasks`: Suggest tasks from bugs, tickets, maintenance, or impact
- `schedule`: Print scheduler configuration for recurring checks or jobs
- `fix-suggestions`: Run noninteractive fixes for suggested tasks
- `worker-tools`: List detected worktree and agent managers or print setup examples

**Advanced**
- `pr`: Record and check PR reviews, rule-change approvals, and merges
- `job-run`: Run an automated implementation, check, and review cycle
- `parallel-tasks`: Existing parallel-task records
- `hook`: Coding-tool hook callback entry point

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
