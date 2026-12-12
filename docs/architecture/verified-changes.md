# Verified changes: from trusted evidence to a merge decision

This guide takes one feature from a trusted driver to a `shadow` or `enforce` decision. It describes the revision containing this guide. An installed `svega` supports it only if `svega pr --help` lists `verify-features`; otherwise build that revision and run `node <checkout>/bin/svega`.

## Prerequisites

| Item | Requirement |
| --- | --- |
| OS | Linux or macOS. Native Windows is not supported. |
| Node.js | 22 or later. `node` on `PATH` must be the real binary. A driver gets a new `HOME`, so a version-manager shim that reads `HOME` fails. |
| Git | 2.41 or later. A trunk that moved past the PR base needs `git --attr-source` and `merge-tree --write-tree`. |
| Example driver | A clone of this repository after `npm ci`. `examples/` is not in the npm package. |

## Three kinds of evidence

| Evidence | Command | Shows | Does not show |
| --- | --- | --- | --- |
| Static checks | `svega check --base <base>` | Configured analyzers and patterns pass on the diff. | That the program behaves correctly. |
| Tests | `svega test --mode <name>` | A configured test suite passed in this checkout. | That a test covers the changed feature. |
| Mapped driver | `svega pr verify-features` | A trusted driver observed the expected JSON for every required feature mapped to the changed paths. | Behavior outside the driver's scenarios. |

Only mapped driver evidence counts as feature evidence for `check-features`.

## Set up one feature

The policy and the driver live outside the code under test. The example uses [`examples/watch-post-merge`](../../examples/watch-post-merge): [`verify.json`](../../examples/watch-post-merge/verify.json) maps four source files to one driver, and [`observe.mjs`](../../examples/watch-post-merge/observe.mjs) runs the candidate against a local stand-in for GitHub.

`verify.json` contains the placeholder `__WATCH_POST_MERGE_DRIVER_DIR__`. Replace it with the absolute path of the trusted driver directory, and wrap the result in a rule-set envelope named `svega-pack.json`:

```json
{
  "version": 1,
  "id": "watch-demo",
  "name": "watch demo",
  "scope": "project",
  "verify": { "drivers": [], "featureMap": [] }
}
```

The empty arrays stand for the two arrays in `verify.json`. Without a `match` field a registered rule set applies to every repository that uses the same configuration directory; set `match.repos` outside a disposable fixture.

The fixture below is disposable. It registers and trusts a rule set only inside its own temporary `XDG_CONFIG_HOME`, ignores your Git configuration (including signing and hooks) and makes no GitHub call. `npm ci` can download packages.

Start in a trusted local clone of this repository, checked out at the revision containing this guide. Open a fresh shell so that fixture variables do not remain in yours, then paste the block. Type `exit` when you are done.

```bash
env -i HOME="$HOME" PATH="$PATH" bash --noprofile --norc
```

The block clones the current commit of that local clone. Set `VEGA_SOURCE` to use another trusted local clone.

```sh
set -euo pipefail
export PATH="$(dirname "$(node -p process.execPath)"):$PATH"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export DEMO="$(mktemp -d)"
git clone -q "${VEGA_SOURCE:-$(git rev-parse --show-toplevel)}" "$DEMO/trusted"
npm ci --prefix "$DEMO/trusted" --silent
npm run --prefix "$DEMO/trusted" --silent build
svega() { node "$DEMO/trusted/bin/svega" "$@"; }

git clone -q "$DEMO/trusted" "$DEMO/checkout"
cd "$DEMO/checkout"
git branch -q fixture-trunk
git switch -q -c candidate
printf '\n// fixture change\n' >> src/core/post-merge-watch.ts
printf '\n// fixture change\n' >> src/core/post-merge-watch.test.ts
git -c user.name=fixture -c user.email=fixture@example.invalid commit -qam 'fixture: comment-only change'

mkdir "$DEMO/policy"
node -e '
const fs = require("node:fs");
const [driverDir, out] = process.argv.slice(1);
const raw = fs.readFileSync(`${driverDir}/verify.json`, "utf8");
const verify = JSON.parse(raw.replaceAll("__WATCH_POST_MERGE_DRIVER_DIR__", driverDir));
fs.writeFileSync(out, JSON.stringify({ version: 1, id: "watch-demo", name: "watch demo", scope: "project", verify }, null, 2));
' "$DEMO/trusted/examples/watch-post-merge" "$DEMO/policy/svega-pack.json"

export XDG_CONFIG_HOME="$DEMO/config" SVEGA_CACHE_DIR="$DEMO/cache"
export SVEGA_AUTHORIZED_VERIFIERS=reviewer-bot
export SVEGA_VERIFIER_SIGNING_KEY="$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')"
export SVEGA_UNATTENDED_FEATURES=watch-post-merge
export SVEGA_AUDIT_PERCENT=0
svega pack validate "$DEMO/policy"
svega pack register "$DEMO/policy" --trust

# Fixture event: this block plays CI and states that PR 1 is at the commit it just made.
export SVEGA_PR_NUMBER=1
export SVEGA_PR_HEAD_SHA="$(git rev-parse HEAD)"

svega pr record-review --pr 1 --base fixture-trunk --owner author --verifier reviewer-bot --decision pass \
  --summary 'fixture review' --evidence 'read the two-line diff'
svega pr verify-features --pr 1 --by reviewer-bot --trunk fixture-trunk --json
svega pr check-features --pr 1 --mode shadow --trunk fixture-trunk --json
svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk
svega pr check-merge --pr 1 --risk-auto --trunk fixture-trunk
```

