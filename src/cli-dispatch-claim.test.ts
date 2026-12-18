import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { runCliInProcess } from './cli-test-runner.test.fixture.js';
import { defaultDispatchPath } from './core/dispatch-store.js';
import { defaultWorkStorePath, loadWorkStore } from './core/work.js';
import { makeFixture } from './work-cli.test.fixture.js';

const stubRoot = realpathSync(mkdtempSync(join(tmpdir(), 'svega-dispatch-stub-')));
const launchMarker = join(stubRoot, 'unexpected-launch');
const stubBin = join(stubRoot, 'bin');
mkdirSync(stubBin);
writeFileSync(join(stubRoot, 'stub.sh'), `#!/bin/sh\nprintf '%s\\n' "$0" >> ${JSON.stringify(launchMarker)}\nexit 91\n`, { mode: 0o755 });
for (const name of ['gh', 'codex', 'claude', 'gemini', 'cursor']) symlinkSync(join(stubRoot, 'stub.sh'), join(stubBin, name));
process.once('exit', () => rmSync(stubRoot, { recursive: true, force: true }));

async function invoke(fx: ReturnType<typeof makeFixture>, argv: readonly string[], input = ''): Promise<{ code: number; stdout: string; stderr: string }> {
  return runCliInProcess(['--cwd', fx.repo, '--home', fx.home, ...argv], { cwd: fx.repo, env: fx.env, input });
}

