# Verified changes: from trusted evidence to a merge decision

This guide takes one feature from a trusted driver to a `shadow` or `enforce` decision. It describes the current `main` branch. An installed `svega` supports it only if `svega pr --help` lists `verify-features`; otherwise run `node <checkout>/bin/svega`.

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

Only mapped driver evidence counts toward `check-features`.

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

The following block builds a disposable fixture under a new temporary directory. It registers and trusts a rule set only inside that directory's `XDG_CONFIG_HOME`. It makes no GitHub call. Run it with `bash`.

```sh
set -euo pipefail
export PATH="$(dirname "$(node -p process.execPath)"):$PATH"
export DEMO="$(mktemp -d)"
git clone -q "${VEGA_SOURCE:-https://github.com/Sendatz/vega.git}" "$DEMO/trusted"
npm ci --prefix "$DEMO/trusted" --silent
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

svega pr record-review --pr 1 --owner author --verifier reviewer-bot --decision pass \
  --summary 'fixture review' --evidence 'read the two-line diff'
svega pr verify-features --pr 1 --by reviewer-bot --trunk fixture-trunk --json
svega pr check-features --pr 1 --mode shadow --trunk fixture-trunk --json
svega pr check-features --pr 1 --mode enforce --trunk fixture-trunk
svega pr check-merge --pr 1 --risk-auto --trunk fixture-trunk
```

`--pr 1` is a label in the local records; these commands do not look it up on GitHub. The last command prints `Automation: eligible`.

### What authorizes the decision

| Input | Meaning |
| --- | --- |
| `pack register --trust` | Approves the rule source and pins the checksum of `svega-pack.json`. An untrusted driver is not run. |
| `record-review` | The independent review of this head. `--owner` and `--verifier` must differ. |
| `SVEGA_AUTHORIZED_VERIFIERS` | Comma-separated verifier names. `verify-features --by` must be the recorded verifier. |
| `SVEGA_VERIFIER_SIGNING_KEY` | HMAC key that signs the evidence. Any process that can verify with it can also sign. |
| `SVEGA_UNATTENDED_FEATURES` | Opt-in list of feature ids that may be handled unattended. |
| `SVEGA_AUDIT_PERCENT` | 0 to 100. The share of otherwise eligible candidates sent to a person. |

The names are compared as text. They do not authenticate the caller.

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

A driver's `start` command must stay in the foreground, inside the process group Vega assigns to it. Direct detachment is not supported; Vega blocks `setsid`, `nohup`, `--detach` and `--daemon` in `start`. A trusted wrapper that daemonizes by itself escapes this check and needs isolation from your deployment. Drivers must not prompt for input or write to production.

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

| Role | Runs | Needs |
| --- | --- | --- |
| Author | Writes the change | No key, no write access to policy or state |
| Reviewer | `pr record-review` | Verifier name and key |
| Verification job | `pr verify-features` | Key, trusted policy and driver; it executes the candidate |
| Gate job | `pr check-features`, `pr check-merge` | The same key, names, opt-in list and audit percent |
| Operator | Registers policy, `pr resolve-hold` | A name in `SVEGA_AUTHORIZED_ROOTS` |

### Script

`PR_NUMBER`, `PR_HEAD_SHA`, `TRUNK_REF` (for example `origin/main`), `VERIFIER_ID` and `VEGA_ENFORCE` are names this script chooses; set them from your CI event. The `SVEGA_*` and `XDG_CONFIG_HOME` variables are read by `svega`. `git fetch` updates local refs. Nothing in the script writes to a remote.

```bash
#!/usr/bin/env bash
set -euo pipefail
: "${PR_NUMBER:?}" "${PR_HEAD_SHA:?}" "${TRUNK_REF:?}" "${VERIFIER_ID:?}"
: "${SVEGA_CACHE_DIR:?}" "${XDG_CONFIG_HOME:?}"
: "${SVEGA_AUTHORIZED_VERIFIERS:?}" "${SVEGA_VERIFIER_SIGNING_KEY:?}"
: "${SVEGA_UNATTENDED_FEATURES:?}" "${SVEGA_AUDIT_PERCENT:?}"
export PATH="$(dirname "$(node -p process.execPath)"):$PATH"

git fetch --quiet --no-tags origin
trunk="$(git rev-parse --verify "${TRUNK_REF}^{commit}")"
test -z "$(git status --porcelain --untracked-files=all)"
git checkout --quiet --detach "$PR_HEAD_SHA"

svega pr check-review --pr "$PR_NUMBER" --head "$PR_HEAD_SHA"
svega pr verify-features --pr "$PR_NUMBER" --by "$VERIFIER_ID" --trunk "$trunk" --json
svega pr check-features --pr "$PR_NUMBER" --mode shadow --trunk "$trunk" --json
if [ "${VEGA_ENFORCE:-0}" = 1 ]; then
  svega pr check-features --pr "$PR_NUMBER" --mode enforce --trunk "$trunk"
  svega pr check-merge --pr "$PR_NUMBER" --risk-auto --trunk "$trunk"
fi
```

Start with `VEGA_ENFORCE=0`. `shadow` prints the decision and exits 0 even when the candidate is not eligible, so read `eligible` and `reasons` in its JSON. `enforce` exits 1 when the candidate is not eligible. Once enforcing, require the job that runs this same `enforce` command, and run it again whenever the PR head or trunk changes.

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

Evidence names the head, base, trunk commit, merged candidate tree and a digest of the policy, opt-in list, audit percent and verifier list. A change to any of them needs new evidence: run `verify-features` again. A new head also needs a new review.

| Failure | Action |
| --- | --- |
| `The review is not current` | Get a new independent review of the head. |
| `Observed JSON does not match` | Fix the change, or change the policy through its own review if the expectation is wrong. |
| `Stored evidence is missing`, `Receipt trunkSha differs` | Run `verify-features` for the current head and trunk. |
| `Merge conflict between trunk` | Update the branch, then review and verify again. |
| Any other reason | Treat the PR as manual. Do not edit stored evidence. |

`check-merge` reads local commits. It does not ask GitHub for the current head or trunk, and trunk can move after it passes. Use your host's merge restrictions for that; Vega does not configure branch protection, make a server-side merge queue atomic or isolate jobs.

Where a merge queue builds a merge-group commit, verify and enforce against the group's base commit, then require the candidate tree to equal the group's tree:

```bash
tree="$(svega pr check-features --pr "$PR_NUMBER" --mode enforce --trunk "$MERGE_GROUP_BASE_SHA" --json |
  node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).candidateTreeSha')"
test "$tree" = "$(git rev-parse "${MERGE_GROUP_SHA}^{tree}")"
```

`MERGE_GROUP_BASE_SHA` and `MERGE_GROUP_SHA` come from your CI event. A group that combines several pull requests does not match this comparison; handle it manually.

### Other command names and the manual path

| Command | Behavior |
| --- | --- |
| `svega pr check-merge --pr <n> --risk-auto` | Review, trunk impact, evidence, risk and holds. `--auto-merge` and `--merge-queue` apply the same conditions. |
| `svega pr check-merge --pr <n>` | Review and trunk impact only. It reads no feature evidence and no holds. Use it when a person decides the merge. |
| `svega task check-merge <id> --risk-auto` | The same conditions for a tracked task; it looks the PR up with `gh`. |
| `svega land check`, `svega verdict` | Older names. `svega land merge` defaults to `--mode stack`; `svega pr merge` does not. |

`pr merge` and `task merge` write to GitHub. The script above does not call them.