`--pr 1` is a label in the local records; these commands do not look it up on GitHub. `SVEGA_PR_NUMBER` and `SVEGA_PR_HEAD_SHA` describe the fixture's own event and prove nothing about a real pull request. A real job takes them from its [CI event](#the-trusted-pr-event), never from the checkout. The last command prints `Automation: eligible`.

### What authorizes the decision

| Input | Meaning |
| --- | --- |
| `pack register --trust` | Approves the rule source and pins the checksum of `svega-pack.json`. An untrusted driver is not run. |
| `record-review` | The independent review of this head. `--owner` and `--verifier` must differ. |
| `SVEGA_AUTHORIZED_VERIFIERS` | Comma-separated verifier names. `verify-features --by` must be the recorded verifier. |
| `SVEGA_VERIFIER_SIGNING_KEY` | HMAC key that signs the evidence. Any process that can verify with it can also sign. |
| `SVEGA_UNATTENDED_FEATURES` | Opt-in list of feature ids that may be handled unattended. |
| `SVEGA_AUDIT_PERCENT` | 0 to 100. The share of otherwise eligible candidates sent to a person. |
| `SVEGA_PR_NUMBER` | The pull request this job is about, from the trusted CI event. |
| `SVEGA_PR_HEAD_SHA` | The head commit of that pull request, from the same event. |

The names are compared as text. They do not authenticate the caller.

### The trusted PR event

`verify-features`, `check-features` in both modes, and the merge commands with `--risk-auto`, `--auto-merge` or `--merge-queue` require `SVEGA_PR_NUMBER` and `SVEGA_PR_HEAD_SHA`. This covers `pr`, `task` and `land` merge commands. `record-review`, `check-review` and merge checks without those flags do not read them.

The authority for both values is your CI system's record of the event, set by a job definition that the pull request cannot edit. `svega` compares the values with `--pr`, the checked out commit and the recorded review. It does not fetch the pull request, read the event file or authenticate who set the variables. A process that controls the environment controls these values, so a match does not show that GitHub still has that head.

| Input | Refusal reason |
| --- | --- |
| Number unset, different from `--pr`, or padded such as `07` | `SVEGA_PR_NUMBER must be the canonical number of PR <n>.` |
| Head unset or empty | `SVEGA_PR_HEAD_SHA is required.` |
| Head abbreviated, symbolic such as `HEAD`, uppercase or all zeros | `SVEGA_PR_HEAD_SHA must be a full nonzero commit object ID.` |
| Head differs from the checked out commit | `SVEGA_PR_HEAD_SHA does not match the checked out commit.` |
| Head differs from the reviewed commit | `SVEGA_PR_HEAD_SHA does not match the reviewed head.` |

A refusal here runs no driver and issues no evidence. `verify-features`, `check-features --mode enforce` and unattended merge checks exit 1, and unattended merges do not call `gh pr merge`. `check-features --mode shadow` reports `eligible: false` with the reason and exits 0. An earlier failure, such as a missing review, reports its own reason instead.

Shadow mode still exits nonzero when an explicit `--base`, `--head` or `--trunk` does not resolve to a commit, or `--base` is not the merge base of the head and trunk. It then writes the error to stderr and no JSON.

### Expected observation and artifact

The expected result is `SVEGA_EXPECTED_JSON` in the driver's `envTemplate`: six scenarios with an exit code, a status and whether revert advice appears. The driver writes its observation to `SVEGA_OBSERVED_JSON` and the raw output to `watch-post-merge-scenarios.json`, which `evidenceGlob` requires. Evidence is stored below `$SVEGA_CACHE_DIR/repos/<repository-key>/features/`; `verify-features --json` prints `receiptPath`.

Keep IDs that exceed JavaScript's exact integer range as JSON strings. Vega rejects an observation with a number it cannot represent exactly.

### A change and a bug

A change needs the expected observation on the candidate. A bug also needs a failing observation on trunk. Vega asks for it when the tracked task for the PR is a bug, or when the driver defines `SVEGA_BEFORE_JSON`:

