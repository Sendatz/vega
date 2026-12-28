# `@sendatz/vega` (`svega`)

[日本語](README.ja.md)

**Vega checks code changes and tracks tasks through review and merge.**

`@sendatz/vega` (`svega`) is a CLI and rule engine for AI-assisted software engineering. Vega stores its own configuration, caches, locks, and results outside the target working tree, runs static checks before agent review, and works with any coding tool or a plain terminal.

---

## How Vega checks a change

Check changes → record an independent review → check whether the PR can merge.

1. **Static checks and operation restrictions.** Before an agent reviews a change, Vega runs built-in and configured static checks, catches new check suppressions, evaluates `filePatternChecks`, and blocks restricted commands or protected file writes through coding-tool hooks.
2. **Independent review.** A reviewer who did not write the change exercises the real entry point and records the observed result against the commit. A clean rebase carries a valid review forward when the patch ID and rule hash match.
3. **Merge checks and recurring-issue rules.** Before a merge, Vega checks the pull request against the target branch and rule requirements. When the same problem recurs in Git or run history, you can turn it into a check or restriction.

### External storage and shared rules

- **Outside the working tree.** Vega keeps its configuration in `~/.config/svega` (or `$XDG_CONFIG_HOME/svega`) and its caches, worktrees, locks, and evidence in `~/.cache/svega` (or `SVEGA_CACHE_DIR`). Approved project commands write wherever their execution environment permits.
- **Layered rule sets.** Rules resolve from general to specific: `personal → org → team → product → project → repo`. Rules marked `enforce: "locked"` in shared rule sets cannot be overridden or disabled by repository settings.
- **Optional integrations.** Core features require only **Node.js 22+ and Git**. Coding-tool integrations support **Claude Code, Codex, Cursor, Windsurf, Gemini CLI, OpenCode, Grok Build, Devin CLI, and T3** with skills, native hooks, and an on-demand CLI (no MCP server is required). Worktree managers (Git worktrees, Orca, T3, Conductor, Superset, Vibe Kanban) and `pstack` are optional.

---

## Quickstart

**Requirements:** Linux, macOS, or Windows, Node.js 22+, and Git. (`tar` on `PATH` is required for `svega pack bundle`, `svega pack export-shared`, and archived rule sets.)

Install from GitHub (or from npm once published):

```sh
npm install -g github:Sendatz/vega
# or, once published to npm:
npm install -g @sendatz/vega
```

Set up Vega and preview project rules inside any Git repository:

```sh
svega init                   # install skills and safety hooks in detected coding tools
svega pack generate         # preview a project rule set from scripts, CI, and history (runs nothing)
svega pack generate --apply # write, pin checksum, approve source, and record existing findings
svega check                  # run static checks on your current changes
```

### `/svega` skill and session-start reminder

`/svega` is the single skill entry point across installed coding tools. Describe the setup or task directly:

```text
/svega set up checks for this repository
```

```text
/svega Search shows a blank screen when there are no results. Reproduce and fix it.
```

On **Claude Code**, **Codex**, **Gemini CLI**, and **Devin CLI**, `svega init` registers a read-only `SessionStart` hook (`svega hook session-start <tool>`). When a repository uses only built-in checks, it prints a one-line setup reminder. When project commands await approval, it points to `svega trust status`. Once configured (or outside Git), it stays quiet unless an upgrade notice applies. Set `SVEGA_SESSION_REMINDER=off` (or the legacy `SVEGA_SESSION_NUDGE=off`) to disable session-start reminders.

### Choose how workers start

Tell `/svega` how to start workers for the current work. The skill passes your choice to `svega context`. For direct workers, it runs `svega context --worker-launch direct --json`. `--worker-launch orca` selects Orca. `--worker-launch auto` is the default, the same as no flag. Your choice applies to that invocation only, and `context` starts no agent.

- **`auto`** (no flag): the default route.
- **`orca`**: uses an active or available Orca, or returns an error. Orca creates and tracks the workers.
- **`direct`**: only you can choose it. If your coding tool permits, it runs the assigned harness noninteractively in the task's worktree. Orca does not track these workers, a failed run does not fall back to another route, and checks and independent review still apply.

```text
/svega Use direct workers for this work. Fix the empty search results.
```

With Claude Code, a direct worker reads its request from stdin. Set `MODEL_ID` to the full exact model ID. Set `REQUEST_FILE` to a trusted request file that the coordinator wrote outside the worktree. Permission prompts cannot be answered during the run; do not bypass permissions.

