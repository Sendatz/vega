import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { keepTest, offlineEnv, readPending } from './cli-preapprove-rule-change.test.fixture.js';
import { defaultVerdictLedgerPath, loadVerdictLedger, pendingRuleApprovalsPath } from './core/verdict-ledger.js';
import { makeFixture } from './work-cli-git.test.fixture.js';

test('linked task: fresh content invalidates stale rule-change approval and passes once re-approved', async (t) => {
  const fx = makeFixture(t, {
    'app.mjs': 'export const value = () => 2;\n',
    'keep.test.mjs': keepTest,
    'obsolete.test.mjs': "import test from 'node:test'; test('legacy', () => {});\n",
  });
  const env = offlineEnv(fx);
  const run = (args: readonly string[]) => fx.run(args, { env });
  const added = await run(['task', 'add', 'Remove obsolete test', '--change', '--owner', 'builder', '--json']);
  assert.equal(added.code, 0, added.stderr);
  const worktree = (JSON.parse(added.stdout) as { item: { binding: { worktreeRoot: string } } }).item.binding.worktreeRoot;
  const repro = await run(['task', 'reproduce', 'task-1', '--accept-passing-base', '--',
    process.execPath, '--test', '--test-reporter=tap', 'keep.test.mjs']);
  assert.equal(repro.code, 0, repro.stderr);
  fx.git(worktree, 'rm', '-q', 'obsolete.test.mjs');
  fx.git(worktree, 'commit', '-qm', 'Remove obsolete test');
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);

  const approve = (...extra: string[]) => run([
    'pr', 'approve-rule-change', '--current', '--pr', 'work:task-1', '--by', 'root', '--reason', 'Legacy', '--proof', 'review/1',
    '--json', ...extra,
  ]);
  const record = (decision: string) => run([
    'task', 'record-review', 'task-1', `--${decision}`, '--by', 'reviewer', '--evidence', 'verified keep.test.mjs', '--json',
  ]);
  const pendingPath = pendingRuleApprovalsPath(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  const ledgerPath = defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() });
  const ledger = () => loadVerdictLedger(ledgerPath);

  assert.equal((await approve('--owner', 'builder')).code, 0);

  writeFileSync(join(worktree, 'app.mjs'), 'export const value = () => 2;\nexport const fresh = true;\n');
  fx.git(worktree, 'add', '-A');
  fx.git(worktree, 'commit', '-qm', 'Fresh content');
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);
  const stale = await record('pass');
  assert.equal(stale.code, 1, stale.stdout);
  assert.deepEqual(await ledger(), []);

  assert.equal((await approve()).code, 0);
  const passed = await record('pass');
  assert.equal(passed.code, 0, passed.stderr);
  assert.equal((JSON.parse(passed.stdout) as { item: { stage: string } }).item.stage, 'review-passed');
  assert.deepEqual(readPending(pendingPath).approvals, []);
  assert.equal((await ledger()).length, 1);
});
