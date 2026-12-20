import assert from 'node:assert/strict';
import test from 'node:test';
import { fastUpdatedAndReviewed, reviewedTask } from './cli-landing-base.test.fixture.js';

test('a follow-up commit after rebase of newer trunk is gated, reviewed and landed against the trunk merge base', async (t) => {
  const task = await reviewedTask(t);
  const { t1, head, checks } = await fastUpdatedAndReviewed(task, 'rebase');
  assert.match(checks.stdout, new RegExp(`Base: ${t1}`));
  assert.ok(checks.stdout.includes(`\x60git diff ${t1}...${head}\x60`), checks.stdout);

  const landed = await task.checkMerge();
  assert.equal(landed.code, 0, `${landed.stdout}\n${landed.stderr}`);
  assert.match(landed.stdout, /^Trunk impact: merge$/m);
  assert.match(landed.stdout, /^- Verdict matches the current head\.$/m);

  const record = task.verdicts().at(-1);
  assert.ok(record);
  assert.equal(record.baseSha, t1);
  assert.equal(record.headSha, head);
});
