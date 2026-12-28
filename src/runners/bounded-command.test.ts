import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { holdInterrupts, runBounded, type BoundedCommand, type BoundedHost } from './bounded-command.js';
import { killProcessTree, type TreeSystem } from './process-tree.js';

class FakeStream extends EventEmitter {
  destroyed = false;
  destroy(): void { this.destroyed = true; }
}

class FakeChild extends EventEmitter {
  readonly stdin = new FakeStream();
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  pid: number | undefined = 4_242;
  kill(): boolean { return true; }
  unref(): void {}
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

const request: BoundedCommand = { command: 'tool', cwd: '/work', env: {}, timeoutMs: 500, maxBuffer: 8 };

function start(overrides: Partial<BoundedCommand> = {}, child = new FakeChild()) {
  const timers = new Map<number, () => void>();
  const interrupts = new Set<(signal: NodeJS.Signals) => void>();
  const reraised: NodeJS.Signals[] = [];
  let kills = 0;
  const host: BoundedHost = {
    spawn: () => child,
    after: (ms, run) => (timers.set(ms, run), () => { timers.delete(ms); }),
    killTree: () => { kills += 1; },
    onInterrupt: (run) => (interrupts.add(run), () => { interrupts.delete(run); }),
    reraise: (signal) => { reraised.push(signal); },
  };
  const done = runBounded({ ...request, ...overrides }, host);
  const fire = (ms: number): void => {
    const run = timers.get(ms);
    assert.ok(run, `no ${ms}ms timer is pending`);
    timers.delete(ms);
    run();
  };
  return {
    child, done, fire, reraised,
    kills: () => kills,
    interrupt: (signal: NodeJS.Signals) => { for (const run of [...interrupts]) run(signal); },
    assertReleased: () => {
      assert.equal(timers.size, 0);
      assert.equal(interrupts.size, 0);
      for (const event of ['exit', 'close']) assert.equal(child.listenerCount(event), 0);
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        assert.ok(stream.destroyed);
        assert.equal(stream.listenerCount('data') + stream.listenerCount('error'), 0);
      }
      assert.doesNotThrow(() => child.emit('error', new Error('late')));
    },
  };
}

test('a completed command returns its exit code and output, and releases every timer and listener', async () => {
  for (const code of [0, 3]) {
    const run = start();
    const character = Buffer.from('é');
    run.child.stdout.emit('data', character.subarray(0, 1));
    run.child.stdout.emit('data', character.subarray(1));
    run.child.stderr.emit('data', Buffer.from('warn'));
    run.child.end(code);
    assert.deepEqual(await run.done, { exitCode: code, stdout: 'é', stderr: 'warn' });
    assert.equal(run.kills(), 0);
    run.assertReleased();
  }
});

test('a command that exits 0 after its deadline is still a timeout', async () => {
  const run = start();
  run.child.stdout.emit('data', Buffer.from('partial'));
  run.fire(500);
  assert.equal(run.kills(), 1);
  run.child.end(0);
  assert.deepEqual(await run.done, {
    exitCode: null, stopped: 'timeout', failure: 'Timed out after 500ms', stdout: 'partial', stderr: '',
  });
  run.assertReleased();
});

test('a killed command whose pipes stay open settles after the drain limit', async () => {
  const run = start();
  run.fire(500);
  run.child.emit('exit', null, 'SIGKILL');
  run.fire(2_000);
  assert.equal((await run.done).stopped, 'timeout');
  run.assertReleased();
});

test('a pipe held after exit 0 is a timeout, and the reaped process id is never signalled', async () => {
  const run = start();
  run.child.emit('exit', 0, null);
  run.fire(500);
  const { stopped, exitCode } = await run.done;
  assert.deepEqual([stopped, exitCode], ['timeout', null]);
  assert.equal(run.kills(), 0);
  run.assertReleased();
});

test('each stream accepts exactly its limit and stops the command one byte later', async () => {
  const full = start();
  full.child.stdout.emit('data', Buffer.from('12345678'));
  full.child.stderr.emit('data', Buffer.from('12345678'));
  full.child.end(0);
  assert.equal((await full.done).exitCode, 0);

  for (const name of ['stdout', 'stderr'] as const) {
    const run = start();
    run.child[name].emit('data', Buffer.from('12345'));
    run.child[name].emit('data', Buffer.from('67890'));
    run.child[name].emit('data', Buffer.from('more'));
    assert.equal(run.kills(), 1);
    run.child.end(0);
    const result = await run.done;
    assert.equal(result.stopped, 'overflow');
    assert.equal(result.failure, `${name} exceeded 8 bytes`);
    assert.equal(result[name], '12345678');
    run.assertReleased();
  }
});

