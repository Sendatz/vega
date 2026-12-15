# Compare agents on routine changes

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

## Distinguish missing landing data from missing checks

The offline landed helpers separate pull request lookup from evidence on a known merge. `readLanding` returns `unknown` when the pull request cannot be read, its answer is malformed or has an unknown state, or GitHub reports a merge without a valid commit SHA. It cannot establish which commit to inspect. An `OPEN` or `CLOSED` pull request returns the `open` kind, even if a merge SHA happens to be present.

After `readLanding` supplies a valid merge SHA, `readCheckRuns` queries that commit's paginated check runs. A lookup or parsing error returns no checks and a problem message. A successful query with an empty list has no problem message, but still supplies no proof. Those cases differ from an observed completed failure. To recover, first obtain a valid merged pull request and merge SHA, then read the check runs successfully and supply completed `success` or `neutral` runs for every required check. Any required check with missing, pending, skipped, or otherwise unproven runs remains missing proof. A completed failing run is a CI failure.

| Helper | Evidence and decision |
| --- | --- |
| `readLanding` | Reads pull request state, merge SHA, base branch, and changed file count. Unreadable or invalid pull request data is `unknown`. A valid merged result identifies the SHA for the next lookup. |
| `readCheckRuns` | Reads check runs for a valid merge SHA. Its `problems` distinguishes a failed lookup from a successfully read empty result. |
| `assessLandedChecks` | Separates CI from named release checks. CI is passed only when required evidence is complete and successful or neutral, failed when a completed failure is observed, and otherwise not proven. Release evidence is assessed independently. |
| `planLandedHolds` | Plans holds from CI, release, and feature evidence. Failed CI uses `ci`. Absent proof uses `missing-proof`. A feature regression uses `feature` and takes precedence over CI or missing proof for that selected feature. Unscoped changes or unattributed problems use `*`. Failed release evidence independently adds `@release` with `release`, while unproven release evidence adds `@release` with `missing-proof`. |

Missing pull request data prevents identifying a merge and does not itself mean that check runs are missing. Missing checks after a known merge can scope a `missing-proof` hold to selected affected features, or to `*` when impact is unscoped or cannot be attributed. A known failed CI check uses reason `ci`, not `missing-proof`. Feature regressions retain their own `feature` reason even when CI failed. Release holds do not replace feature or CI holds.

These helpers define assessment and a hold plan. The `watch-post-merge` CLI currently performs its own inline pull-request lookup and uses `evaluatePostMergeWatch`. It does not call `readLanding`, `readCheckRuns`, `assessLandedChecks`, or `planLandedHolds`, and it does not persist this plan. Its watch verdict is not a rule that authorizes a merge. See the [landed check assessment tests](../../src/core/landed-checks.test.ts), [landed hold planning tests](../../src/core/landed-holds.test.ts), [pull request and check lookup tests](../../src/cli-post-merge.test.ts), and [post-merge CLI implementation](../../src/cli.ts).