```sh
claude -p --model "${MODEL_ID:?}" --output-format json --no-session-persistence < "${REQUEST_FILE:?}"
```

`--worker-launch` requires a CLI version that supports it. Check `svega context --help`.

### Upgrading from an older version

Let `/svega` update Vega for you in any coding tool:

```text
/svega update Vega
```

`/svega` updates the CLI (from GitHub, npm, or your local Git checkout), refreshes hooks and skills, and migrates local rule files via `svega upgrade --apply`. Whenever you run `/svega` after updating the CLI manually, it also runs `svega upgrade --apply` automatically if local hooks, skills, or rule schemas are behind.

Or run the upgrade manually in a terminal:

```sh
svega upgrade --check-remote         # read-only check for newer upstream commits or npm releases
npm install -g github:Sendatz/vega   # or: npm install -g @sendatz/vega@latest (once on npm)
svega upgrade                        # preview hook, skill, and local rule-file migrations (offline)
svega upgrade --apply                # apply updates, verify content fingerprints, and re-pin checksums
svega doctor                         # confirm Vega is up to date
```

Local upgrade checks are always offline and compare SHA-256 content fingerprints of bundled skills (including nested references) and semantic hook entries. Locally edited skill copies and non-Vega plugins are preserved and reported for manual review instead of being overwritten.

Earlier command names (such as `svega rules`, `svega work`, `svega verify`, `svega verdict`, and `svega land`) and existing `w1` tasks remain supported as backwards-compatible aliases.

---

## Check setup levels

`svega status` and `svega check` report the repository's check setup level:

### `built-in-only` — Built-in checks only

Run `svega status` or `svega check` in any Git repository without creating a rule file. Vega detects the project stack, runs built-in checks (`tsc`/`vue-tsc`, `js-syntax`, code rule checks, suppression checks), reports skipped checks with their reasons, and lists `package.json` and CI commands outside the configured checks.

```sh
svega status   # show check setup, excluded commands, open tasks, and next step
svega check    # fail on new findings or new check suppressions in the current diff
```

### `custom-configured` — Custom checks, tests, or workflows configured

Generate a project rule set outside the repository with `svega pack generate --apply`. Add literal or regex pattern checks (`filePatternChecks`) and reviewer verification targets (`verify.targets`) as needed. The example below uses a rule set ID of `search-app` (replace it with the ID printed by `svega pack generate`):

```sh
svega pack generate --apply
svega pack add-pattern-check search-app --id no-debugger-statement --pattern 'debugger;' --files 'src/**/*.js' --reason 'Remove the debugger statement before merging.'
svega pack show-active        # list resolved rules and the file or source that defines each one
svega test --mode unit         # run a configured test suite (add --isolated when defined)
svega test-ui                  # run configured Playwright or custom UI verification
```

`test-ui` stops a command after 30 minutes (1800000 ms). Set `verify.timeoutMs` to a positive integer in a rule set or `.svega.json` to change the limit. A timeout is an error, even if the command then exits 0. Cleanup of detached child processes is not guaranteed.

Run these checks as foreground work. The same process handling covers `test-ui` and its `verify` command, custom checks and configured test commands, and each Node test unit that Vega observes. On Linux and macOS each command gets its own process group, and Vega ends what remains in that group when the command finishes or is stopped. A service that deliberately leaves the group, or one that was already running, is not covered, so manage it yourself. On Windows the command runs in a Job Object set up by the system's Windows PowerShell. If Vega cannot set that up, it refuses to run the command instead of running it unmanaged. Windows startup uses part of the command timeout. After stopping a command, Vega may briefly wait for its output to close. This applies only to commands from the current run. Vega does not scan the whole system or promise cleanup after a crash or an unverified reboot.

`filePatternChecks` match file text in-process without running a shell command. Literal patterns such as `debugger;` match anywhere in the target files, including comments, filtered by changed lines by default.

### `shared-rules-locked` — Includes shared rules that cannot be overridden

Export a proven project rule set into a separate shareable copy for your team or organization and mark required rules `enforce: "locked"`:

```sh
svega pack export-shared search-app --to team --match-repo example/search-app
```

Exporting creates a standalone rule file (or archive) and prints the teammate registration commands. It removes executable `checks`, `tests`, and `verify` sections by default unless you pass `--include-checks-tests-and-verify`, and it does not deploy or activate anything for colleagues automatically.

