import assert from 'node:assert/strict';
import test from 'node:test';
import { PR, REFUSAL, reviewedTask } from './cli-pr-task-exception.test.fixture.js';

test('pr landing commands refuse a verdict carrying an exception before any GitHub call', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x?: number): number => x!;\n');
  assert.ok(s.record.exception);
  const commands: readonly (readonly string[])[] = [
    ['pr', 'check-merge', '--pr', PR],
    ['pr', 'check-merge', '--pr', `#${PR}`, '--stacked'],
    ['pr', 'check-merge', '--pr', PR, '--mode', 'stack', '--json'],
    ['pr', 'merge', '--pr', PR],
    ['pr', 'merge', '--pr', PR, '--dry-run'],
    ['pr', 'merge', '--pr', PR, '--auto-merge'],
    ['pr', 'merge', '--pr', PR, '--merge-queue'],
  ];
  for (const command of commands) {
    s.reset();
    const result = await s.cli(command);
    assert.equal(result.code, 1, `${command.join(' ')}\n${result.stderr}${result.stdout}`);
    assert.match(result.stderr, REFUSAL, command.join(' '));
    assert.equal(result.stdout, '', command.join(' '));
    assert.deepEqual(s.calls(), [], command.join(' '));
  }
});
