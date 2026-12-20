import assert from 'node:assert/strict';
import test from 'node:test';
import { finding, fixture, suppressed } from './cli-fix-feedback.test.fixture.js';

test('run-checks failure with line findings adds fix feedback between the failure summary and next line', async (t) => {
  const { run, commitTaskChange } = fixture(t);
  assert.equal((await run('task', 'add', 'Change value', '--change', '--owner', 'implementer')).code, 0);
  commitTaskChange(suppressed);

  const text = await run('task', 'run-checks', 'task-1');
  assert.equal(text.code, 1, `${text.stdout}\n${text.stderr}`);
  assert.equal(text.stdout.trimEnd(), [
    'Checks failed for task-1  Change value: suppression: 1 blocking findings',
    'Fix 1 finding:',
    'value.js',
    `  1 [suppression ${finding.ruleId}] ${finding.message} Hint: ${finding.fixHint}`,
    'next: fix suppression: 1 blocking findings, then run svega task run-checks task-1',
  ].join('\n'));

  const json = await run('task', 'run-checks', 'task-1', '--json');
  assert.equal(json.code, 1, `${json.stdout}\n${json.stderr}`);
  const report = JSON.parse(json.stdout);
  assert.deepEqual(report.fixFeedback.files, [{ file: 'value.js', findings: [finding] }]);
  assert.equal(report.fixFeedback.totalFindings, 1);
  assert.deepEqual(report.outcome.failure.failing, ['suppression: 1 blocking findings']);
  assert.equal(report.next, 'fix suppression: 1 blocking findings, then run svega task run-checks task-1');
});
