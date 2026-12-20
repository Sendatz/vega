import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './cli-fix-feedback.test.fixture.js';

test('run-checks failure without line findings prints only the failure and next line', async (t) => {
  const { run, commitTaskChange } = fixture(t);
  assert.equal((await run('task', 'add', 'Fix value', '--bug', '--owner', 'implementer')).code, 0);
  assert.equal((await run('task', 'reproduce', 'task-1', '--', process.execPath, '-e', 'process.exit(1)')).code, 0);
  commitTaskChange('export const value = 2;\n');

  const text = await run('task', 'run-checks', 'task-1');
  assert.equal(text.code, 1, `${text.stdout}\n${text.stderr}`);
  assert.equal(text.stdout.trimEnd(), [
    'Checks failed for task-1  Fix value: repro: exited 1 (expected 0)',
    'next: fix repro: exited 1 (expected 0), then run svega task run-checks task-1',
  ].join('\n'));

  const json = await run('task', 'run-checks', 'task-1', '--json');
  const report = JSON.parse(json.stdout);
  assert.deepEqual(Object.keys(report), ['item', 'outcome', 'next']);
  assert.equal(report.outcome.reason, 'repro: exited 1 (expected 0)');
});
