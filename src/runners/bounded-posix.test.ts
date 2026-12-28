import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import test from 'node:test';
import { holdInterrupts, runBounded, type BoundedCommand, type BoundedHost } from './bounded-command.js';
import { spawnOwned, type OwnerProcess } from './bounded-posix.js';

class FakeStream extends EventEmitter {
  destroy(): void {}
}

class FakeOwner extends EventEmitter implements OwnerProcess {
  readonly pid = 77;
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly stdio = [new FakeStream(), null, null, this.stdout, this.stderr];
  readonly sent: object[] = [];
  connected = true;
  disconnects = 0;
  settleSend: (error: Error | null) => void = () => undefined;
  send(message: object, done: (error: Error | null) => void): boolean {
    this.sent.push(message);
    this.settleSend = done;
    return true;
  }
  kill(): never { return assert.fail('the host must not signal the owner'); }
  disconnect(): void {
    assert.ok(this.connected, 'the owner was already released');
    this.connected = false;
    this.disconnects += 1;
  }
  unref(): void {}
  end(code: number | null, signal: NodeJS.Signals | null): void {
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

const request: BoundedCommand = {
  command: 'tool', args: ['one'], cwd: '/work', env: { KEY: 'value' }, timeoutMs: 500, maxBuffer: 64,
};

function start() {
  const owner = new FakeOwner();
  const timers = new Map<number, () => void>();
  const host: BoundedHost = {
    spawn: (command) => spawnOwned(command, () => owner),
    after: (ms, run) => (timers.set(ms, run), () => { timers.delete(ms); }),
    killTree: (child) => { child.kill('SIGKILL'); },
    onInterrupt: () => () => undefined,
    reraise: () => assert.fail('no signal was received'),
  };
  const done = runBounded(request, host);
  const fire = (ms: number): void => {
    const run = timers.get(ms);
    assert.ok(run, `no ${ms}ms timer is pending`);
    run();
  };
  return { owner, done, fire };
}

test('a finished command reclaims its live group once its result and both outputs are complete', async () => {
  const { owner, done } = start();
  assert.deepEqual(owner.sent, [{ command: 'tool', args: ['one'], cwd: resolve('/work'), env: { KEY: 'value' } }]);
  owner.stdout.emit('data', Buffer.from('out'));
  owner.emit('message', { code: 7, signal: null });
  owner.stdout.emit('close');
  owner.stderr.emit('data', Buffer.from('late'));
  assert.equal(owner.disconnects, 0);
  owner.stderr.emit('close');
  assert.equal(owner.disconnects, 1);
  owner.end(null, 'SIGKILL');
  assert.deepEqual(await done, { exitCode: 7, stdout: 'out', stderr: 'late' });
  assert.equal(owner.disconnects, 1);
});

test('ignored standard input is requested only for the command and the owner keeps its own pipe', () => {
  const owner = new FakeOwner();
  const child = spawnOwned({ ...request, stdin: 'ignore' }, () => owner);
  assert.deepEqual(owner.sent, [
    { command: 'tool', args: ['one'], cwd: resolve('/work'), env: { KEY: 'value' }, stdin: 'ignore' },
  ]);
  assert.equal(child.stdin, owner.stdio[0]);
});

test('a command completes exactly once without a native close, whichever of owner exit and last output comes first', () => {
  for (const order of [['stdout', 'stderr', 'exit'], ['exit', 'stdout', 'stderr'], ['stderr', 'exit', 'stdout']] as const) {
    const owner = new FakeOwner();
    const child = spawnOwned(request, () => owner);
    const events: unknown[][] = [];
    child.on('exit', (...result: unknown[]) => { events.push(['exit', ...result]); });
    child.on('close', (...result: unknown[]) => { events.push(['close', ...result]); });
    owner.emit('message', { code: 7, signal: null });
    for (const step of order) {
      assert.equal(events.some(([name]) => name === 'close'), false);
      if (step === 'exit') owner.emit('exit', null, 'SIGKILL');
      else owner[step].emit('close');
    }
    owner.emit('close', null, 'SIGKILL');
    owner.emit('error', new Error('late'));
    owner.settleSend(new Error('late'));
    assert.deepEqual(events, [['exit', null, 'SIGKILL'], ['close', 7, null]]);
    assert.equal(owner.disconnects, 1);
  }
});

test('a missing native close still returns late output, and a lost owner still fails', async () => {
  const finished = start();
  finished.owner.emit('message', { code: 0, signal: null });
  finished.owner.stdout.emit('data', Buffer.from('out'));
  finished.owner.emit('exit', null, 'SIGKILL');
  finished.owner.stderr.emit('close');
  finished.owner.stdout.emit('data', Buffer.from(' tail'));
  finished.owner.stdout.emit('close');
  assert.deepEqual(await finished.done, { exitCode: 0, stdout: 'out tail', stderr: '' });

  const lost = start();
  lost.owner.stdout.emit('close');
  lost.owner.stderr.emit('close');
  lost.owner.emit('exit', 1, null);
  assert.equal((await lost.done).failure, 'Command could not start (unknown error)');
});

test('an output held after the command exits times out, stops the live owner and keeps the output', async () => {
  const { owner, done, fire } = start();
  owner.emit('message', { code: 0, signal: null });
  owner.stdout.emit('data', Buffer.from('held'));
  assert.equal(owner.disconnects, 0);
  fire(500);
  assert.equal(owner.disconnects, 1);
  owner.emit('exit', null, 'SIGKILL');
  owner.stdout.emit('data', Buffer.from(' tail'));
  owner.stdout.emit('close');
  owner.stderr.emit('close');
  owner.emit('close', null, 'SIGKILL');
  assert.deepEqual(await done, {
    exitCode: null, stopped: 'timeout', failure: 'Timed out after 500ms', stdout: 'held tail', stderr: '',
  });
  assert.equal(owner.disconnects, 1);
});

test('a failed request write, a silent owner and a lost channel release the owner at most once', async () => {
  const unsent = start();
  unsent.owner.settleSend(Object.assign(new Error('private-value'), { code: 'EPIPE' }));
  assert.equal(unsent.owner.disconnects, 1);
  unsent.fire(2_000);
  assert.equal((await unsent.done).failure, 'Command could not start (EPIPE)');
  assert.equal(unsent.owner.disconnects, 1);

  const silent = start();
  silent.owner.settleSend(null);
  assert.equal(silent.owner.disconnects, 0);
  silent.fire(500);
  silent.fire(2_000);
  assert.equal((await silent.done).stopped, 'timeout');
  assert.equal(silent.owner.disconnects, 1);

  const cut = start();
  cut.owner.connected = false;
  cut.fire(500);
  cut.owner.end(null, 'SIGKILL');
  assert.equal((await cut.done).stopped, 'timeout');
  assert.equal(cut.owner.disconnects, 0);
});

test('the system host stops a POSIX command through its owner channel and never reads its process ID', () => {
  const owner = new FakeOwner();
  const child = Object.defineProperty(spawnOwned(request, () => owner), 'pid', {
    get: () => assert.fail('the captured process ID was read'),
  });
  const held = holdInterrupts();
  const stop = (): void => {
    if (process.platform === 'win32') child.kill();
    else held.host.killTree(child);
  };
  try {
    stop();
    stop();
  } finally {
    held.release();
  }
  assert.equal(owner.disconnects, 1);
});

test('stopping one command leaves a concurrent command and its owner alone', async () => {
  const stopped = start();
  const sibling = start();
  stopped.fire(500);
  stopped.owner.end(null, 'SIGKILL');
  assert.equal((await stopped.done).stopped, 'timeout');
  assert.equal(sibling.owner.disconnects, 0);
  assert.equal(sibling.owner.connected, true);
  sibling.owner.emit('message', { code: 0, signal: null });
  sibling.owner.end(null, 'SIGKILL');
  assert.equal((await sibling.done).exitCode, 0);
});

test('a command signal, a launch error and a lost owner keep their distinct failures', async () => {
  const signalled = start();
  signalled.owner.emit('message', { code: null, signal: 'SIGSEGV' });
  signalled.owner.end(null, 'SIGKILL');
  assert.equal((await signalled.done).failure, 'Command ended by SIGSEGV');

  const missing = start();
  missing.owner.emit('message', { error: 'ENOENT' });
  assert.equal(missing.owner.disconnects, 1);
  missing.owner.end(null, 'SIGKILL');
  assert.equal((await missing.done).failure, 'Command could not start (ENOENT)');

  const killed = start();
  killed.owner.end(null, 'SIGKILL');
  assert.equal((await killed.done).failure, 'Command ended by SIGKILL');

  const lost = start();
  lost.owner.end(1, null);
  assert.equal((await lost.done).failure, 'Command could not start (unknown error)');
});