| Rule | Value |
| --- | --- |
| Where | The trunk commit, with the same driver. |
| Exit code | Exactly 1. |
| Observation | Equal to `SVEGA_BEFORE_JSON`, which differs from `SVEGA_EXPECTED_JSON`. |
| Feature map | The entry names a `scenario`. |

The example driver exits 0 after observing, so it serves changes only. A bug needs a driver that writes its observation and exits 1 on the broken behavior.

### Keep these apart

| Part | Rule |
| --- | --- |
| Policy and driver | A separate, read-only location that authors cannot write. The pinned checksum covers `svega-pack.json`, not the driver script. |
| Signing key | Only in the review, verification and gate jobs. |
| Code under test | The driver runs it. Vega omits the signing keys from the driver's environment, but it is not a sandbox. Run verification on a disposable runner without production credentials, and do not leave the key in a file that runner code can read. |

A driver's `start` command must stay in the foreground, inside the process group Vega assigns to it. Direct detachment is not supported; Vega blocks `setsid`, `nohup`, `--detach` and `--daemonize` in `start`. It matches those spellings and is not a shell parser. A trusted wrapper that daemonizes by itself escapes this check and needs isolation from your deployment. Drivers must not prompt for input or write to production.

## Gate a pull request in CI

### Before the script runs

| Need | Detail |
| --- | --- |
| Checkout | A clean checkout of the pull request repository with full history. The PR head commit is already present. |
| State | `SVEGA_CACHE_DIR` and `XDG_CONFIG_HOME` on storage that persists between jobs and lies outside every checkout. |
| Path | The same checkout path in the review, verification and gate jobs. The state directory is keyed by the repository's Git directory path. |
| Policy | The rule set is registered and trusted in that `XDG_CONFIG_HOME` by an operator, as a separate step. The script never approves anything. |
| Review | The independent reviewer has already run `pr record-review` against the same state. |
| Secrets | `SVEGA_VERIFIER_SIGNING_KEY` comes from your CI secret store. Do not write it into the script. |
| Gate code | The job definition, this script and the `svega` install come from a protected location outside the checkout that the pull request cannot edit. Never give the key to a script or workflow the pull request controls. On GitHub, a `pull_request` workflow is taken from the pull request's merge commit, so it is not such a location. |
| Event | The job definition sets `SVEGA_PR_NUMBER` and `SVEGA_PR_HEAD_SHA` from the CI event, not from any file or ref in the checkout. |

| Role | Runs | Needs |
| --- | --- | --- |
| Author | Writes the change | No key, no write access to policy or state |
| Reviewer | `pr record-review` | Verifier name and key |
| Verification job | `pr verify-features` | Key, trusted policy and driver; it executes the candidate |
| Gate job | `pr check-features`, `pr check-merge` | The same key, names, opt-in list and audit percent, and the event values |
| Operator | Registers policy, `pr resolve-hold` | A name in `SVEGA_AUTHORIZED_ROOTS` |

### Script

Save the script outside every checkout and run it with the checkout as the working directory. `TRUNK_REF` (a full ref, for example `refs/remotes/origin/main`), `PR_REPOSITORY_URL`, `VERIFIER_ID` and `VEGA_ENFORCE` are names this script chooses; set them in the trusted job definition. `PR_REPOSITORY_URL` is the repository that holds the pull request. The `SVEGA_*` and `XDG_CONFIG_HOME` variables are read by `svega`. The script fetches that one trunk branch from `origin` and pins the fetched commit for the rest of the job. It does not read or update the tracking ref, so a narrow `remote.origin.fetch` cannot leave it on an old trunk. An invalid `TRUNK_REF`, a missing branch or a failed fetch stops the job. The fetch writes `FETCH_HEAD`; nothing in the script writes to a remote.

