import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { defaultDispatchPath } from './core/dispatch-store.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

async function invoke(fx: ReturnType<typeof makeFixture>, argv: readonly string[], input = ''): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliInProcess(['--cwd', fx.repo, '--home', fx.home, ...argv], { cwd: fx.repo, env: fx.env, input });
}

test('task dispatch rejects invalid handoff fields and CLI arguments without mutating state', async (t) => {
  const fx = makeFixture(t);
  const empty = await invoke(fx, ['task', 'dispatch', '--json']);
  assert.equal(empty.code, 0, empty.stderr);
  const value = JSON.parse(empty.stdout) as { repo: string };
  const dispatchPath = defaultDispatchPath(fx.stateDir());
  const rejected = await invoke(fx, ['task', 'dispatch', '--action', '-', '--json'], '{"kind":"handoff","secret":"do-not-echo"}');
  assert.equal(rejected.code, 1);
  assert.equal(rejected.stderr.includes('do-not-echo'), false);
  assert.equal(existsSync(dispatchPath), false);

  const added = await invoke(fx, ['task', 'add', 'Dispatch target', '--change', '--owner', 'worker-b']);
  assert.equal(added.code, 0, added.stderr);
  const store = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
  const first = store.items.find(({ id }) => id === 'task-1');
  assert.ok(first);
  const firstHead = fx.git(first.binding.worktreeRoot, 'rev-parse', 'HEAD');

  const action = (kind: string, fields: Readonly<Record<string, unknown>> = {}) =>
    JSON.stringify({ kind, repo: value.repo, owner: 'dispatcher', generation: 1, ...fields });
  const send = (raw: string, extra: readonly string[] = []) =>
    invoke(fx, ['task', 'dispatch', '--action=-', '--json', ...extra], raw);

  const reservation = action('reserve', {
    requestId: 'request-1',
    taskId: first.id,
    stage: 'implement',
    observedHead: firstHead,
    expiresAt: Date.now() + 60_000,
  });
  const reserved = await send(reservation);
  assert.equal(reserved.code, 0, reserved.stderr);
  const replay = await send(reservation);
  assert.equal(replay.code, 0, replay.stderr);
  const replayOutput = JSON.parse(replay.stdout) as { changed: boolean; state: { generation: number } };
  assert.equal(replayOutput.changed, false);
  assert.equal(replayOutput.state.generation, 1);

  const beforeInvalidActions = readFileSync(dispatchPath);
  const prematureExpiry = await send(action('expire', { requestId: 'request-1' }));
  assert.equal(prematureExpiry.code, 1);
  assert.deepEqual(readFileSync(dispatchPath), beforeInvalidActions);
  for (const raw of [
    action('handoff', { nextOwner: 'worker-c', now: 1 }),
    action('handoff', { nextOwner: 'worker-c', repo: 'wrong-repo' }),
  ]) {
    const result = await send(raw);
    assert.equal(result.code, 1);
    assert.deepEqual(readFileSync(dispatchPath), beforeInvalidActions);
  }
  const extraOption = await send(action('handoff', { nextOwner: 'worker-c' }), ['--merge']);
  assert.equal(extraOption.code, 1);
  assert.deepEqual(readFileSync(dispatchPath), beforeInvalidActions);

  for (const argv of [
    ['task', 'dispatch', '--action=-', '--action', '-'],
    ['task', 'dispatch', 'payload'],
    ['task', 'dispatch', '--merge'],
  ]) {
    const result = await invoke(fx, argv, '{"kind":"handoff"}');
    assert.equal(result.code, 1);
    assert.deepEqual(readFileSync(dispatchPath), beforeInvalidActions);
  }

  const help = await invoke(fx, ['task', '--help']);
  assert.match(help.stdout, /task dispatch \[--action -\] \[--json\]/);
});