test('task dispatch reads without creating state and accepts only stdin actions', async (t) => {
  const fx = makeFixture(t);
  const empty = await invoke(fx, ['task', 'dispatch', '--json']);
  assert.equal(empty.code, 0, empty.stderr);
  const value = JSON.parse(empty.stdout) as { repo: string; state: unknown };
  assert.equal(value.repo.length > 0, true);
  assert.equal(value.state, null);
  const dispatchPath = defaultDispatchPath(fx.stateDir());
  assert.equal(existsSync(dispatchPath), false);

  const rejected = await invoke(fx, ['task', 'dispatch', '--action', '-', '--json'], '{"kind":"handoff","secret":"do-not-echo"}');
  assert.equal(rejected.code, 1);
  assert.equal(rejected.stderr.includes('do-not-echo'), false);
  assert.equal(existsSync(dispatchPath), false);

  const added = await invoke(fx, ['task', 'add', 'Dispatch target', '--change', '--owner', 'worker-b']);
  assert.equal(added.code, 0, added.stderr);
  const addedSecond = await invoke(fx, ['task', 'add', 'Second dispatch target', '--change', '--owner', 'worker-b']);
  assert.equal(addedSecond.code, 0, addedSecond.stderr);
  const store = await loadWorkStore(defaultWorkStorePath(fx.stateDir()));
  const first = store.items.find(({ id }) => id === 'task-1');
  const second = store.items.find(({ id }) => id === 'task-2');
  assert.ok(first);
  assert.ok(second);
  const firstHead = fx.git(first.binding.worktreeRoot, 'rev-parse', 'HEAD');
  const secondHead = fx.git(second.binding.worktreeRoot, 'rev-parse', 'HEAD');
  const workStorePath = defaultWorkStorePath(fx.stateDir());
  const workStoreBytes = readFileSync(workStorePath);
  const worktreesBefore = fx.git(fx.repo, 'worktree', 'list', '--porcelain');
  const worktreeRoots = [fx.repo, first.binding.worktreeRoot, second.binding.worktreeRoot];
  const statusesBefore = worktreeRoots.map((root) => fx.git(root, 'status', '--porcelain', '--untracked-files=all'));
  const headsBefore = worktreeRoots.map((root) => fx.git(root, 'rev-parse', 'HEAD'));
  const branchesBefore = worktreeRoots.map((root) => fx.git(root, 'symbolic-ref', '--short', 'HEAD'));
  const env = { ...fx.env, PATH: `${stubBin}${delimiter}${fx.env.PATH ?? ''}` };
  const run = (argv: readonly string[], input = '') => invoke({ ...fx, env }, argv, input);
  let owner = 'dispatcher';
  let generation = 1;
  const action = (kind: string, fields: Readonly<Record<string, unknown>> = {}, actor = owner, epoch = generation) =>
    JSON.stringify({ kind, repo: value.repo, owner: actor, generation: epoch, ...fields });
  const send = (raw: string, extra: readonly string[] = [], json = true) =>
    run(['task', 'dispatch', '--action=-', ...(json ? ['--json'] : []), ...extra], raw);
  const succeeded = async (result: Promise<{ code: number; stdout: string; stderr: string }>, expectedChanged: boolean) => {
    const response = await result;
    assert.equal(response.code, 0, response.stderr);
    const output = JSON.parse(response.stdout) as { repo: string; changed: boolean; state: { owner: string; generation: number } };
    assert.equal(output.repo, value.repo);
    assert.equal(output.changed, expectedChanged);
    owner = output.state.owner;
    generation = output.state.generation;
    return output;
  };
  const reserve = (requestId: string, taskId: string, observedHead: string, expiresAt = Date.now() + 60_000) =>
    action('reserve', { requestId, taskId, stage: 'implement', observedHead, expiresAt });

  const reservation = reserve('request-1', first.id, firstHead);
  const reserved = await succeeded(send(reservation), true);
  assert.equal(reserved.state.generation, 1);
  const replay = await succeeded(send(reservation), false);
  assert.equal(replay.state.generation, 1);
  const storedReservation = readFileSync(dispatchPath);
  const prematureExpiry = await send(action('expire', { requestId: 'request-1' }));
  assert.equal(prematureExpiry.code, 1);
  assert.deepEqual(readFileSync(dispatchPath), storedReservation);
  await succeeded(send(action('issue', { requestId: 'request-1' })), true);
  await succeeded(send(action('uncertain', { requestId: 'request-1' })), true);
  assert.equal((JSON.parse(readFileSync(dispatchPath, 'utf8')) as { requests: readonly { status: string }[] }).requests[0]?.status, 'unknown');
  await succeeded(send(action('handoff', { nextOwner: 'worker-b' })), true);
  const heldBytes = readFileSync(dispatchPath);
  const stale = await send(action('confirm', { requestId: 'request-1', receipt: 'receipt-1' }, 'dispatcher', 1));
  assert.equal(stale.code, 1);
  assert.deepEqual(readFileSync(dispatchPath), heldBytes);
  const cannotReissue = await send(action('issue', { requestId: 'request-1' }));
  assert.equal(cannotReissue.code, 1);
  assert.deepEqual(readFileSync(dispatchPath), heldBytes);
  const receipt = 'receipt secret 1';
  const confirmed = await send(action('confirm', { requestId: 'request-1', receipt }), [], false);
  assert.equal(confirmed.code, 0, confirmed.stderr);
  assert.equal(confirmed.stdout.includes(receipt), false);
  const completed = await succeeded(send(action('complete', { requestId: 'request-1', receipt })), true);
  assert.equal(completed.state.generation, 2);
  await succeeded(send(reserve('request-2', second.id, secondHead)), true);

  const beforeInvalidActions = readFileSync(dispatchPath);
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

  assert.equal(existsSync(dispatchPath), true);
  const reread = await invoke(fx, ['--json', 'task', 'dispatch']);
  assert.equal(reread.code, 0, reread.stderr);
  const persisted = JSON.parse(reread.stdout) as { state: { generation: number; requests: readonly { requestId: string; status: string; receipt?: string }[] } };
  assert.equal(persisted.state.generation, 2);
  assert.deepEqual(persisted.state.requests.map(({ requestId, status }) => [requestId, status]), [['request-1', 'completed'], ['request-2', 'reserved']]);
  assert.equal(persisted.state.requests[0]?.receipt, receipt);
  const stored = readFileSync(dispatchPath);

  for (const argv of [
    ['task', 'dispatch', '--action=-', '--action', '-'],
    ['task', 'dispatch', 'payload'],
    ['task', 'dispatch', '--merge'],
  ]) {
    const result = await invoke(fx, argv, '{"kind":"handoff"}');
    assert.equal(result.code, 1);
    assert.deepEqual(readFileSync(dispatchPath), stored);
  }
  assert.deepEqual(readFileSync(workStorePath), workStoreBytes);
  assert.deepEqual(worktreeRoots.map((root) => fx.git(root, 'status', '--porcelain', '--untracked-files=all')), statusesBefore);
  assert.deepEqual(worktreeRoots.map((root) => fx.git(root, 'rev-parse', 'HEAD')), headsBefore);
  assert.deepEqual(worktreeRoots.map((root) => fx.git(root, 'symbolic-ref', '--short', 'HEAD')), branchesBefore);
  assert.equal(fx.git(fx.repo, 'worktree', 'list', '--porcelain'), worktreesBefore);
  assert.equal(existsSync(launchMarker), false);
  const help = await invoke(fx, ['task', '--help']);
  assert.match(help.stdout, /task dispatch \[--action -\] \[--json\]/);
});