Combine locked shared rules with `guard.requirePassingReview`, `svega task`, and `svega pack find-recurring-issues` across repositories. See [Parallel tasks instructions](skills/svega/playbooks/parallel-tasks.md) and [Prevent recurring issues instructions](skills/svega/playbooks/prevent-recurring-issues.md).

---

## Find recurring corrections

Describe a correction in the last paragraph of its commit message with `Invariant`, `Feature`, and `Repro` trailers, as in this example.

```text
fix(invoices): store refund totals in cents

Invariant: invoice.minor-units
Feature: invoicing
Repro: test/refund-total.test.ts
```

Then list the causes that occur at least twice. Vega reads recent Git commits (100 by default, set with `--lookback`) and failed or rejected runs.

```sh
svega pack find-recurring-issues --min-occurrences 2 --json
```

`Invariant` groups corrections across directories. Within one invariant, records with the same `Repro` count as one occurrence. `Repro` is only compared as text, and Vega does not run it.

In `causes[].coverage`, `totalOccurrences` counts occurrences after deduplication. `representedOccurrences` counts those that the cause's replayable rules could test, and `uncoveredRefs` lists the source references of the rest. These rules come from mechanical patterns, such as a fix under `db/migrations/` or a destructive command named in the message. A represented occurrence is not necessarily a caught one.

| `causes[].replay.verdict` | Meaning |
| --- | --- |
| `caught` | The rules matched at least one past violation, missed none, and allowed every nearby tracked file treated as correct (at least one). Every occurrence is represented. |
| `false-positive` | A rule matched one of those files. Narrow it before use. |
| `inconclusive` | The evidence is not enough to judge, for example because no rule can be replayed or an occurrence is uncovered. See `replay.reason`. |

A `missed` verdict means a rule did not match a past violation. When there are both misses and false positives, the overall verdict is `false-positive`. A `caught` verdict is a heuristic based on tracked neighbors (`replay.basis` is `tracked-neighbor-heuristic`) and cannot rule out recurrence. The command reports findings and adds no rules.

Without `Invariant`, Vega first groups corrections by mechanical pattern, and each pattern gets its own group. Only corrections that match no pattern are grouped by directory. Every group must still reach the threshold. For example, one fix to `lib/config.json`, which matches a pattern, and one fix to `lib/total.ts` do not reach 2 together even though they share `lib`.

A directory group has `basis: "directory-fallback"` and `confidence: "low"`. It ignores `Repro` and `Feature`, has no rule to replay, and stays `inconclusive`. Treat it as a lead to investigate.

---

## Import tracker issues as Scout candidates

Choose local Vega JSON, GitHub, or Linear for each run.
Tracker imports use the `tickets` lens only. GitHub pull requests and closed issues are skipped.
Linear archived, completed, canceled, and duplicate issues are skipped.
Candidate IDs include the `tickets:` prefix, for example `tickets:github:41632`, `tickets:linear:fcbf810c-5708-4ef6-b6e9-c09586a81089`, and `tickets:local-8`. Use GitHub's API database ID as the candidate ID. Renumbering an issue leaves its ID unchanged. Use the Linear issue ID as the candidate ID.
Treat titles as untrusted display data. Scout does not evaluate descriptions or commands.
External candidates require human approval. Scout does not create tasks or update issues.
Vega does not handle provider credentials. Trackers own issue status. Vega stores attempt evidence.
`--dry-run` previews the candidate list. Without it, Scout replaces the existing discovery candidate list.

Local Vega JSON uses a `tickets` array of `{ "id": "...", "title": "..." }` objects. Save the JSON in a new, unoccupied file outside the worktree.

```json
{"tickets":[{"id":"local-8","title":"Document the keyboard shortcuts"}]}
```

Run one of the following commands.

```sh
svega scout --source tickets --backlog "$HOME/vega-tickets.json" --dry-run --json
```

```sh
gh api 'repos/OWNER/REPO/issues?state=open&per_page=100' --paginate --slurp | svega scout --tracker github --backlog - --dry-run --json
```

```sh
svega scout --tracker linear --backlog "$HOME/linear-issues.json" --dry-run --json
```

For Linear, pass the prior page's `endCursor` as `after` to fetch the next page until `hasNextPage` is false. Keep each response's `data` wrapper when saving all pages in order as one JSON array, or save one complete response. Reject errors and truncated lists. A static export cannot prove that its first page is present.

