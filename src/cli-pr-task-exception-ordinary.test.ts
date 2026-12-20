import assert from 'node:assert/strict';
import test from 'node:test';
import { PR, reviewedTask } from './cli-pr-task-exception.test.fixture.js';

test('generic and legacy landing keep accepting an ordinary review', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x: number): number => x;\n');
  assert.equal(s.record.exception, undefined);
  for (const command of [['pr', 'check-merge'], ['pr', 'merge'], ['land', 'check'], ['land', 'merge', '--mode', 'full']]) {
    s.reset();
    const result = await s.cli([...command, '--pr', PR]);
    assert.equal(result.code, 0, `${command.join(' ')}\n${result.stderr}${result.stdout}`);
    assert.equal(s.calls().includes('pr merge'), command.includes('merge'), command.join(' '));
    s.reset();
  }
});