```bash
#!/usr/bin/env bash
set -euo pipefail
: "${SVEGA_PR_NUMBER:?}" "${SVEGA_PR_HEAD_SHA:?}" "${PR_REPOSITORY_URL:?}" "${TRUNK_REF:?}" "${VERIFIER_ID:?}"
: "${SVEGA_CACHE_DIR:?}" "${XDG_CONFIG_HOME:?}"
: "${SVEGA_AUTHORIZED_VERIFIERS:?}" "${SVEGA_VERIFIER_SIGNING_KEY:?}"
: "${SVEGA_UNATTENDED_FEATURES:?}" "${SVEGA_AUDIT_PERCENT:?}"
export PATH="$(dirname "$(node -p process.execPath)"):$PATH"

assert_live_head() {
  local ref="refs/pull/${SVEGA_PR_NUMBER}/head" live
  live="$(
    unset $(git rev-parse --local-env-vars)
    git -C / ls-remote --exit-code "$PR_REPOSITORY_URL" "$ref" | awk -v ref="$ref" '$2 == ref { print $1 }'
  )"
  if [ "$live" != "$SVEGA_PR_HEAD_SHA" ]; then
    echo "Live head of $ref is '$live', not the event head $SVEGA_PR_HEAD_SHA." >&2
    return 1
  fi
}

case "$TRUNK_REF" in
  refs/remotes/origin/*) branch="${TRUNK_REF#refs/remotes/origin/}" ;;
  *) echo "TRUNK_REF must be a full refs/remotes/origin/ ref." >&2; exit 1 ;;
esac
git check-ref-format "refs/heads/$branch"
git fetch --quiet --no-tags --refmap= origin "refs/heads/$branch"
trunk="$(git rev-parse --verify "FETCH_HEAD^{commit}")"
test -z "$(git status --porcelain --untracked-files=all)"
assert_live_head
git checkout --quiet --detach "$SVEGA_PR_HEAD_SHA"
base="$(git merge-base "$trunk" "$SVEGA_PR_HEAD_SHA")"
pinned=(--pr "$SVEGA_PR_NUMBER" --base "$base" --head "$SVEGA_PR_HEAD_SHA")

svega pr check-review "${pinned[@]}"
head="$(git rev-parse --verify HEAD)"
issued=0
assert_live_head
verification="$(svega pr verify-features "${pinned[@]}" --by "$VERIFIER_ID" --trunk "$trunk" --json)" || issued=$?
printf '%s\n' "$verification"
assert_live_head
shadow="$(svega pr check-features "${pinned[@]}" --mode shadow --trunk "$trunk" --json)"
printf '%s\0%s' "$verification" "$shadow" | node -e '
const [issued, head, trunk] = process.argv.slice(1);
const [verified, shadow] = require("node:fs").readFileSync(0, "utf8").split("\0").map((text) => JSON.parse(text));
const passed = issued === "0" && verified.valid === true;
const refused = issued === "1" && verified.valid === false && verified.headSha === head && verified.trunkSha === trunk
  && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(verified.candidateTreeSha);
if (!(passed || refused) || typeof shadow.eligible !== "boolean") {
  console.error("Unexpected verification or shadow output.");
  process.exit(1);
}
if (refused) {
  shadow.eligible = false;
  shadow.reasons = [...new Set([...verified.reasons, ...shadow.reasons])];
}
console.log(JSON.stringify(shadow, null, 2));
' "$issued" "$head" "$trunk"
if [ "${VEGA_ENFORCE:-0}" = 1 ]; then
  if [ "$issued" != 0 ]; then
    echo "Feature verification refused this candidate; not enforcing on earlier evidence." >&2
    exit 1
  fi
  assert_live_head
  svega pr check-features "${pinned[@]}" --mode enforce --trunk "$trunk"
  assert_live_head
  svega pr check-merge "${pinned[@]}" --risk-auto --trunk "$trunk"
fi
```

`assert_live_head` stops the job when the lookup fails, the ref is missing or the head differs. `refs/pull/<n>/head` is GitHub's name for a pull request head; on another host, use its equivalent or an authenticated read-only API call. The script has no fallback to a local ref. The reviewer makes the same comparison before `pr record-review`.

The lookup runs from `/`, so the checkout's Git configuration cannot redirect it. Set `PR_REPOSITORY_URL` to an absolute URL, or to an absolute path for a local rehearsal, not to a remote name or a relative path. Run the script as a clean job that an operator controls, with a protected environment and protected system and global Git configuration, on a runner where `/` is not inside a repository. Put the lookup's credentials where Git finds them without the checkout, such as that configuration, a credential helper or SSH. The lookup drops the variables that `git rev-parse --local-env-vars` lists, including `GIT_CONFIG_COUNT` and `GIT_CONFIG_PARAMETERS`.

`verify-features` executes the candidate in this checkout, and that code can change the checkout's Git configuration or refs. The disposable runner bounds this. For a stronger boundary, run the enforcing commands in a separate gate job with a fresh checkout at the same path.

