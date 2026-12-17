import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { watch } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultWorkStorePath } from './core/work.js';
import type { WorkActiveRun, WorkItem, WorkStore } from './types.js';
import { makeFixture } from './work-cli.test.fixture.js';

const cli = fileURLToPath(new URL('./cli.js', import.meta.url));
const probe = `const fs = require('node:fs');
const [started, release] = process.argv.slice(2);
fs.writeFileSync(started, 'started\\n');
require('node:test')('value is the base number or this task id', async () => {
  const value = require('./value.js');
  const taskId = require('node:path').basename(started, '.started');
  require('node:assert/strict').ok(value === 0 || value === taskId, 'unexpected value: ' + value);
  if (!fs.existsSync('hold.flag')) return;
  await new Promise((resolve) => {
    const poll = setInterval(() => {
      if (!fs.existsSync(release)) return;
      clearInterval(poll);
      resolve();
    }, 5);
  });
});
`;

type Fixture = ReturnType<typeof makeFixture>;

function readStore(path: string): WorkStore {
  return JSON.parse(readFileSync(path, 'utf8')) as WorkStore;
}

async function waitForFile(path: string): Promise<void> {
  if (existsSync(path)) return;
  const watcher = watch(dirname(path), { signal: AbortSignal.timeout(10_000) });
  if (!existsSync(path)) {
    for await (const event of watcher) {
      if (event.filename !== null && existsSync(path)) break;
    }
  }
  await watcher.return?.(undefined);
}

function startGate(fx: Fixture, id: string) {
  const child = spawn(process.execPath, [cli, '--cwd', fx.repo, '--home', fx.home, 'task', 'run-checks', id], {
    cwd: fx.repo,
    env: fx.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.stdout === null || child.stderr === null) throw new Error('child stdio was not piped');
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
  const done = new Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }>((resolvePromise) => {
    child.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
  });
  return { done };
}

async function prepareTask(fx: Fixture, id: string, hold: boolean) {
  const added = await fx.run(['task', 'add', `Gate ${id}`, '--change', '--expected-result', 'probe passes', '--owner', 'ana']);
  assert.equal(added.code, 0, added.stderr);
  const storePath = defaultWorkStorePath(fx.stateDir());
  const item = readStore(storePath).items.find((entry) => entry.id === id);
  assert.ok(item);
  const started = join(fx.root, `${id}.started`);
  const release = join(fx.root, `${id}.release`);
  const repro = await fx.run([
    'task', 'reproduce', id, '--accept-passing-base', '--', process.execPath, 'probe.js', started, release,
  ]);
  assert.equal(repro.code, 0, `${repro.stdout}\n${repro.stderr}`);
  rmSync(started, { force: true });
  const worktree = item.binding.worktreeRoot;
  writeFileSync(join(worktree, 'value.js'), `module.exports = '${id}';\n`);
  if (hold) writeFileSync(join(worktree, 'hold.flag'), 'hold\n');
  fx.git(worktree, 'add', '.');
  fx.git(worktree, 'commit', '-m', `change ${id}`);
  return { started, release };
}

