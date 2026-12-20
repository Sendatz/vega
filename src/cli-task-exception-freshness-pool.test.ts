import assert from 'node:assert/strict';
import test from 'node:test';
import { checkedTask, REASON } from './cli-task-exception-freshness.test.fixture.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkObservation } from './types.js';

test('demotes only the stale exception task when open tasks are observed in one pool', async (t) => {
  const s = await checkedTask(t, true);
  assert.equal((await s.run(['task', 'add', 'Other change', '--change', '--owner', 'ana'])).code, 0);
  const before = (await loadWorkStore(defaultWorkStorePath(s.fx.stateDir()))).items;
  const env = { ...s.env, SVEGA_AUTHORIZED_ROOTS: 'another-root' };

  const status = await s.run(['task', 'status', '--json'], env);
  assert.equal(status.code, 0, status.stderr);
  const { observed } = JSON.parse(status.stdout) as { readonly observed: Readonly<Record<string, WorkObservation>> };
  assert.equal(observed['task-1']?.exceptionUnconfirmed, true);
  assert.equal(observed['task-1']?.worktreeExists, true);
  assert.equal(observed['task-1']?.clean, true);
  assert.equal(observed['task-1']?.branchHeadSha, s.fx.git(s.fx.repo, 'rev-parse', before[0]?.binding.branch ?? ''));
  assert.equal(observed['task-2']?.worktreeExists, true);
  assert.equal(observed['task-2']?.exceptionUnconfirmed, undefined);

  const next = await s.run(['task', 'next'], env);
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stdout, /run-checks task-1/u);
  assert.doesNotMatch(next.stdout, /record-review/u);
  assert.match(next.stdout, /task-2/u);

  const after = (await loadWorkStore(defaultWorkStorePath(s.fx.stateDir()))).items;
  assert.equal(after[0]?.stage, 'in-progress');
  assert.match(after[0]?.history.at(-1)?.note ?? '', REASON);
  assert.deepEqual(after[1], before[1]);
});
