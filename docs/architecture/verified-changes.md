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
