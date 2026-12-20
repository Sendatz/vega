import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { standalone } from './cli-preapprove-rule-change.test.fixture.js';

test('a failing review never needs approval, and approval needs a clean tree and a real gate loosening', async (t) => {
  const { fx, run, approve, ledger, baseSha, commitFile } = standalone(t);
  const failed = await run([
    'pr', 'record-review', '--pr', '42', '--owner', 'builder', '--verifier', 'reviewer', '--decision', 'fail',
    '--summary', 'Unsafe', '--evidence', 'ran tests', '--base', baseSha, '--json',
  ]);
  assert.equal(failed.code, 0, failed.stderr);
  assert.equal((await ledger()).length, 1);

  writeFileSync(join(fx.repo, 'scratch.txt'), 'dirty\n');
  const dirty = await approve('44', 'root');
  assert.equal(dirty.code, 1, dirty.stdout);
  assert.match(dirty.stderr, /uncommitted|untracked/i);
  fx.git(fx.repo, 'clean', '-fdq');

  const head = fx.git(fx.repo, 'rev-parse', 'HEAD');
  commitFile('plain.txt', 'no loosening\n');
  const plain = await run([
    'pr', 'approve-rule-change', '--current', '--pr', '45', '--owner', 'builder', '--by', 'root', '--reason', 'r',
    '--proof', 'p', '--base', head, '--json',
  ]);
  assert.equal(plain.code, 1, plain.stdout);
  assert.match(plain.stderr, /No gate loosening/);
});
