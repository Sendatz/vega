# Paired fixed tests

Use a source build that includes paired tests. The 0.6.0 release predates this feature, and a later source build can still display 0.6.0. Run `svega help task` and look for both `--existing-test` and `--requirement-test` before you start.

One planned change can register an existing behavior and a new requirement together. This example assumes the base commit has a `settings.json` containing `{"pageSize": 20, "categoryFilter": false}`.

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
- **Report** — Use flat `node:test` cases. Give each case a distinct title across both files. Avoid `#`, backslashes, control characters and leading or trailing whitespace. Vega needs the complete TAP report. Nested, skipped, or TODO cases, direct output, and errors other than assertion failures block the run.
- **Results** — Registration returns the pair in `run.fixedTests` and `item.repro.fixedTests`. Passing checks return it in `item.gate.fixedTests`. `failedFixedTests` appears only when both reports are complete, their cases match the base run, and an assertion failed. Read `item.lastGate.failing` for all recorded causes on a failed check. A branch or commit change during the check invalidates the observation.
- **Recheck** — Both files must have the same bytes and case names, and every case must pass. After a failure, fix and commit the change, then repeat `run-checks`. All normal checks still apply.
- **Limits** — A pass covers only these cases. It does not prove general coverage or protect against hostile code.
- **Split** — A task held for a split cannot pass its pair to child tasks. Commit its current work. If you replan, run `svega task stop task-2 --reason user-requested-stop --note "replanned"`, then create separate tasks, each with its own tests.
