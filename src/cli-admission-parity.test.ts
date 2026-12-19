import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { reviewed } from './cli-admission.test.fixture.js';

const pr = ['pr', 'merge', '--pr', '#42', '--risk-auto'];
const land = ['land', 'merge', '--pr', '42', '--mode', 'full', '--merge-queue'];
const task = ['task', 'check-merge', 'task-1', '--risk-auto'];
const work = ['work', 'land', 'task-1', '--merge', '--auto-merge'];

test('PR and task aliases require signed evidence and a canonical event even for previews, stacks and dry runs', async (t) => {
  const s = await reviewed(t);
  await s.refused([...pr, '--dry-run']);
  await s.refused(land);
  for (const command of [['pr', 'check-merge', '--pr', '42'], ['land', 'check-merge', '--pr', '#42'],
    ['task', 'check-merge', 'task-1'], ['work', 'check-merge', 'task-1']]) {
    for (const flag of ['--risk-auto', '--merge-queue', '--auto-merge']) await s.refused([...command, flag]);
  }
  await s.refused([...work, '--dry-run']);
  const text = await s.run(task);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /next: .*record-review.*verify-features/u);
  assert.doesNotMatch(text.stdout, /svega task merge/u);
  const receipt = await s.issue();
  for (const action of ['check-merge', 'merge']) {
    const malformed = await s.run(['pr', action, '--pr', '##42', '--risk-auto']);
    assert.equal(malformed.code, 1);
    assert.match(malformed.stderr, /--pr must be an integer/u);
  }
  await s.refused(['land', 'check-merge', '--pr', '#42', '--risk-auto'], { SVEGA_PR_NUMBER: '#42' });
  await s.refused(pr, { SVEGA_PR_NUMBER: undefined });
  await s.refused(work, { SVEGA_PR_NUMBER: '43' });
  await s.refused(task, { SVEGA_PR_HEAD_SHA: undefined });
  await s.refused(pr, { SVEGA_PR_HEAD_SHA: s.trunk });
  await s.refused(land, { SVEGA_MERGE_GROUP_SHA: s.trunk });
  await s.refused(work, { SVEGA_MERGE_GROUP_BASE_SHA: s.head });
  await s.refused([...pr, '--stacked']);
  await s.refused([...work, '--mode', 'stack']);
  await s.refused(pr, { SVEGA_AUDIT_PERCENT: '1' });
  const valid = readFileSync(receipt);
  writeFileSync(receipt, '{}');
  await s.refused(['task', 'land', 'task-1', '--merge', '--risk-auto']);
  writeFileSync(receipt, valid);
  await s.landed(pr, false);
  await s.landed(land, true);
  await s.landed(work, true);
  assert.equal(s.driverRuns(), 1);
});