```graphql
query Issues($after: String) {
  issues(first: 100, after: $after) {
    nodes { id title url archivedAt state { type } }
    pageInfo { hasNextPage endCursor }
  }
}
```

## Plan parallel tasks

Preview which tasks can run together without registering tasks or starting workers. The plan shows `Wave 1: parse, docs` and `Wave 2: format` because `format` depends on `parse`.

```sh
svega task plan-waves --tasks - <<'JSON'
[
  {"id":"parse","title":"Parse CSV","ownedPaths":["src/parse.ts"]},
  {"id":"docs","title":"Document CSV","ownedPaths":["README.md"]},
  {"id":"format","title":"Format rows","ownedPaths":["src/format.ts"],"dependsOn":["parse"]}
]
JSON
```

Use a separate worktree for each implementation. Run tasks that edit the same file in sequence. Have someone else review each change before merging.

`plan-waves` only previews and starts nothing. `svega job-run run` starts a builder and a verifier agent for each job. Save the jobs as a manifest outside the repository, for example `~/svega-jobs/csv.json`. Each job needs `id` and `role`; `prompt` describes the work, and without it the job ID is used; `ownedPaths` are repository-relative.

```json
[
  {"id":"parse","role":"implement","prompt":"Parse CSV rows in src/parse.ts.","ownedPaths":["src/parse.ts"]},
  {"id":"docs","role":"implement","prompt":"Document CSV support in README.md.","ownedPaths":["README.md"]},
  {"id":"format","role":"implement","prompt":"Format parsed rows in src/format.ts.","ownedPaths":["src/format.ts"],"dependsOn":["parse"]}
]
```

`svega task plan-waves --tasks ~/svega-jobs/csv.json` accepts the same file and prints the plan above. To run it, name two different targets from `svega agents list`:

```sh
svega job-run run --jobs ~/svega-jobs/csv.json --parallel 2 --max-diff-lines 40 \
  --builder claude --verifier codex
```

- `--parallel 2` runs at most two jobs at once. Jobs in one wave must not share an owned path, a `features` entry or a `resources` entry, and a job without `ownedPaths` runs alone.
- Each job may change only its `ownedPaths` and at most 40 lines (additions plus deletions). Otherwise the job is sent back to the builder and fails if it stays outside the limits.
- If `parse` does not pass, `format` is skipped and counted as failed. Every job worktree starts from the same base commit, so `format` does not see the `parse` changes.

Follow the [parallel tasks playbook](skills/svega/playbooks/parallel-tasks.md) to batch notifications and keep every distinct result, even when messages match.

---

## Track a bug fix

`svega task` tracks each bug fix or planned change through recorded evidence and observed Git and pull request state:

```text
created ─► (bug: base-result-recorded) ─► in-progress ─► checks-passed ─► review-passed ─► merged
   ▲                                           ▲  │             │               │
   │                                           └──┴─────────────┴───────────────┘ (new commit or failed review)
   └────────── stopped (can occur from any open stage) ─────────────────────────┘
```

For a planned change, the path is `created → in-progress → checks-passed → review-passed → merged`. A bug fix normally records a failing base result first. A stop can occur from any open stage.

**Example prerequisite:** the `search-app` repository already has a Node test at `test/search.test.js` that fails when a search returns no matches. Use the task ID printed by `svega task add` (shown as `task-1` below):

```sh
svega task add "Fix empty search results" --bug --owner implementer
# Created task-1  Fix empty search results (bug)
svega task reproduce task-1 -- node --test test/search.test.js
```

To record which harness and model implement a task, add both when you create it. `--owner` stays a separate value. This is an example, not a default:

```sh
svega task add "Add a search filter" --change --owner implementer --harness claude --model claude-sonnet-5-5
```

