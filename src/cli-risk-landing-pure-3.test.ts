import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewedTask, testSource, writeFiles } from './cli-risk-landing.test.fixture.js';

test('protected paths match like the write guard and block --risk-auto', async (t) => {
  const rule = { reason: 'Secrets need review.', enforce: 'default', suggestedCommand: 'ask a maintainer' };
  const overlay = JSON.stringify({
    guard: { protectedPaths: [{ ...rule, id: 'env', pattern: '.env' }, { ...rule, id: 'secrets', pattern: 'secrets/' }] },
  });
  const task = await reviewedTask(t, { '.svega.json': overlay }, (worktree) => {
    writeFiles(worktree, { 'config/.env': 'MODE=test\n', 'secrets/key.txt': 'placeholder\n', 'search.test.js': testSource });
  });
  const expected = { tier: 'high', decision: 'human-review', reasons: ['protected paths changed: config/.env, secrets/key.txt'] };

  const preview = await task.run('task', 'check-merge', 'task-1', '--risk-auto', '--json');
  assert.equal(preview.code, 1, `${preview.stdout}\n${preview.stderr}`);
  assert.deepEqual(JSON.parse(preview.stdout).risk, expected);

  const blocked = await task.run('task', 'merge', 'task-1', '--risk-auto', '--json');
  assert.equal(blocked.code, 1, `${blocked.stdout}\n${blocked.stderr}`);
  const report = JSON.parse(blocked.stdout);
  assert.equal(report.result.status, 'blocked');
  for (const flag of ['--auto-merge', '--merge-queue', '--risk-auto']) {
    for (const command of [['pr', 'merge', '--pr', '42'], ['work', 'land', 'task-1', '--merge']]) {
      const result = await task.invoke(...command, flag, '--json');
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).risk, expected);
      assert.match(JSON.parse(result.stdout).result.reason, /Risk policy \(high\/human-review\)/);
    }
  }
  assert.deepEqual(report.risk, expected);
  assert.deepEqual(task.ghCalls().filter((call) => call !== 'pr view'), []);
});
