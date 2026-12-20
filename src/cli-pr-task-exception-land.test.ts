import assert from 'node:assert/strict';
import test from 'node:test';
import { PR, REFUSAL, reviewedTask } from './cli-pr-task-exception.test.fixture.js';

test('legacy land commands refuse a verdict carrying an exception before any GitHub call', async (t) => {
  const s = await reviewedTask(t, 'export const read = (x?: number): number => x!;\n');
  assert.ok(s.record.exception);
  const commands: readonly (readonly string[])[] = [
    ['land', 'check', '--pr', PR],
    ['land', 'check-merge', '--pr', PR, '--mode', 'stack'],
    ['land', 'merge', '--pr', PR],
    ['land', 'merge', '--pr', PR, '--mode', 'full'],
    ['land', 'merge', '--pr', PR, '--mode', 'stack'],
    ['land', 'merge', '--pr', PR, '--mode', 'full', '--auto-merge'],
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