Start with `VEGA_ENFORCE=0`. `shadow` prints the decision and exits 0 even when the candidate is not eligible, so read `eligible` and `reasons` in its JSON. It exits nonzero on the invalid revisions described in [The trusted PR event](#the-trusted-pr-event). `enforce` exits 1 when the candidate is not eligible. Once enforcing, require the job that runs this same `enforce` command, and run it again whenever the PR head or trunk changes.

When `verify-features` refuses the candidate, for example because no required feature covers a path or a driver observes a different result, the script still prints the shadow decision. It sets `eligible` to `false` even if earlier evidence is stored, and `VEGA_ENFORCE=1` exits 1. The script takes a refusal to be exit 1 with `valid: false` for the pinned head, trunk and candidate tree. Other verification output stops the job. A failure after the candidate tree is built, such as an unwritable state directory, can have the same shape, so read `reasons`.

### What `eligible` requires

| Condition | Refusal reason |
| --- | --- |
| Signed, current evidence for the reviewed head | `evidence-unverified` |
| Every changed path is covered by a required feature | `path-uncovered`, `feature-uncovered`, `no-required-features` |
| Every required feature is on the opt-in list | `feature-not-allowed` |
| Low risk: at most 10 files and 300 changed lines; tests changed unless documentation only; no protected path or lockfile change; no weakened check | `risk-not-low`, `risk-not-auto-merge` |
| No active hold on a required feature, on `*` or on `@release` | `feature-held`, `release-held` |
| Not drawn for audit | `sampled-for-review` |

The audit draw depends only on the candidate tree and the required feature ids, so running the job again gives the same draw. Send a sampled PR to a person.

### Head and trunk drift

Evidence names the head, base, trunk commit, merged candidate tree and a digest of the policy, opt-in list, audit percent and verifier list. A change to any of them needs new evidence: run `verify-features` again. Feature evidence is never carried to a new head.

A manual review check can carry. When the new head has the same patch ID, delta fingerprint and review policy, such as after an empty commit, `pr check-review` accepts the earlier passing review and reports `carriedByPatchId: true`, and `pr check-merge` without an unattended flag accepts it too. `verify-features`, `check-features` and unattended merge checks do not: the event head must be the reviewed commit, so record a new independent review of the new head.

When the head moves, stop the old job and start a new one from the new event, after the new head is reviewed. Do not edit `SVEGA_PR_HEAD_SHA` to match a newer checkout. When only trunk moves, run the script again with the same event values; it pins the new trunk and merge base and issues new evidence.

| Failure | Action |
| --- | --- |
| `The review is not current` | Get a new independent review of the head. |
| `does not match the reviewed head` | Get a new independent review of the head. |
| `does not match the checked out commit`, live head differs | Run a new job from the current event. |
| `SVEGA_PR_NUMBER`, `SVEGA_PR_HEAD_SHA is required` or `must be a full` | Fix the job definition that reads the event. |
| `Observed JSON does not match` | Fix the change, or change the policy through its own review if the expectation is wrong. |
| `Stored evidence is missing`, `Receipt trunkSha differs` | Run `verify-features` for the current head and trunk. |
| `Merge conflict between trunk` | Update the branch, then review and verify again. |
| Any other reason | Treat the PR as manual. Do not edit stored evidence. |

`check-merge` reads local commits. It does not ask GitHub for the current head or trunk, and either can move after it passes. Use your host's merge restrictions for that; Vega does not configure branch protection, make a server-side merge queue atomic or isolate jobs.

Where a merge queue builds a merge-group commit, verify and enforce against the group's base commit, then require the candidate tree to equal the group's tree. Save this block outside the checkout and run it with `bash`. It exits nonzero when `enforce` refuses, including `sampled-for-review`, when the output has no eligible tree, or when the trees differ:

```bash
#!/usr/bin/env bash
set -euo pipefail
: "${SVEGA_PR_NUMBER:?}" "${SVEGA_PR_HEAD_SHA:?}" "${MERGE_GROUP_BASE_SHA:?}" "${MERGE_GROUP_SHA:?}"
if ! decision="$(svega pr check-features --pr "$SVEGA_PR_NUMBER" --mode enforce --trunk "$MERGE_GROUP_BASE_SHA" --json)"; then
  printf '%s\n' "$decision" >&2
  exit 1
fi
tree="$(printf '%s' "$decision" | node -e '
const { eligible, candidateTreeSha } = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
if (eligible !== true || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(candidateTreeSha)) process.exit(1);
process.stdout.write(candidateTreeSha);
')"
group_tree="$(git rev-parse --verify "${MERGE_GROUP_SHA}^{tree}")"
test "$tree" = "$group_tree"
```

`MERGE_GROUP_BASE_SHA` and `MERGE_GROUP_SHA` come from your CI event. `SVEGA_PR_NUMBER`, `SVEGA_PR_HEAD_SHA` and the checkout stay those of the pull request, not of the merge group. A group that combines several pull requests does not match this comparison; handle it manually.

### Other command names and the manual path

| Command | Behavior |
| --- | --- |
| `svega pr check-merge --pr <n> --risk-auto` | Trusted PR event, review, trunk impact, evidence, risk and holds. `--auto-merge` and `--merge-queue` apply the same conditions. |
| `svega pr check-merge --pr <n>` | Review and trunk impact only. It reads no feature evidence and no holds. Use it when a person decides the merge. |
| `svega task check-merge <id> --risk-auto` | The same conditions for a tracked task; it looks the PR up with `gh`. |
| `svega land check`, `svega verdict` | Older names. `svega land merge` defaults to `--mode stack`; `svega pr merge` does not. |

`pr merge` and `task merge` write to GitHub. The script above does not call them.

## After the merge: recheck, holds and recovery

```text
svega pr watch-post-merge <pr> --expected-check <name> --release-check <name> --recheck-features --record-holds --json
```

`watch-post-merge` reads the PR and its check runs with `gh`. With `--recheck-features` it also runs the required, trusted drivers on the merge commit against its first parent, with the policy of that commit. Fetch the merge commit first; the command does not fetch. It never reverts, deploys, approves or edits the remote.

| Flag | Effect |
| --- | --- |
| `--expected-check <name>` | A check that must pass. Repeat it. Without it, every observed non-release check is required. |
| `--release-check <name>` | A publish check, judged apart from the required checks. |
| `--recheck-features` | Reports `ci`, `release`, `features` and `healthy`. Exits 0 only when healthy, or when the PR is open or closed unmerged. |
| `--record-holds` | Writes holds for what failed or could not be proven. Needs `--recheck-features`. |

Without `--recheck-features` only check runs are judged, and a `pending` result exits 0. Do not use that exit code as proof.

| Signal | Report | Hold |
| --- | --- | --- |
| A required check failed | `revert-recommended` with a suggested `git revert` | Affected features, reason `ci` |
| Only release checks failed | `investigate-release` | `@release`, reason `release` |
| A required check is missing, pending or skipped, or the check runs cannot be read | `ci` is `not-proven` | Affected features, reason `missing-proof` |
| A requested release check is not proven | `release` is `not-proven` | `@release`, reason `missing-proof` |
| A driver observes a different result | `features` is `regressed` | That feature, reason `feature` |
| A driver cannot complete | `features` is `not-proven` | That feature, reason `missing-proof` |
| Unreadable pull request, missing merge commit, or unscoped feature impact, such as a path no required feature covers | `not-proven` | `*`, every feature |

A missing, stale or invalid proof is never treated as a pass. Nothing clears it automatically.

### Holds

| Hold | Blocks unattended handling of |
| --- | --- |
| A feature id | Candidates that require that feature. Unrelated features stay eligible. |
| `*` | Every candidate: the affected features could not be determined. |
| `@release` | Every candidate, with reason `release-held`, until resolved. It is separate from feature holds. |

Holds apply to `check-features` and to unattended merge checks (`--risk-auto`, `--auto-merge`, `--merge-queue`). Holds live in the local state directory, so the watch job and the gate job must share it.

```text
svega pr list-holds --json
svega pr resolve-hold --id <holdId> --by <operator> --reason <text>
```

`list-holds` is read-only. `resolve-hold` takes one exact id and requires `<operator>` in `SVEGA_AUTHORIZED_ROOTS`.

### Recovery

1. Save the JSON report outside the checkout. Recheck driver files are deleted after the run, so the report is the record. Holds and resolutions stay under `$SVEGA_CACHE_DIR/repos/<repository-key>/evidence/automation/`.
2. Read `reasons` and `problems`. Fix forward, or revert through your normal reviewed process.
3. Resolve each hold by id, with the cause in `--reason`.
4. Run `check-features --mode enforce` for the next candidate.

A resolved incident for the same revision is not held again: replaying it exits 1. A hold store that cannot be read makes the gate fail; do not delete files to clear it.

### Practice the failure and recovery

Run the setup block above, then this block in the same fresh shell. It introduces a regression, repairs it and moves trunk. Each `fixture_push` is the fixture's event for a new head. Lines starting with `!` are expected to fail.

```sh
fixture_push() { export SVEGA_PR_HEAD_SHA="$(git rev-parse HEAD)"; }
review() {
  svega pr record-review --pr 1 --base fixture-trunk --owner author --verifier reviewer-bot --decision pass \
    --summary 'fixture review' --evidence 'read the diff'
}

sed -i.bak "s/status: 'investigate-release',/status: 'pending',/" src/core/post-merge-watch.ts
rm src/core/post-merge-watch.ts.bak
git -c user.name=fixture -c user.email=fixture@example.invalid commit -qam 'fixture: regression'
fixture_push
! svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk
review
! svega pr verify-features --pr 1 --by reviewer-bot --trunk fixture-trunk

git -c user.name=fixture -c user.email=fixture@example.invalid revert --no-edit HEAD >/dev/null
fixture_push
review
svega pr verify-features --pr 1 --by reviewer-bot --trunk fixture-trunk
svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk

git switch -q fixture-trunk
printf '\nfixture\n' >> CONTRIBUTING.md
git -c user.name=fixture -c user.email=fixture@example.invalid commit -qam 'fixture: trunk moves'
git switch -q candidate
! svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk
svega pr verify-features --pr 1 --by reviewer-bot --trunk fixture-trunk
svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk
```

This last block records holds and resolves them. A local script stands in for the three read-only `gh` calls.

```sh
git switch -q -c landed fixture-trunk
git -c user.name=fixture -c user.email=fixture@example.invalid merge -q --no-ff -m 'fixture: landed' candidate
MERGE_SHA="$(git rev-parse HEAD)"
CHANGED="$(git diff --name-only HEAD^1 HEAD | wc -l | tr -d ' ')"
git switch -q candidate
mkdir "$DEMO/bin"
cat > "$DEMO/bin/gh" <<'GH'
#!/bin/sh
case "$1 $2" in
  'pr view') printf '{"state":"MERGED","mergeCommit":{"oid":"%s"},"baseRefName":"main","changedFiles":%s}\n' "$MERGE_SHA" "$CHANGED" ;;
  'repo view') echo '{"nameWithOwner":"fixture/demo"}' ;;
  api\ *) printf '[{"name":"build","status":"completed","conclusion":"%s"},{"name":"publish","status":"completed","conclusion":"%s"}]\n' "$BUILD" "$PUBLISH" ;;
  *) exit 9 ;;
esac
GH
chmod +x "$DEMO/bin/gh"
export PATH="$DEMO/bin:$PATH" MERGE_SHA CHANGED

watch() {
  BUILD="$1" PUBLISH="$2" svega pr watch-post-merge 1 \
    --expected-check build --release-check publish --recheck-features --record-holds
}
watch success success
! watch success failure
! watch failure success
svega pr list-holds
! svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk

export SVEGA_AUTHORIZED_ROOTS=operator
for id in $(svega pr list-holds --json | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).holds.map((hold) => hold.id).join(" ")'); do
  svega pr resolve-hold --id "$id" --by operator --reason 'fixture: cause checked and repaired'
done
svega pr list-holds
svega pr check-merge --pr 1 --risk-auto --trunk fixture-trunk
```

## Evaluate and maintain

### Architecture, custom checks, corrections and jobs

Run the setup block, then this block in the same fresh shell.

```sh
git init -q -b main "$DEMO/audit" && cd "$DEMO/audit"
commit() { git add -A && git -c user.name=fixture -c user.email=fixture@example.invalid commit -q "$@"; }
mkdir -p src/core src/app
printf 'export const oldApi = 1;\nexport const newApi = 2;\n' > src/core/api.ts
printf "import { newApi } from '../core/api.js';\nexport const main = newApi;\n" > src/app/main.ts
commit -m base
cat > "$DEMO/architecture.json" <<'JSON'
{
  "modules": [
    { "id": "core", "root": "src/core", "allow": [] },
    { "id": "app", "root": "src/app", "allow": ["core"] }
  ],
  "retired": [{ "module": "core", "export": "oldApi", "replacement": "newApi" }]
}
JSON
svega audit-architecture --base main --policy "$DEMO/architecture.json"
git switch -q -c change
printf "import { oldApi } from '../core/api.js';\nexport const legacy = oldApi;\n" > src/app/legacy.ts
commit -m 'use retired api'
! svega audit-architecture --base main --policy "$DEMO/architecture.json"

mkdir "$DEMO/checks"
cat > "$DEMO/checks/svega-pack.json" <<'JSON'
{
  "version": 1,
  "id": "checks-demo",
  "name": "checks demo",
  "scope": "project",
  "checks": [{ "id": "no-legacy-file", "command": "test ! -e src/app/legacy.ts", "tool": "custom", "parser": "exit-code" }]
}
JSON
svega pack register "$DEMO/checks" --trust
! svega check --base main
svega pack unregister checks-demo

for n in 1 2; do
  printf '// fix %s\n' "$n" >> src/core/api.ts
  commit -m "fix: retired api came back $n" -m 'Invariant: core-api/use-new-api
Feature: core-api'
done
svega pack find-recurring-issues --min-occurrences 2 --format markdown

cat > "$DEMO/tasks.json" <<'JSON'
[
  { "id": "a", "ownedPaths": ["src/core"] },
  { "id": "b", "ownedPaths": ["src/app"] },
  { "id": "c", "ownedPaths": ["src/core/api.ts"] }
]
JSON
svega task plan-waves --tasks "$DEMO/tasks.json"
svega agents economics
cd "$DEMO/checkout"
```

| Step | What it shows |
| --- | --- |
| `audit-architecture` | The policy is a declarative file outside the repository. It blocks new forbidden imports and imports of a retired export. Findings already on the base do not block. Proposals are advisory. It does not edit files. |
| Custom check | A command from a trusted rule set runs in `svega check`. Trust it only if you would run the command yourself. |
| Correction replay | `Invariant:`, `Feature:` and `Repro:` commit trailers group repeated fixes. Each cause reports a replay of its detectors against tracked files; `inconclusive` means the rule was not shown to catch the mistake. The replay is a heuristic. |
| `task plan-waves` | Splits tasks with overlapping `ownedPaths` or a `dependsOn` order into waves. It reads only those two fields. |

`job-run run --jobs <file>` also separates jobs that share a `features` or `resources` name. It starts coding-tool processes, so it is not part of this fixture:

```json
{
  "jobs": [
    { "id": "api", "role": "builder", "prompt": "change the api", "ownedPaths": ["src/core"], "features": ["core-api"] },
    { "id": "app", "role": "builder", "prompt": "change the app", "ownedPaths": ["src/app"], "features": ["core-api"] },
    { "id": "db", "role": "builder", "prompt": "change the db", "ownedPaths": ["db"], "resources": ["test-db"] }
  ]
}
```

### Cost and model records

| Record | Command |
| --- | --- |
| Review metrics | `svega pr record-review ... --model <name> --cost <usd> --attempts <n> --duration-ms <ms>` |
| Measured cost of a `job-run` attempt | `svega agents record-cost --run-id <id> --job-id <id> --attempt <n> --cost-usd <usd>` |
| Summary by coding tool and model | `svega agents economics` |

A model name is what the configuration or `--model` says; Vega does not confirm it with the provider. Spend that was not recorded is reported as unknown or partial. Do not enter 0 for it.

### Four-arm comparison

`agents compare` summarizes results you supply; it runs no model. This generator writes a synthetic input with four arms, the same task, base and repeat set in each, and one observation window. Run it after the setup block.

```sh
node -e '
const { execFileSync } = require("node:child_process");
const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const models = { low: "synthetic-low", reference: "synthetic-reference" };
const trials = [];
for (const [priceTier, model] of Object.entries(models))
  for (const gate of ["legacy", "hardened"])
    for (const taskId of ["future-case-1", "future-case-2"])
      for (const repeat of [1, 2])
        trials.push({
          taskId, baseSha, repeat, model, priceTier, gate, observationDays: 7,
          attempts: [{ implementationUsd: 1, verificationUsd: 0.1, ciUsd: null, humanMinutes: 3, firstFeedbackMs: 750 }],
          accepted: true, heldOutPassed: true, regressed: false,
        });
require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ trials }, null, 2));
' "$DEMO/synthetic-input.json"
svega agents compare --input "$DEMO/synthetic-input.json" --json
```

The numbers are invented and `ciUsd` is `null`, so `totalUsd` and `costPerSuccessUsd` are `null`.

For a real comparison, write this down before the first trial:

| Item | Rule |
| --- | --- |
| Future cases | Choose them before any run. Withhold them and their checks from builders, reviewers and policy authors. |
| Excluded | Development fixtures: `examples/`, repository test fixtures, synthetic inputs and the `vega-replay` cases. |
| Success | `accepted`, `heldOutPassed` and not `regressed` within `observationDays`. |
| Failure | Report `wrongAccepts` (accepted, then held-out failure or regression) and `wrongRejects`. |
| Intervention | Count every person's minutes in `humanMinutes`. |
| Cost | Include retries and failed trials. Leave unknown values `null`. |
| Promote `hardened` | A starting rule: no more wrong accepts or regressions than `legacy`, and known cost per success and human minutes within a limit you set in advance. |
| Stop | A starting rule: stop on a wrong accept that reaches trunk, a leaked key, a changed held-out case, or spend above your limit. |

The command computes summaries only. It does not decide promotion, and a few trials do not establish a general difference.

### Replay, tests and models

These run from a clone of this repository, not from the npm package.

```text
node scripts/vega-replay.mjs
```

[`scripts/vega-replay.mjs`](../../scripts/vega-replay.mjs) takes no arguments, works offline and needs the full Git history: a shallow clone reports `missing`. It checks that three earlier defects fail their later tests and that the fixes pass them. It is not a performance measure, and its cases cannot serve as held-out tests.

```text
npm run build
node --test dist/cli-verify-features.test.js dist/cli-watch-post-merge-recovery.test.js dist/cli-compare.test.js \
  dist/cli-architecture.test.js dist/cli-plan-waves.test.js dist/cli-mission-schedule.test.js dist/cli-economics.test.js
node bin/svega check-model --dir formal --all --verify-mutants
```

CLI tests are the `src/cli-*.test.ts` files. [`formal/manifest.json`](../../formal/manifest.json) lists each model's invariant, bound, positive witness test and covered files; `*.broken.qnt` files are variants that must produce a counterexample. A model explores a bounded abstraction. It does not prove the TypeScript, the filesystem, Git or GitHub behavior. `check-model` needs Quint and its verifier's Java runtime.
