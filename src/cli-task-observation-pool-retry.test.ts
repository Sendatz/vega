import assert from 'node:assert/strict';
import test from 'node:test';
import { githubExecutor, makeMergedObsPoolFixture } from './cli-task-observation-pool.test.fixture.js';

test('task next releases the remote state hold when a failed grouped observation succeeds on retry', async (t) => {
  const fx = await makeMergedObsPoolFixture(t);
  const observe = async (behavior: 'fail' | 'batch') => {
    const requests: (readonly string[])[] = [];
    const workExecutor = githubExecutor(fx, behavior, (branches) => requests.push(branches));
    const next = await fx.run(['task', 'next', '--json'], { workExecutor });
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(requests, [['svega/task-1', 'svega/task-2']]);
    const actions = JSON.parse(next.stdout) as readonly { readonly id: string; readonly stage: string; readonly actor: string; readonly action: string; readonly command?: string }[];
    const created = actions.find(({ id }) => id === 'task-2');
    assert.equal(created?.stage, 'created');
    assert.equal(created?.actor, 'owner');
    return actions.find(({ id }) => id === 'task-1');
  };

  const held = await observe('fail');
  assert.equal(held?.stage, 'review-passed');
  assert.equal(held?.actor, 'none');
  assert.equal(held?.command, undefined);
  assert.match(held?.action ?? '', /unavailable.*retry/i);

  const retried = await observe('batch');
  assert.equal(retried?.stage, 'review-passed');
  assert.equal(retried?.actor, 'owner');
  assert.equal(retried?.action, 'open a pull request for svega/task-1');
  assert.equal(retried?.command, 'gh pr create --head svega/task-1');
});
