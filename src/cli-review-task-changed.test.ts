import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { commitAdmission, genericReview, rejectedFixture } from './cli-review-task.test.fixture.js';
import { defaultVerdictLedgerPath, loadVerdictLedger } from './core/verdict-ledger.js';
import { defaultWorkStorePath } from './core/work.js';

test('an unrelated PR keeps generic semantics and a changed linked head can be positive without a gate-stage match', async (t) => {
  const { fx, env, worktree } = await rejectedFixture(t, 42);
  const workPath = defaultWorkStorePath(fx.stateDir());
  const workBefore = readFileSync(workPath);

  const unrelated = await fx.run(genericReview('99', 'independent PR review'), { env, cwd: worktree });
  assert.equal(unrelated.code, 0, `${unrelated.stdout}\n${unrelated.stderr}`);

  const changedHead = commitAdmission(fx, worktree, 'admitted');
  const positive = await fx.run(genericReview('#42', 'changed content verified'), { env, cwd: worktree });
  assert.equal(positive.code, 0, `${positive.stdout}\n${positive.stderr}`);
  assert.deepEqual(readFileSync(workPath), workBefore);

  const ledger = await loadVerdictLedger(defaultVerdictLedgerPath({ evidenceDir: fx.stateDir() }));
  assert.equal(ledger.find((entry) => entry.prRef === '42')?.decision, 'pass');
  assert.equal(ledger.find((entry) => entry.prRef === '42')?.headSha, changedHead);
  assert.equal(ledger.find((entry) => entry.prRef === '99')?.decision, 'pass');
});