test('launch errors report only the error code, whether thrown or emitted', async () => {
  const error = Object.assign(new Error('private-value'), { code: 'ENOENT' });
  const expected = { exitCode: null, stopped: 'launch', failure: 'Command could not start (ENOENT)', stdout: '', stderr: '' };
  const run = start({}, Object.assign(new FakeChild(), { pid: undefined }));
  run.child.emit('error', error);
  assert.deepEqual(await run.done, expected);
  assert.equal(run.kills(), 0);
  run.assertReleased();

  const unused = (): never => assert.fail('a command that never started needs no host');
  assert.deepEqual(await runBounded(request, {
    spawn: () => { throw error; }, after: unused, killTree: unused, onInterrupt: unused, reraise: unused,
  }), expected);
});

test('an interrupt kills the command and is raised again once cleanup ends', async () => {
  const run = start();
  run.interrupt('SIGINT');
  assert.equal(run.kills(), 1);
  assert.deepEqual(run.reraised, []);
  run.child.end(0);
  assert.equal((await run.done).stopped, 'interrupt');
  assert.deepEqual(run.reraised, ['SIGINT']);
  run.assertReleased();
});

test('an interrupt during timeout cleanup keeps the timeout and is still raised again', async () => {
  const run = start();
  run.fire(500);
  run.interrupt('SIGTERM');
  run.child.end(null, 'SIGKILL');
  assert.equal((await run.done).stopped, 'timeout');
  assert.equal(run.kills(), 1);
  assert.deepEqual(run.reraised, ['SIGTERM']);
});

test('a command ended by a foreign signal or a broken pipe has no exit code', async () => {
  const signalled = start();
  signalled.child.end(null, 'SIGSEGV');
  assert.deepEqual(await signalled.done, {
    exitCode: null, stopped: 'signal', failure: 'Command ended by SIGSEGV', stdout: '', stderr: '',
  });

  const broken = start();
  broken.child.stdout.emit('error', new Error('read'));
  broken.child.end(0);
  assert.equal((await broken.done).stopped, 'output');
});

test('a deadline beyond the Node timer range is clamped instead of firing at once', async () => {
  const run = start({ timeoutMs: 3_000_000_000 });
  run.fire(2_147_483_647);
  run.child.end(0);
  assert.equal((await run.done).stopped, 'timeout');
});

test('a held host starts nothing until it is prepared, and a failed preparation is a launch failure', async () => {
  const unused = (): never => assert.fail('must not be used');
  const child = new FakeChild();
  let ready = (): void => undefined;
  let spawns = 0;
  const host: BoundedHost = {
    prepare: () => new Promise((resolve) => { ready = resolve; }),
    spawn: () => {
      spawns += 1;
      queueMicrotask(() => { child.end(0); });
      return child;
    },
    after: () => () => undefined, killTree: unused, onInterrupt: () => () => undefined, reraise: unused,
  };
  const held = holdInterrupts(host);
  const done = runBounded(request, held.host);
  await Promise.resolve();
  assert.equal(spawns, 0);
  ready();
  assert.equal((await done).exitCode, 0);
  assert.equal(spawns, 1);
  held.release();

  const error = Object.assign(new Error('private-value'), { code: 'ENOENT' });
  const failed = await runBounded(request, { ...host, spawn: unused, prepare: () => Promise.reject(error) });
  assert.equal(failed.failure, 'Command could not start (ENOENT)');
});

test('the tree kill targets the owned group, or a time-limited taskkill from the system directory', () => {
  const calls: unknown[] = [];
  const leader = { pid: 77, kill: (signal: NodeJS.Signals) => { calls.push(['leader', signal]); return true; } };
  const system = (platform: NodeJS.Platform, systemRoot: string | undefined): TreeSystem => ({
    platform, systemRoot,
    kill: (pid, signal) => { calls.push([pid, signal]); throw new Error('ESRCH'); },
    run: (file, args, options) => { calls.push([file, args, options.timeout, options.env]); },
  });
  killProcessTree(leader, system('linux', undefined));
  assert.deepEqual(calls.splice(0), [[-77, 'SIGKILL'], ['leader', 'SIGKILL']]);

  for (const [root, trusted] of [['D:\\Win', 'D:\\Win'], ['.\\evil', 'C:\\Windows'], [undefined, 'C:\\Windows']] as const) {
    killProcessTree(leader, system('win32', root));
    assert.deepEqual(calls.splice(0), [
      [`${trusted}\\System32\\taskkill.exe`, ['/pid', '77', '/t', '/f'], 5_000, { SystemRoot: trusted }],
      ['leader', 'SIGKILL'],
    ]);
  }
  killProcessTree({ ...leader, pid: undefined }, system('linux', undefined));
  assert.deepEqual(calls, []);
});