`--model` takes a full model ID and may be used alone. `--harness` requires `--model`. If you do not know them, omit both. See [the CLI reference](skills/svega/references/cli.md#implementation-harness-and-model).

**Check existing behavior and a new requirement together**

Register two fixed tests before work starts. The existing test must pass on the base commit, and the requirement test must fail at least one assertion there. This needs a source build newer than 0.6.0 until the next release. Replace `task-2` with the ID printed by `svega task add` and use absolute paths to your own test files.

```sh
svega task add "Add a category filter" --change --owner implementer --expected-result "Search offers a category filter and keeps 20 results per page"
svega task reproduce task-2 --accept-passing-base --existing-test "/absolute/path/to/existing.cjs" --requirement-test "/absolute/path/to/requirement.cjs"
# Commit the change in the worktree printed by task add.
svega task run-checks task-2 --json
```

`run-checks` runs the same two files again on the committed change, and both must pass completely. All other checks still apply. After a failure, fix and commit, then run it again. Keep both files unchanged, in the same place, and outside every Git worktree. See [the paired fixed tests guide](skills/svega/references/fixed-tests.md) for example files, results, and restrictions.

<details>
<summary><strong>Record what one execution cost</strong></summary>

Write one observation to a JSON file, for example `execution.json`. The values below are made up:

```json
{
  "runId": "run-1",
  "jobId": "job-1",
  "attempt": 0,
  "phase": "implementation",
  "executionId": "exec-1",
  "source": "manual-entry",
  "durationMs": 90000,
  "model": { "observed": "claude-sonnet-5-5", "harness": "claude" },
  "charge": { "kind": "estimated", "usd": 0.25 }
}
```

```sh
svega agents record-execution execution.json
svega agents executions
```

`record-execution` only saves what you wrote. It does not launch an agent, verify its work, or calculate a price. All nine fields are required and no others are accepted. `phase` is `implementation`, `verification`, `review`, or `ci`. `attempt` is a whole number from 0, and `durationMs` is whole milliseconds. If the model is unknown or none ran, use `"model": { "missing": "<reason>" }`.

`charge.kind` says where the amount in US dollars (`usd`) came from:

- `measured`: the actual charge reported for this execution.
- `estimated`: an amount you calculated.
- `missing`: no amount. Write `{ "kind": "missing", "reason": "<reason>" }` instead of using 0.

`runId`, `jobId`, `attempt`, `phase`, and `executionId` together identify one execution. Recording the same file again changes nothing. The same identity with any other value changed is rejected. For a retry, write a new observation with a new `attempt`, such as 1; it is counted as another execution. Do not change `attempt` to correct an earlier record, because that counts it twice.

`agents executions` is a separate report for this repository, shared by its linked worktrees. For each phase it shows the execution count, total duration in milliseconds, measured and estimated counts and US dollar sums, and the missing count. `total measured (USD)` reads `missing` unless every execution in that phase is `measured`. Add `--json` for machine-readable output, where an unavailable amount is `null`.

</details>

<details>
<summary><strong>Record the measured cost of a reviewed task</strong></summary>

```sh
svega agents record-cost --run-id task-1 --job-id task-1 --attempt 1 --cost-usd 0.25
```

Give the task ID to both `--run-id` and `--job-id`. `--attempt` is the number of the recorded review, starting at 1 and including rejected reviews: count the `history` entries with `"cause": "verdict"` in `svega task status task-1 --json`. Do not guess it from an execution `attempt`. The entry for that review must already exist.

`0.25` is only an illustration. Enter only the actual measured charge in US dollars. A measured `0` is a cost; if the cost is missing, do not record it. While any attempt is unpriced, a total that includes it stays unknown. Running the same command again changes nothing. A different amount for the same attempt, or a missing attempt, is rejected. Unlike `record-execution`, this prices a review entry; it makes no payment and verifies nothing.

</details>

The implementer fixes the bug and commits the change on the printed branch (`svega/task-1`) in its worktree. Run the task checks in the same worktree.

```sh
svega task run-checks task-1
```

Give the printed reviewer instructions to someone who did not write the fix. Before testing, the reviewer confirms in that worktree that `git status --short` prints nothing and the commit matches the printed `Head`. They also read the whole change. Replace `BASE_COMMIT` with the printed `Base`.

```sh
git status --short
git rev-parse HEAD
git diff BASE_COMMIT HEAD
node --test test/search.test.js
```

The fix can change this test, so a pass is not enough. The reviewer reruns the original test and checks that it and its helpers still exercise the empty search. Keep a separate approved check where the fix cannot edit it. This check searches for `apple`, which has one known match. A person can verify both searches in the app. The empty search should show no results without an error, and `apple` should list its one match.

If the branch has no pull request, open one. Replace `123` with its number and run these commands before recording.

```sh
svega task status --json
gh pr view 123 --json headRefOid
```

For the item with `.id` `task-1`, `.pr` must be that number. Both `.gate.headSha` and `headRefOid` must be the tested commit. If anything differs or cannot be read, stop and reconcile it before recording.

Record a pass only after every check passes. Replace both quoted placeholders with what you observed.

```sh
svega task record-review task-1 --pass --by reviewer --evidence "<what you ran and saw>" --summary "<your conclusion>"
```

If a check fails, use `--fail` instead and describe the problem in `--evidence` and `--summary`. After recording a pass, check whether the pull request can merge.

```sh
svega task check-merge task-1
```

From a source checkout, you can try [nine synthetic bug-fix cases](https://github.com/Sendatz/vega/blob/main/examples/repro-verification/USAGE.md) (not in the package), where `taskPassed` reports the `svega task run-checks` result and `kind` is the example's own verdict using extra tests.

When the pull request is eligible and you explicitly choose to merge it, request the squash merge and inspect final task status:

```sh
svega task merge task-1
svega task status
```

The default is a squash merge. To keep the reviewed commit SHA in the target branch history, first check eligibility with `svega task check-merge <id> --merge-commit`, then create the merge commit with `svega task merge <id> --merge-commit`. This works only for an attended full merge. Vega refuses `--auto-merge`, `--merge-queue`, `--risk-auto`, `--stacked` and `--mode stack`. `task merge` also stops when the target branch requires a merge queue or Vega cannot confirm that it has none. If GitHub rejects the merge commit, Vega does not fall back to another method.

### A check is still waiting after a reboot

Only one full task check runs at a time in a shared task list. If `svega task run-checks task-2` finds another one still recorded as active, it exits with code 1. Waiting means there is no free place to run the check. It does not mean a test failed. With `--json`, the reply looks like this.

```json
{"status":"waiting","retryable":true,"reason":"full-check-capacity","blockingTasks":["task-1"]}
```

Find each blocking task under `.items[]` and read its `.activeRun`, which includes the recorded process ID (PID) and start time.

```sh
svega task status --json
```

On Linux, Vega can use verified boot, PID namespace and process start time to tell that a PID was reused within the same boot and namespace. After a reboot, from a different namespace, or without enough of this information, it can keep an old run on hold even when that PID is no longer visible. Older records and systems without this information are judged by whether the PID is alive.

Check the original execution log and the worker or orchestrator on the computer that started the run. Do not signal the recorded PID, because another program may be using it now. Do not edit task records. If the work is still running or you cannot confirm that it ended, wait or keep investigating.

Stop the blocking task only if you are certain its earlier work ended and you intend to give up on that task. Do not stop someone else's task without their authority.

```sh
svega task stop task-1 --reason user-requested-stop --note "Confirmed the original worker ended" --json
```

This permanently stops the task in Vega. It does not kill a process. If the reply includes `keptWorktree`, keep that directory and inspect its changes. Then retry the waiting task.

```sh
svega task run-checks task-2
```

To redo the stopped work, open a new task. Inspect the old changes and recover only what you need.

```sh
svega task add "<title>" --change --expected-result "<expected result>" --owner "<owner>"
```

### Approve one non-null assertion for one task

TypeScript removes the `!` in `value!` when it compiles, so nothing checks the value at run time. Fix the finding first, preferably with a runtime check such as `if (value === null || value === undefined)`.

Older findings need no approval. Snapshots are stored per worktree, so record one in that checkout before changing anything. When a saved snapshot exists for the base commit, the built-in `standard` preset automatically compares them with that exact commit. It forgives only an unchanged expression at a matching site, including in tests that an old snapshot did not list. A new or different site still fails, even if you remove an old one and the count stays the same. Without that proof nothing is forgiven, and untouched code gets no other waiver. Never record or update that snapshot from the changed tree, because new findings would then pass as old ones. `svega check --full` lists every finding, including old ones. `--preset strict` never accepts an exception.

An exception is possible only when a single new built-in `ts/no-non-null-assertion` finding is the only failure in an otherwise passing `standard` task. The failed check prints a target ID, as in this example.

```text
task-1: src/search.ts:12:5 violates ts/no-non-null-assertion. Prefer fixing the finding over requesting an exception. Exception target <target-id>.
```

A separately authorized approver (Root), who is not the task owner, decides whether to approve it. A trusted context must already have `SVEGA_AUTHORIZED_ROOTS`, naming that independent approver, and `SVEGA_ROOT_SIGNING_KEY`. Never put the key on a command line or pass it to workers. In that context, record the approval with a UTC expiry time and recheck the same task.

```sh
svega task approve-exception task-1 --finding '<target-id>' --by '<approver-id>' \
  --reason '<why-no-runtime-check>' --proof '<evidence-the-value-exists>' \
  --expires-at '<YYYY-MM-DDTHH:MM:SSZ>'
svega task run-checks task-1
```

Approval alone does not pass the check. A third person, neither the owner nor the approver, must still review the change independently. Recording that review and checking merge eligibility also need the trusted context, but the reviewer never receives the key. The signed approval stays in the task history. It stops working after a new commit, a change to the base or rules, or expiry. Land it only by hand with `svega task merge` and no `--auto-merge` or queue option, after fresh CI on that commit.

---

## Verified Changes

1. **Verify the candidate.** After independent review, run `svega pr verify-features --pr <n> --by <reviewer>` against the target branch. Inspect `eligible` and `reasons` with `svega pr check-features --pr <n> --mode shadow --json`. Require `--mode enforce` before unattended landing.
2. **Check admission.** Supply `SVEGA_PR_NUMBER` and `SVEGA_PR_HEAD_SHA` from trusted CI. Allow unattended merges only for low-risk candidates with current proof, verified and opted-in feature coverage, passing required CI and no applicable holds. A valid budget receipt does not prove behavior. Builds that use the common unattended decision refuse a candidate with no required features as `no-required-features`, but older builds can report it eligible. Either merge it attended or add explicit feature coverage by following the [budget-only admission gap](docs/architecture/verified-changes.md#budget-only-admission-gap) steps.
3. **Watch the merge.** `svega pr watch-post-merge <pr>` is read-only. Add both `--recheck-features --record-holds` to record failures or missing proof. Inspect `svega pr list-holds` and use `svega pr resolve-hold` with fresh evidence in `--recheck-ref`.

See the [Verified Changes operator guide](docs/architecture/verified-changes.md) for CI setup, merge queues and hold scope.

---

## Checks before protected branch updates

Enable `guard.requirePassingReview` in any rule set to make the installed `PreToolUse` hook block unreviewed merges and direct pushes to protected branches, even when an agent is not running `/svega`:

```json
{
  "guard": {
    "requirePassingReview": {
      "enabled": true,
      "enforce": "locked",
      "branches": ["main", "release/*"]
    }
  }
}
```

- **Blocked without a valid independent review:** `gh pr merge` (by number, URL, branch, or current branch), `gh api repos/<org>/<repo>/pulls/<n>/merge -X PUT`, and direct `git push` targeting protected branches (including refspecs, `--all`/`--mirror`, deletes, `git -C`, wrappers, and nested `sh -c`). When `branches` is omitted, Vega resolves the repository default branch automatically.
- **Allowed:** pushes to non-protected branches, tag pushes, `gh pr view`/`gh pr create`, merges with a valid passing independent review whose merge assessment is eligible to merge, and `svega task merge <id>`.
- **Not intercepted:** merges through the GitHub web UI, direct HTTP clients (`curl`), or merge tools exposed by MCP servers. The hook acts only in supported shell tools; server-side branch protection and repository rulesets remain the control that cannot be bypassed.

---

## Practical formal verification (Quint)

For stateful transitions such as retries, permission revocation, concurrent job claims, or resumable migrations, you can attach small bounded [Quint](https://quint.sh/) models to the files they cover:

- **Automatic selection on covered files:** When `coveredFiles` in `formal/manifest.json` (in-repo `formal/`, `repositoryModelDirs`, or an external pack's `formalDir`) matches a changed file, `svega check` and `svega task run-checks` select and run the model automatically. Unrelated changes start no solver process.
- **Advisory by default, `requiredModelChecks` on opt-in:** Proven property violations and surviving broken mutants (`*.broken.qnt`) block in both modes. Missing tools or implementation drift warn in advisory mode and block once a rule set enrolls the spec in `requiredModelChecks`.
- **Optional toolchain with zero noise:** Repositories without models see no Quint lines or install prompts in `svega status` or `svega doctor`. When using models, install Quint and JDK 21+ externally (`npm install -g @informalsystems/quint`).
- **Guided authoring and review:** `/svega` guides model decisions, witness tests (`witnessTest`), non-circular `syncedCommitSha` anchor updates, and independent mutant verification through [Model checks with Quint](skills/svega/references/model-checks.md).

---

## Deterministic test budgets

Prevent suite slowdown across continuous small merges without flaky wall-clock pass/fail thresholds by configuring `testBudget` in a rule pack or `.svega.json` (with an optional monotonic ratchet baseline at `.svega-test-budget.json` or `scripts/test-budget-baseline.json`):

- **Zero scarce effects on unit tests:** New and pure unit tests default to `cases <= 64` (`32` in `strict`), `sourceBytes <= 128 KiB` (`64 KiB` in `strict`), literal transitive `moduleBytes <= 12 MiB` (`8 MiB` in `strict`), and `0` `spawnAttempts`, `workerStarts`, `realTimerRequests`, `requestedDelayMs`, `blockingWaits`, and `networkAttempts`. Opt-in `fsOps` and `fixtureBytes` caps bound direct public `node:fs` / `node:fs/promises` / `FileHandle` activity while excluding Node loader and compile-cache internals.
- **Monotonic legacy ratchet:** Existing grandfathered integration tests in `schemaVersion: 2` baselines can tighten or graduate to pure zero-effect defaults, while `svega check`, `detectGateLoosening`, and candidate budget verification reject new legacy exemptions, raised per-unit ceilings, or newly added effect permissions against the base revision.
- **Explicit boundaries:** `moduleBytes` measures the deduplicated literal runtime import closure (`literal-import-closure-v1`, excluding erased TypeScript `import type` / `export type`); unresolved, query-aliased, or root-escaping specifiers report `partial` (`incomplete`). General cross-architecture V8 CPU instruction metering (`fuel`) is marked `unsupported` (`incomplete` when explicitly required) rather than synthesized as zero; a process watchdog handles hangs as `incomplete`.

---

## Command map

`svega --help` lists the seven primary commands. Run `svega help --all` for every command, or `svega <command> --help` for options.

| Command | Key subcommands | What it does |
| --- | --- | --- |
| `init` | `--dry-run`, `--preset`, `--no-pstack` | Set up Vega and install its integration in detected coding tools. |
| `doctor` | `--pstack`, `--no-pstack` | Find problems with the installation or this repository's settings. |
| `status` | *(default inside a Git repo)* | Show check settings, open tasks, and the next step. |
| `check` | `--base`, `--files`, `--full` | Run static checks on the current changes, including `filePatternChecks`. |
| `pack` | `generate [--apply]`, `export-shared`, `add-pattern-check`, `register`, `sync`, `show-active`, `validate`, `test-restriction` | Create and manage rule packs for checks, tests and restricted operations. |
| `trust` | `status`, `approve`, `revoke`, `add-source`, `remove-source` | Manage approvals to run commands from this repository or a rule source. |
| `task` | `add`, `reproduce`, `run-checks`, `record-review`, `approve-exception`, `check-merge`, `merge`, `status`, `next`, `stop`, `plan-waves` | Track a bug fix or change from creation through review and merge. |

<details>
<summary>All commands (<code>svega help --all</code>)</summary>

- **Setup:** `init`, `doctor`, `integrations`, `config`, `upgrade`, `help`
- **Repository:** `status`, `context`, `repositories`, `extensions`
- **Checks:** `check`, `pack`, `trust`, `test`, `test-ui`, `check-api`, `check-model`, `baseline`
- **Tasks:** `task`, `run-summary`, `check-history`
- **Automation:** `agents`, `select-agent`, `run-agent`, `run-jobs`, `suggest-tasks`, `schedule`, `fix-suggestions`, `worker-tools`
- **Advanced:** `pr`, `job-run`, `parallel-tasks`, `hook`

</details>

---

## Security and command approval

Vega does not execute repository-local executable configs, custom check commands, test runners, or route extractors from an unapproved repository without SHA-256 approval through `svega trust approve`. `svega pack generate` executes nothing during preview (`--apply` is the explicit approval step), and `filePatternChecks` run in-process without shell execution. Read [SECURITY.md](SECURITY.md#approving-commands) for details on command approvals, protected branch hook limits, optional HMAC review signing, read-only review, and vulnerability reporting.

## Further reading

- [Architecture overview](docs/architecture/inverted-pyramid-redesign.md)
- [Architecture analysis contributor guide](docs/architecture/analysis.md)
- [Compare agents on routine changes and replay past defects](docs/architecture/verified-changes.md#compare-agents-on-routine-changes)
- [Security policy and vulnerability reporting](SECURITY.md)
- [Contributing guide](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
- [Rule set authoring and templates](skills/svega/references/pack-templates.md)
- [Model checks with Quint](skills/svega/references/model-checks.md)
- [Parallel tasks instructions](skills/svega/playbooks/parallel-tasks.md)
- [Prevent recurring issues instructions](skills/svega/playbooks/prevent-recurring-issues.md)

Licensed under the Apache License, Version 2.0 ([LICENSE](LICENSE)).
