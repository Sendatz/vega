import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { keepTest, offlineEnv } from './cli-preapprove-rule-change.test.fixture.js';
import { defaultVerdictLedgerPath, pendingRuleApprovalsPath } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';
import { makeFixture } from './work-cli-git.test.fixture.js';

test('linked task: owner comes from the task and a rejected change stays rejected after approval', async (t) => {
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

  const wrongOwner = await approve('--owner', 'someone-else');
  assert.equal(wrongOwner.code, 1, wrongOwner.stdout);
  assert.match(wrongOwner.stderr, /--owner does not match/);
  assert.equal(existsSync(pendingPath), false);
  const selfSigned = await run([
    'pr', 'approve-rule-change', '--current', '--pr', 'work:task-1', '--by', 'builder', '--reason', 'r', '--proof', 'p',
  ]);
  assert.match(selfSigned.stderr, /other than the author/i);

  const blocked = await record('pass');
  assert.equal(blocked.code, 1, blocked.stdout);
  assert.match(blocked.stderr, /countersign|approve-rule-change/i);

  const failed = await record('fail');
  assert.equal(failed.code, 0, failed.stderr);
  const approved = await approve('--owner', 'builder');
  assert.equal(approved.code, 0, approved.stderr);
  assert.equal((await run(['task', 'run-checks', 'task-1'])).code, 0);
  const storeBefore = readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8');
  const ledgerBefore = readFileSync(ledgerPath, 'utf8');
  const pendingBefore = readFileSync(pendingPath, 'utf8');
  const repeated = await record('pass');
  assert.equal(repeated.code, 1, repeated.stdout);
  assert.match(repeated.stderr, /This change was already rejected/);
  assert.equal(readFileSync(defaultWorkStorePath(fx.stateDir()), 'utf8'), storeBefore);
  assert.equal(readFileSync(ledgerPath, 'utf8'), ledgerBefore);
  assert.equal(readFileSync(pendingPath, 'utf8'), pendingBefore);
});