test('task gates admit one live full gate per shared work store without touching the waiter', async (t) => {
  const fx = makeFixture(t, {
    'probe.js': probe,
    'value.js': 'module.exports = 0;\n',
  });
  const first = await prepareTask(fx, 'task-1', true);
  const second = await prepareTask(fx, 'task-2', false);
  const storePath = defaultWorkStorePath(fx.stateDir());

  const firstRun = startGate(fx, 'task-1');
  await waitForFile(first.started);
  let busyFailure: unknown;
  try {
    const beforeBusy = readFileSync(storePath, 'utf8');
    const busyJson = await fx.run(['task', 'run-checks', 'task-2', '--json']);
    assert.equal(busyJson.code, 1, `${busyJson.stdout}\n${busyJson.stderr}`);
    assert.deepEqual(JSON.parse(busyJson.stdout), {
      status: 'waiting',
      retryable: true,
      reason: 'full-check-capacity',
      blockingTasks: ['task-1'],
    });
    const afterBusyJson = readFileSync(storePath, 'utf8');
    assert.equal(afterBusyJson, beforeBusy);
    const busyAlias = await fx.run(['task', 'gate', 'task-2', '--json']);
    assert.equal(busyAlias.code, 1, `${busyAlias.stdout}\n${busyAlias.stderr}`);
    assert.equal(readFileSync(storePath, 'utf8'), beforeBusy);
    const busyText = await fx.run(['task', 'run-checks', 'task-2']);
    assert.equal(busyText.code, 1, `${busyText.stdout}\n${busyText.stderr}`);
    assert.match(busyText.stdout, /task-1/);
    assert.match(busyText.stdout, /retry/i);
    assert.equal(readFileSync(storePath, 'utf8'), afterBusyJson);
    const waiter = readStore(storePath).items.find((entry) => entry.id === 'task-2');
    assert.ok(waiter);
    assert.equal(waiter.activeRun, undefined);
    assert.equal('lastGate' in waiter, false);
    assert.equal(waiter.history.filter((event) => event.cause === 'gate').length, 0);
    assert.equal(waiter.failedVerdicts, 0);
    assert.equal(existsSync(second.started), false);
  } catch (error) {
    busyFailure = error;
  } finally {
    writeFileSync(first.release, 'release\n');
  }
  const firstResult = await firstRun.done;
  if (busyFailure !== undefined) throw busyFailure;
  assert.equal(firstResult.code, 0, `${firstResult.stdout}\n${firstResult.stderr}`);
  const released = await fx.run(['task', 'run-checks', 'task-2', '--json']);
  assert.equal(released.code, 0, `${released.stdout}\n${released.stderr}`);
  assert.equal(existsSync(second.started), true);

  const originalFirst = readStore(storePath).items.find((entry) => entry.id === 'task-1');
  assert.ok(originalFirst);
  const now = new Date().toISOString();
  const activeRun = (kind: WorkActiveRun['kind'], pid: number): WorkActiveRun => ({ kind, pid, token: 'control', startedAt: now });
  const writeControls = (controls: readonly WorkItem[]) => {
    const store = readStore(storePath);
    const secondItem = store.items.find((entry) => entry.id === 'task-2');
    assert.ok(secondItem);
    writeFileSync(storePath, JSON.stringify({ ...store, items: [...controls, secondItem] }));
  };
  const runWithControls = async (controls: readonly WorkItem[]) => {
    writeControls(controls);
    return fx.run(['task', 'run-checks', 'task-2', '--json']);
  };

  const deadChild = spawn(process.execPath, ['-e', '']);
  await once(deadChild, 'exit');
  if (deadChild.pid === undefined) throw new Error('dead child had no pid');
  const deadPid = deadChild.pid;
  const keeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => { keeper.kill(); });
  if (keeper.pid === undefined) throw new Error('keeper child had no pid');
  const keeperPid = keeper.pid;

  const gateControl = (id: string, pid = keeperPid) => ({ ...originalFirst, id, activeRun: activeRun('gate', pid) }) as WorkItem;
  const capacity = await runWithControls([
    gateControl('w1'),
    gateControl('task-9'),
    gateControl('task-3'),
    gateControl('task-1'),
  ]);
  assert.equal(capacity.code, 1, `${capacity.stdout}\n${capacity.stderr}`);
  assert.deepEqual(JSON.parse(capacity.stdout).blockingTasks, ['task-1', 'task-3', 'task-9']);

  for (const [name, control] of [
    ['dead gate pid', gateControl('task-1', deadPid)],
    ['live repro run', { ...originalFirst, activeRun: activeRun('repro', keeperPid) } as WorkItem],
    ['stopped gate run', {
      ...originalFirst,
      stage: 'stopped',
      stoppedFrom: 'checks-passed',
      stop: { reason: 'user-requested-stop', note: 'control', at: now },
      activeRun: activeRun('gate', keeperPid),
    } as WorkItem],
  ] as const) {
    const result = await runWithControls([control]);
    assert.equal(result.code, 0, `${name}: ${result.stdout}\n${result.stderr}`);
  }
});
