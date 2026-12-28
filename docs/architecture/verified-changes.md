# Verified Changes

Verify the exact tree you intend to land. After the merge, check the commit that actually landed.
The [four-arm comparison](verified-changes.md#compare-agents-on-routine-changes) and
[replay instructions](#replay-past-defects-separately) below are separate offline exercises.

## Verify a reviewed candidate

```text
svega pr verify-features --pr <n> --by <reviewer> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]
svega pr check-features --pr <n> --mode <shadow|enforce> [--base <ref>] [--head <ref>] [--trunk <ref>] [--json]
```

### Prepare the job

- Use Node.js 22+, Git, a clean full-history checkout at the reviewed PR head and authenticated `gh` for GitHub operations. Keep the checkout path stable. Review, verification, landing and watch jobs need the same repository state under `SVEGA_CACHE_DIR` and policy under `XDG_CONFIG_HOME`, outside every worktree.
- Map every changed path to a required `verify.featureMap` entry. Its `driverId` names one trusted driver in `verify.drivers`. Review the policy and driver separately from the change and pin the pack. Keep both outside the author's control. The driver writes observed JSON to `SVEGA_OBSERVED_JSON` and must match `SVEGA_EXPECTED_JSON` from its `envTemplate`. For a bug, name a `scenario` and supply a distinct `SVEGA_BEFORE_JSON` for the failing run on trunk (exit 1). See the [example driver](../../examples/watch-post-merge/USAGE.md).
- Run the candidate on a disposable runner. Protect the job definition, Vega installation, Git configuration, evidence and signing key from candidate code. Driver execution is not a sandbox. Use a fresh checkout for enforcement.
- Set `SVEGA_AUTHORIZED_VERIFIERS` and `SVEGA_UNATTENDED_FEATURES` to comma-separated lists of reviewers and opted-in feature IDs. Set `SVEGA_AUDIT_PERCENT` to an integer from 0 to 100. Provide `SVEGA_VERIFIER_SIGNING_KEY` from protected CI storage. Anyone with this key can sign evidence.
- Have an independent reviewer exercise the change and record a signed passing review with `svega pr record-review` or the tracked task's review command. Use the recorded verifier's exact name for `--by`. Missing, ambiguous, refused or stale reviews stop verification.

### Bind the job to the trusted PR event

A protected CI job must export both values from the same authenticated event.

| Variable | Required value |
| --- | --- |
| `SVEGA_PR_NUMBER` | Canonical positive decimal digits, for example `42`. Reject `#42`, `042` and a different PR. |
| `SVEGA_PR_HEAD_SHA` | Full nonzero lowercase commit SHA, 40 hex digits for SHA-1 (64 for SHA-256). It must match both the clean checkout and the reviewed head. |

`--pr`, `--head`, `--base` and `--trunk` select inputs. They cannot replace trusted CI event identity.
Vega compares values supplied by the job. That comparison cannot authenticate their source or show that the remote head is still current.

Run this Bash example from the checkout. Supply the absolute `PR_REPOSITORY_URL` from protected configuration,
a freshly fetched `TRUNK_REF` such as `refs/remotes/origin/main`, and the recorded `VERIFIER_ID`.
The reviewer should use the same live check before recording the review.

```bash
set -euo pipefail
: "${SVEGA_PR_NUMBER:?}" "${SVEGA_PR_HEAD_SHA:?}" "${PR_REPOSITORY_URL:?}" "${TRUNK_REF:?}" "${VERIFIER_ID:?}"
[[ "$SVEGA_PR_NUMBER" =~ ^[1-9][0-9]*$ ]]
[[ "$SVEGA_PR_HEAD_SHA" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]

assert_live_head() {
  local ref="refs/pull/${SVEGA_PR_NUMBER}/head" live
  live="$(
    unset $(git rev-parse --local-env-vars)
    git -C / ls-remote --exit-code "$PR_REPOSITORY_URL" "$ref" |
      awk -v ref="$ref" '$2 == ref { print $1 }'
  )" || return 1
  test "$live" = "$SVEGA_PR_HEAD_SHA"
}

assert_live_head
test "$(git rev-parse --verify HEAD)" = "$SVEGA_PR_HEAD_SHA"
changes="$(git status --porcelain --untracked-files=all)"
test -z "$changes"
trunk="$(git rev-parse --verify "${TRUNK_REF}^{commit}")"
base="$(git merge-base "$trunk" "$SVEGA_PR_HEAD_SHA")"
pins=(--pr "$SVEGA_PR_NUMBER" --head "$SVEGA_PR_HEAD_SHA" --base "$base" --trunk "$trunk")
svega pr verify-features "${pins[@]}" --by "$VERIFIER_ID" --json
assert_live_head
svega pr check-features "${pins[@]}" --mode shadow --json
```

`assert_live_head` looks up GitHub's live PR ref from outside the checkout with repository-local Git variables unset.
Run it on a host where `/` is outside any repository and credentials are available there. A failed lookup, absent ref or mismatch stops the job.
For another provider, use its authenticated equivalent.

`verify-features` runs the mapped drivers against the candidate built from the head and trunk. Inspect
`valid`, `head`, `trunk`, `candidateTree`, `receiptPath` and `reasons`. If issuance fails, mark this run ineligible
and stop. An earlier receipt cannot rescue it. `check-features` reads evidence without reissuing it.
A completed shadow decision can exit 0 with `eligible: false`. Read `reasons` and `risk`.
An input or review error can exit 1 even in shadow mode.

For enforcement, require successful issuance and this check in the same protected workflow.

```bash
assert_live_head
svega pr check-features "${pins[@]}" --mode enforce --json
```

Enforcement exits 1 on refusal. Recheck the review and reissue proof when the head, trunk, policy or verification settings change.
Resolve conflicts and uncovered paths first. Send candidates selected for audit to a person.

## Check unattended landing

Use a build that supports unattended admission on **all** entry points below. Older builds may reject
`svega pr check-merge --pr <n> --risk-auto` or treat queue flags only as delivery options.
Keep automation off on those builds. Removing a refused flag would change which checks run.

| Entry point | Preview | Write request |
| --- | --- | --- |
| PR | `svega pr check-merge --pr <n> --risk-auto` | `svega pr merge --pr <n> --risk-auto` |
| PR alias | `svega land check-merge --pr <n> --risk-auto` | `svega land merge --pr <n> --mode full --risk-auto` |
| Tracked task | `svega task check-merge <id> --risk-auto` | `svega task merge <id> --risk-auto` |
| Task alias | `svega work check-merge <id> --risk-auto` | `svega work merge <id> --risk-auto` |

Use the same PR, `--trunk <ref>` and unattended flag for preview and execution. `--risk-auto` requests a risk-gated direct merge.
`--auto-merge` and `--merge-queue` request queued handling and require the same admission checks plus merge-group proof.
`svega task land <id> --merge` and `svega work land <id> --merge` also request a write.
A manual preview without an unattended flag cannot authorize automation.

1. Exclude `--stacked` and `--mode stack` up front. The legacy `svega land merge` defaults to stack, so specify `--mode full`. Require mergeable trunk impact and a `low` risk tier with decision `auto-merge`. Stop on medium, high, manual review or block.
2. Require the trusted event, current independent review, signed candidate proof, opted-in coverage and any configured test budget. This is the operating rule. Older builds do not enforce feature coverage for [budget-only candidates](#budget-only-admission-gap). Check `svega pr list-holds --json`. Active `*` and `@release` holds block every unattended candidate. A feature hold blocks candidates requiring that feature.
3. Before **any remote write**, confirm the live PR head and target branch still match the evaluated commits. Require successful checks for the exact head. Missing, pending, failed, unreadable or otherwise unproven required CI blocks the write. Reconfirm the candidate and holds before sending the request. A preview or dry run grants no later permission.

### Verify the merge group

For queue admission, export `SVEGA_MERGE_GROUP_BASE_SHA` and `SVEGA_MERGE_GROUP_SHA` from the trusted merge-group event.
Fetch the group commit and its first parent. Keep the PR event variables and checkout at the reviewed PR head.
The group base must equal the evaluated trunk and the group's first parent. Verify against that base and compare
the resulting `candidateTree` with the group tree. Continue in the protected Bash job with `set -euo pipefail`.

```bash
: "${SVEGA_MERGE_GROUP_BASE_SHA:?}" "${SVEGA_MERGE_GROUP_SHA:?}"
assert_live_head
test "$trunk" = "$SVEGA_MERGE_GROUP_BASE_SHA"
test "$(git rev-parse --verify "${SVEGA_MERGE_GROUP_SHA}^1")" = "$trunk"
decision="$(svega pr check-features --pr "$SVEGA_PR_NUMBER" --mode enforce --trunk "$SVEGA_MERGE_GROUP_BASE_SHA" --json)"
tree="$(printf '%s' "$decision" | node -e '
const result = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (result.eligible !== true || !result.candidateTree) process.exit(1);
process.stdout.write(result.candidateTree);
')"
test "$tree" = "$(git rev-parse --verify "${SVEGA_MERGE_GROUP_SHA}^{tree}")"
assert_live_head
svega pr check-merge --pr "$SVEGA_PR_NUMBER" --merge-queue --trunk "$trunk"
```

Stop on any mismatch. Rebuild proof on a new base. Route a group with additional unverified changes to manual review.
A queued request still needs [post-merge observation](#watch-the-merge-and-record-holds).

### Budget-only admission gap

A candidate is budget-only when the effective `verify.featureMap` is empty and `testBudget` is configured.
It requires no features. A budget receipt covers configured test budgets. It does not prove the requested behavior.

Builds that use the [common unattended decision](../../src/core/unattended.ts) refuse such a candidate with
`no-required-features`, even when its budget receipt is valid, at `SVEGA_AUDIT_PERCENT` 0 or 100.
Older builds can report it eligible. Keep unattended writes off on those builds.

To see which behavior your build has, run this on a candidate with a current budget proof and an empty effective
`verify.featureMap`.

```sh
svega pr check-features --pr <n> --mode shadow --json
```

Read the `reasons` array in the JSON output. A decision that lists `no-required-features` comes from the common decision.
If it does not, or you have not checked, use [attended operations](#merge-attended-instead) until you upgrade.

A [shadow comparison](https://github.com/Sendatz/vega/pull/1111) covered 18 cases. As observed in this comparison, all 18 kept
the same validity and three changed from eligible to refused. The other 15 stayed ineligible or refused, though reasons
can differ. Eight of the 18 decisions now list `no-required-features`.

The three were eligible before only when sampling did not select them, for example at audit 0. An unset
`SVEGA_AUDIT_PERCENT` also counts as 0 for a budget-only candidate if `SVEGA_UNATTENDED_FEATURES` is unset too.
Sampling can only restrict eligibility further.

| Budget-only case | Before | With the common decision |
| --- | --- | --- |
| No feature mapping and no opt-in | Eligible | Refused: `no-required-features` |
| An unrelated feature explicitly opted in, audit at 0 | Eligible | Refused: `no-required-features` |
| A hold on a named app, which the candidate does not require | Eligible | Refused: `no-required-features` |

#### Merge attended instead

Keep the budget receipt and have a person merge without `--risk-auto`, `--auto-merge` or `--merge-queue`.
The independent review, CI and merge checks still apply.

```sh
svega pr check-merge --pr <n>
svega pr merge --pr <n>
```

#### Move to explicit feature coverage

1. Pause every job that requests unattended writes, including queued ones. Cancel auto-merge or dequeue requests GitHub already accepted.
2. Map every touched path to a `required: true` feature with a trusted driver, and opt in each required feature in
   `SVEGA_UNATTENDED_FEATURES`. Set `SVEGA_AUDIT_PERCENT`. Keep `testBudget` if you still want the budget checked.
   `svega doctor --base <base>` reports coverage gaps without running drivers. It does not check `required` or the opt-in list.
3. To compare policies, use a disposable runner with separate Vega state and a review for each policy.
   Run only these two commands. Run no merge command.

   ```sh
   svega pr verify-features --pr <n> --by <reviewer> --json
   svega pr check-features --pr <n> --mode shadow --json
   ```

   If `verify-features` reports `valid: false`, read its `reasons` and stop. Otherwise, read `eligible` and `reasons`
   in the `check-features` output. With `SVEGA_AUDIT_PERCENT=100`, an otherwise eligible covered candidate reports
   `sampled-for-review`. A `no-required-features` reason means the candidate requires no feature, so it is not a covered
   sample. Fix the mapping from step 2. `sampled-for-review` alone does not prove coverage, because an older build can
   report it for a budget-only candidate. This setting affects only processes that receive it and changes proof inputs.
4. Issue fresh independent review and proof under the final policy and settings. Recheck holds and required CI before resuming.

After a `*` or `@release` hold is resolved, run `svega pr verify-features` again before an unattended request.
With feature coverage, resolving a hold on any mapped feature, including a required one, also retires the proof.
`svega pr verify-budget` does not replace that run. Attended merges accept either receipt.

See the [admission code](../../src/cli-features.ts) and [budget-only sampling test](../../src/cli-budget-only-sampling.test.ts).

## Watch the merge and record holds

```sh
svega pr watch-post-merge 42 --json
svega pr watch-post-merge 42 --expected-check build --release-check publish --recheck-features --record-holds --json
svega pr list-holds --json
```

Ordinary `svega pr watch-post-merge <pr>` is **read-only**. It reads the PR and check runs with `gh`.
When it recommends a revert, it also reads the merge commit's parents. A merge of the PR head gets `git revert --no-edit -m 1 <sha>`.
If the parents cannot be verified, the failure stays and the report asks for manual review instead of printing a command.
It never reverts, deploys or writes holds. Repeat `--expected-check` for required CI and `--release-check` for separate release checks.
Keep the two lists disjoint. Without expected names the recheck assesses observed non-release checks. An empty set cannot prove CI.

Fetch the merge commit and its first parent before using `--recheck-features`. This runs trusted drivers on the landed tree,
using that commit's policy and first-parent diff. It reports `ci`, `release`, `features` and `healthy` for an assessed merge.
The recheck alone writes no holds. Only **both** `--recheck-features --record-holds` together request persistence.
`--record-holds` alone is an error. Check `holds` and `holdErrors` in the recording report.

| Observation with both flags | Hold scope | Reason |
| --- | --- | --- |
| Unknown PR, failed or unreadable PR lookup, missing or invalid merge SHA, or missing target branch | Global `*` | `missing-proof` |
| Open PR or closed-unmerged PR | None | Pending, no known merge |
| Known merge with missing, pending, skipped, unexecuted or unreadable required checks | Affected features | `missing-proof` |
| Confirmed CI failure or timeout | Affected features | `ci` |
| Driver observes a regression | Regressed feature, taking precedence for that feature | `feature` |
| A selected feature cannot be verified | That feature | `missing-proof` unless CI failed |
| Impact cannot be attributed, for example an uncovered path | Global `*` | `ci` on confirmed CI failure, otherwise `missing-proof` |
| Only a release check fails, with CI and features proven | `@release` only | `release` |
| Requested release check lacks proof | `@release` | `missing-proof` |
| CI, requested release checks and features pass | None | Healthy |

Release holds are independent and can coexist with feature or global holds. A failed check lookup on a known merge
preserves attributable feature scope. A failed PR lookup leaves the scope unknown.

The [raw check assessment](../../src/core/landed-checks.test.ts) counts a completed `cancelled` check as a `ci` failure
and a `skipped` or unexecuted check as `missing-proof`. The [CLI first classifies job evidence](../../src/cli-landed-result.test.ts).
An ordinary cancellation alone is unproven there, so the watch records `missing-proof`. Both outcomes block automation.

Exit 0 means healthy for the checks requested. Exit 2 means pending or incomplete, including open, closed-unmerged and unknown PRs.
Exit 1 signals a confirmed failure, regression or command error, including a hold recording error.
Keep the JSON report outside the checkout. A revert recommendation is advice only.

With `--recheck-features`, `verdict.status` is `investigate-feature` when CI is proven, requested release checks pass or
none were requested, and the recheck confirms a feature regression. The exit code is 1 and no revert is recommended.
Inspect `features.regressed` and `features.reasons` in the JSON report. Check `features.unproven` and `features.unscoped`
for proof that is also missing. CI failures, release failures and incomplete checks keep their own status, so inspect
`features` in those reports too.

### Recover an interrupted recording

When one recording has two or more distinct valid incidents, Vega first publishes them together as one immutable batch.
From then on every listed feature is held, even if the process stops or an individual hold cannot be written.

- In the watch response, `holds` lists only the individual records confirmed by that attempt.
- `svega pr list-holds --json` lists every active hold, including batch members whose individual writes reported errors.
- If the batch cannot be published, no individual hold is written and every item is reported as an error. New incidents may then have no protection. Fix the storage problem and run the same watch command again.
- Repeating the command writes the missing records. It does not duplicate holds or reopen resolved ones.
- A hold listed only through its batch can be resolved by its full ID. Vega writes that hold's own record first, then the resolution. Other members stay active.
- A corrupt, linked or misplaced batch record stops listing and resolution.

Older Vega versions do not read batches, so they miss members without their own record. Upgrade every client that shares the store,
or repeat the recording until `holdErrors` reports no failed writes. These guarantees cover process interruptions and failed writes. Power loss is outside their scope.

### Resolve a hold with fresh proof

```text
svega pr list-holds --json
svega pr resolve-hold <full-id> --by <login> --reason <text> --recheck-ref <sha256:...|https://...>
```

1. Inspect the active hold's `featureId`, `revision` and `reason`. Restore missing access, fix forward or revert through review. Rerun the affected checks and drivers. A later healthy watch does not clear a hold.
2. Save fresh proof. Supply its nonzero SHA-256 digest as `sha256:` followed by 64 lowercase hex digits, or a canonical HTTPS evidence URL without credentials. Vega validates the reference format. The operator must verify its contents.
3. Use the full 64-character hold ID from the read-only list and explain the recovery. The authenticated `gh` viewer must match `--by` and administer the repository identified by the single `origin` URL.
4. List holds again. Resolve remaining incidents separately, then reissue candidate evidence and repeat enforcement before resuming automation.

---

## Compare agents on routine changes

Does a lower-cost agent still save money after retries, review, and CI? Compare cost per successful change and missed defects.
Run the same tasks with two models (`low` and `reference`) under the current checks (`legacy`) and the proposed checks (`hardened`).
These four combinations let you change one factor at a time.

## Reproduce a four-arm comparison offline

Use Node.js 22 or later and Git. Run `npm ci` in the root of a Vega source checkout.
Run `npm run build` after source changes. Keep Vega's cache outside all worktrees.
The example uses `SVEGA_CACHE_DIR` or the default `svega` directory under `XDG_CACHE_HOME` or `~/.cache`.

`agents compare` summarizes the results you supply. It runs no models or checks.
This POSIX shell example creates synthetic outcomes and costs in a temporary cache directory.

```sh
(
set -eu
dir=$(node --input-type=module <<'JS'
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { resolveCacheRoot, ensureDir } from "./dist/core/cache.js";
const root = resolveCacheRoot();
await ensureDir(root);
process.stdout.write(await mkdtemp(join(root, "compare-")));
JS
)
trap 'unlink "$dir/input.json"; rmdir "$dir"' 0
node - "$(git rev-parse HEAD)" > "$dir/input.json" <<'JS'
const baseSha = process.argv[2];
const trials = [];
const arms = [
	["low", "legacy", "miss"],
	["low", "hardened", "retry"],
	["reference", "legacy", "reject"],
	["reference", "hardened", "pass"],
];
for (const [priceTier, gate, csvOutcome] of arms) {
	for (const taskId of ["quote-csv", "format-date"]) {
		for (const repeat of [1, 2]) {
			const outcome = taskId === "quote-csv" && repeat === 2 ? csvOutcome : "pass";
			const attempt = {
				implementationUsd: priceTier === "low" ? 0.25 : 0.75,
				verificationUsd: 0.125, ciUsd: 0.125, humanMinutes: 3, firstFeedbackMs: 750,
			};
			const attempts = [attempt];
			if (outcome === "retry") attempts.push({ ...attempt, ciUsd: null });
			trials.push({
				taskId, baseSha, repeat, priceTier, gate, attempts,
				model: "synthetic-" + priceTier, observationDays: 7,
				accepted: outcome !== "reject", heldOutPassed: outcome !== "miss", regressed: false,
			});
		}
	}
}
process.stdout.write(JSON.stringify({ trials }));
JS
node bin/svega agents compare --input "$dir/input.json" --json
)
```

Expect `pairedTrials` to be 4. Each arm has two tasks at the same Git commit with two repeats each.
Each `taskId`, `baseSha`, `repeat` combination must occur exactly once per arm. Use one model per tier.

| Arm | Successes | Result for `quote-csv` with `repeat: 2` |
| --- | --- | --- |
| `low/legacy` | 3 of 4 | The gate accepted a change that failed the held-out check. |
| `low/hardened` | 4 of 4 | A retry succeeded. Its CI cost is unknown. |
| `reference/legacy` | 3 of 4 | The gate rejected a change that passed the held-out check. |
| `reference/hardened` | 4 of 4 | The change passed on the first attempt. |

In `low/legacy`, `firstPass` is 4 even though one accepted change failed the held-out check.
In `low/hardened`, the retry brings `attempts` to 5. Its `ciUsd: null` makes the arm's
`ciUsd`, `totalUsd`, and `costPerSuccessUsd` unknown. Include every cost field. Use `null` for unknown costs and `0` only for known zero costs.

## Set the rules before a real trial

1. Reserve a holdout set of future tasks and fix the repeat count before seeing any results.
   Hide the checks from builders, reviewers, and policy authors. Keep every outcome, including failures and rejections.
   Exclude development fixtures, examples, synthetic inputs, and the replay cases below.
2. Freeze each gate's decision before applying the held-out checks to all candidates, including rejected ones.
   Use the same positive `observationDays` for every trial. Wait for the full follow-up window before recording `regressed`.
3. Count a success only when the gate accepted the change, the held-out checks passed, and no regression occurred.
   A held-out failure or regression on an accepted change counts toward `wrongAccepts`.
   A rejected change that passes and stays regression-free counts toward `wrongRejects`.
4. Set a spending cap and a limit on human minutes. Include failed attempts and retries in each trial.
   Record everyone's time in `humanMinutes`. Vega divides implementation, verification, and CI costs by successes.
   An arm with zero successes has a `null` cost per success.
5. Define stop rules. For example, stop if holdout checks leak, a defective change reaches `main`, or you hit the spending cap.
   Compare models under the same gate. Choose the candidate only if both costs per success are known,
   the candidate costs less, human time stays within budget, and wrong accepts and regressions do not increase.

## Replay past defects separately

Run [the replay script](../../scripts/vega-replay.mjs) without arguments in a full-history checkout after `npm ci`.

```sh
node scripts/vega-replay.mjs
```

The script runs three historical test suites offline against both the old and fixed implementations.
Exit `0` (`ok`) means that assertions failed before each fix and all tests passed afterward.
Exit `1` means a case did not reproduce (`failed`) or the script could not run (`error`).
Exit `2` (`missing`) means required Git objects are unavailable. A shallow clone can cause this.

For the current checkout, `npm run check` runs strict type checking, the architecture and source checks,
the build, and the Node.js test suite. See the [CLI tests](../../src/cli-compare.test.ts) and
[comparison tests](../../src/core/experiment.test.ts). The replay cases cover
[post-merge watches](../../src/core/post-merge-watch.test.ts),
[task waves](../../src/core/task-wave-planner.test.ts), and
[routing costs](../../src/core/routing-economics.test.ts).
You can also [run six post-merge scenarios offline](../../examples/watch-post-merge/USAGE.md) and compare the recorded verdicts with the expected results.

## Recover proof for a known merge

First identify a merged pull request and its merge commit. Then read all check runs for that commit. The table describes internal assessment. A hold plan alone neither persists a hold nor authorizes a merge. See [explicit recording](#watch-the-merge-and-record-holds) for the CLI behavior.

| Condition | Assessment result |
| --- | --- |
| Unreadable or invalid pull request data, or merged pull request without a valid SHA | `readLanding` returns `unknown`. There is no commit to inspect. |
| Check run lookup fails | `readCheckRuns` returns a problem. A successful empty read has no problem, but `assessLandedChecks` still reports CI as `not-proven`. |
| Required checks are missing, pending, skipped, or otherwise unproven | CI is `not-proven`. `planLandedHolds` uses `missing-proof` for selected features, or `*` for unknown or unattributable scope. Restore proof with complete successful CI evidence for this merge. |
| CI failure or selected feature regression is confirmed | Failure uses `ci`. Regression uses `feature` and takes precedence for that feature. |
| A requested release check is unproven or fails | `@release` independently receives `missing-proof` or `release`, respectively. |

See the [landed check assessment tests](../../src/core/landed-checks.test.ts), [landed hold planning tests](../../src/core/landed-holds.test.ts), [pull request and check lookup tests](../../src/cli-post-merge.test.ts), and [post-merge CLI implementation](../../src/cli-main.ts).
