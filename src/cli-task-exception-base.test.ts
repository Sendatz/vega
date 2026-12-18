import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import type { WorkItem } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const PASSED_WITH_EXCEPTION = /Checks passed with an exception/;
const UNPROVABLE_BASE = /effective base of task-1 against refs\/heads\/main is missing, unprovable or no longer the checked base/u;
const ASSERTION = [
  "if (process.env.PARK_MAIN) require('node:child_process').execFileSync('git', ['branch', '-m', 'main', 'parked']);",
  "require('node:assert').strictEqual(require('./calc.cjs')(), 1)",
].join(' ');

async function approvedTask(t: TestContext) {
  const fx = makeFixture(t, {
    'package.json': `${JSON.stringify({ name: 'nest-app', private: true, dependencies: { '@nestjs/core': '11.0.0' } })}\n`,
    'calc.cjs': 'module.exports = () => 0;\n',
  });
  const env: NodeJS.ProcessEnv = { ...fx.env, SVEGA_ROOT_SIGNING_KEY: 'synthetic-root-key', SVEGA_AUTHORIZED_ROOTS: 'reviewer-root' };
  const task = (args: readonly string[], childEnv: NodeJS.ProcessEnv = env) => fx.run(['task', ...args], { env: childEnv });
  const stored = async (): Promise<WorkItem> => {
    const [item] = (await loadWorkStore(defaultWorkStorePath(fx.stateDir()))).items;
    assert.ok(item);
    return item;
  };

  const added = await task(['add', 'Fix calc', '--bug', '--expected-result', 'calc returns 1', '--owner', 'ana']);
  assert.equal(added.code, 0, added.stderr);
  const worktree = (await stored()).binding.worktreeRoot;
  const red = await task(['reproduce', 'task-1', '--', process.execPath, '-e', ASSERTION]);
  assert.equal(red.code, 0, red.stderr + red.stdout);
  writeFileSync(join(worktree, 'calc.cjs'), 'module.exports = () => 1;\n');
  writeFileSync(join(worktree, 'read.ts'), 'export const read = (x?: number): number => x!;\n');
  fx.git(worktree, 'add', 'calc.cjs', 'read.ts');
  fx.git(worktree, 'commit', '-m', 'fix calc');

  const failed = await task(['run-checks', 'task-1', '--json']);
  assert.equal(failed.code, 1, failed.stderr + failed.stdout);
  const { exceptionTargetId } = JSON.parse(failed.stdout) as { exceptionTargetId?: string };
  assert.ok(exceptionTargetId, failed.stdout);
  const approved = await task([
    'approve-exception', 'task-1', '--finding', exceptionTargetId, '--by', 'reviewer-root', '--reason', 'Narrowed upstream.',
    '--proof', 'synthetic proof', '--expires-at', '2099-01-01T00:00:00Z',
  ]);
  assert.equal(approved.code, 0, approved.stderr);
  return { fx, env, task, stored, before: await stored() };
}

async function assertNothingSaved(s: Awaited<ReturnType<typeof approvedTask>>, result: Awaited<ReturnType<typeof s.task>>) {
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stderr, UNPROVABLE_BASE);
  assert.doesNotMatch(result.stdout, /Checks passed/u);
  const item = await s.stored();
  assert.equal(item.stage, 'in-progress');
  assert.equal(item.activeRun, undefined);
  assert.deepEqual(item.history, s.before.history);
}

test('refuses an approved exception when the comparison branch is gone before the recheck', async (t) => {
  const s = await approvedTask(t);
  s.fx.git(s.fx.repo, 'branch', '-m', 'main', 'parked');

  await assertNothingSaved(s, await s.task(['run-checks', 'task-1']));

  s.fx.git(s.fx.repo, 'branch', '-m', 'parked', 'main');
  const checked = await s.task(['run-checks', 'task-1']);
  assert.equal(checked.code, 0, checked.stderr + checked.stdout);
  assert.match(checked.stdout, PASSED_WITH_EXCEPTION);
  assert.equal((await s.stored()).stage, 'checks-passed');
});

test('refuses an approved exception when the comparison branch disappears during the recheck', async (t) => {
  const s = await approvedTask(t);

  await assertNothingSaved(s, await s.task(['run-checks', 'task-1'], { ...s.env, PARK_MAIN: '1' }));
  assert.equal(s.fx.git(s.fx.repo, 'branch', '--list', 'main'), '');
});
