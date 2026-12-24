# Check post-merge verdicts offline

Run `svega pr watch-post-merge` against six scenarios with a mock `gh`. The example makes no live GitHub calls and never reverts a commit.
It runs local code, so review the Vega source checkout first. This run does not sign or approve anything.

Use Node.js 22 or later, Git, and a POSIX shell. Keep Vega's cache outside all worktrees.
Set `SVEGA_CACHE_DIR` to an external directory if the default under `XDG_CACHE_HOME` or `~/.cache` is inside a worktree.
Run `npm ci` and then `npm run build` at the root of the checkout. The block below imports `dist/core/cache.js`, which the build creates. Run it from the same directory.

The `exercise` field in [verify.json](verify.json) contains the template placeholder `__WATCH_POST_MERGE_DRIVER_DIR__`.
This example runs [observe.mjs](observe.mjs) directly.

```sh
(
set -eu
export SVEGA_REPO_ROOT="$(pwd -P)"
export SVEGA_WORKDIR="$(node --input-type=module <<'JS'
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ensureDir, resolveCacheRoot } from './dist/core/cache.js';
const root = resolve(resolveCacheRoot());
await ensureDir(root);
process.stdout.write(await mkdtemp(join(root, 'watch-example-')));
JS
)"
test -n "$SVEGA_WORKDIR"
export TMPDIR="$SVEGA_WORKDIR"
export SVEGA_OBSERVED_JSON="$SVEGA_WORKDIR/observed.json"
export SVEGA_EVIDENCE_DIR="$SVEGA_WORKDIR/evidence"
node examples/watch-post-merge/observe.mjs
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const expected = read('examples/watch-post-merge/verify.json').drivers[0].envTemplate.SVEGA_EXPECTED_JSON;
const actual = read(process.env.SVEGA_OBSERVED_JSON);
assert.deepEqual(actual, JSON.parse(expected));
const log = read(join(process.env.SVEGA_EVIDENCE_DIR, 'watch-post-merge-scenarios.json'));
assert.deepEqual(Object.fromEntries(log.map(row => [row.id, row.observation])), actual.scenarios);
console.log(Object.keys(actual.scenarios).length, 'scenarios matched');
console.log(process.env.SVEGA_WORKDIR);
JS
)
```

Expect `6 scenarios matched` followed by a directory path. Open `observed.json` there for each exit code, verdict, and revert recommendation.
Inspect `evidence/watch-post-merge-scenarios.json` for the checks, CLI output, and mock `gh` calls.

| Check result | Verdict | Exit |
| --- | --- | --- |
| The expected `build` passes. | `healthy` | 0 |
| A passing `lint` cannot replace the missing `build`. | `pending` | 2 |
| The completed `build` has no conclusion (`null`). | `pending` | 2 |
| Vega cannot interpret the `unknown` conclusion for `build`. | `pending` | 2 |
| The required `build` fails. Vega suggests a revert. | `revert-recommended` | 1 |
| Only `publish` fails. Vega suggests investigating the release. | `investigate-release` | 1 |

These mock results cannot establish the identity of a CI check or prove eligibility for autonomous changes.
