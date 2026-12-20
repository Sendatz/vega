import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, suppressed } from './cli-fix-feedback.test.fixture.js';

test('run-checks failure with line findings keeps the repro failure', async (t) => {
  const { run, commitTaskChange } = fixture(t);
  assert.equal((await run('task', 'add', 'Fix value', '--bug', '--owner', 'implementer')).code, 0);
  assert.equal((await run('task', 'reproduce', 'task-1', '--', process.execPath, '-e', 'process.exit(1)')).code, 0);
  commitTaskChange(suppressed);

  const result = await run('task', 'run-checks', 'task-1');
  assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
  const lines = result.stdout.trimEnd().split('\n');
  assert.equal(lines[0], 'Checks failed for task-1  Fix value: suppression: 1 blocking findings; repro: exited 1 (expected 0)');
  assert.equal(lines[1], 'Fix 1 finding:');
  assert.equal(
    lines.at(-1),
    'next: fix suppression: 1 blocking findings, repro: exited 1 (expected 0), then run svega task run-checks task-1',
  );
});
