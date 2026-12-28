import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { readPending, standalone } from './cli-preapprove-rule-change.test.fixture.js';
import { tryExecFixtureGitSync } from './core/git-replay.test.fixture.js';

test('unsigned mode: approval writes no verdict, the pass keeps its metrics, and edits or other PRs cannot reuse it', async (t) => {
  const { fx, json, run, approve, review, ledger, pendingPath, baseSha, commitFile } = standalone(t);
  const blocked = await review('42');
  assert.equal(blocked.code, 1, blocked.stdout);
  assert.match(blocked.stderr, /countersign/i);

  const selfSigned = await approve('42', 'builder');
  assert.match(selfSigned.stderr, /other than the author/i);
  const noOwner = await run([
    'pr', 'approve-rule-change', '--current', '--pr', '42', '--by', 'root', '--reason', 'r', '--proof', 'p', '--base', baseSha,
  ]);
  assert.equal(noOwner.code, 1);
  assert.match(noOwner.stderr, /--owner is required/);
  assert.equal(existsSync(pendingPath), false);

  const approved = await approve('42', 'root');
  assert.equal(approved.code, 0, approved.stderr);
  assert.deepEqual(await json(['pr', 'list-reviews']), []);
  assert.deepEqual(await ledger(), []);
  const check = ['pr', 'check-review', '--pr', '42', '--base', baseSha];
  assert.partialDeepStrictEqual(await json(check, 1), { valid: false });

  const otherPr = await review('43');
  assert.equal(otherPr.code, 1, otherPr.stdout);
  assert.deepEqual(await ledger(), []);

  const asApprover = await review('42', 'root');
  assert.equal(asApprover.code, 1, asApprover.stdout);
  assert.match(asApprover.stderr, /approver must differ from the reviewer/i);
  assert.deepEqual(await ledger(), []);

  commitFile('extra.test.js', "import test from 'node:test';\ntest('changed', () => {});\n");
  commitFile('app.js', 'export const x = 2;\n');
  const edited = await review('42');
  assert.equal(edited.code, 1, edited.stdout);
  assert.deepEqual(await ledger(), []);
  fx.git(fx.repo, 'rm', '-q', 'extra.test.js');
  fx.git(fx.repo, 'commit', '-qm', 'Remove extra test');
  assert.equal((await approve('42', 'root')).code, 0);

  const passed = await review('42', 'reviewer', '--model', 'review-model', '--cost', '0.25', '--attempts', '1', '--duration-ms', '450');
  assert.equal(passed.code, 0, passed.stderr);
  assert.partialDeepStrictEqual(JSON.parse(passed.stdout), {
    decision: 'pass', liveEvidence: ['ran tests'],
    metrics: { model: 'review-model', attempts: 1, durationMs: 450, estimatedCostUsd: 0.25 },
    countersign: { signedBy: 'root' },
  });
  assert.deepEqual(readPending(pendingPath).approvals, []);
  assert.partialDeepStrictEqual(await json(check), { valid: true });

  fx.git(fx.repo, 'switch', '-q', 'main');
  writeFileSync(join(fx.repo, 'unrelated.txt'), 'trunk\n');
  fx.git(fx.repo, 'add', '--', 'unrelated.txt');
  fx.git(fx.repo, 'commit', '-qm', 'Move trunk');
  fx.git(fx.repo, 'switch', '-q', 'topic');
  assert.equal(tryExecFixtureGitSync(fx.repo, ['rebase', 'main'], fx.env), '');
  assert.partialDeepStrictEqual(await json(['pr', 'check-review', '--pr', '42']), { valid: true, carriedByPatchId: true });
  assert.equal(fx.git(fx.repo, 'status', '--porcelain'), '');
});
