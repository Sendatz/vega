import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolve } from 'node:path';
import test from 'node:test';
import { runBounded, type BoundedCommand, type BoundedHost } from './bounded-command.js';
import { spawnOwned } from './bounded-windows.js';
import { createRequestReader, encodeFrame, type RelayFrame } from './windows-frames.js';

class FakePipe extends EventEmitter {
  readonly written: string[] = [];
  write(line: string): boolean {
    this.written.push(line);
    return true;
  }
  destroy(): void {}
}

class FakeSupervisor extends EventEmitter {
  readonly stdin = new FakePipe();
  readonly stdout = new FakePipe();
  readonly stderr = new FakePipe();
  readonly kills: NodeJS.Signals[] = [];
  readonly pid: number | undefined;
  constructor(pid: number | undefined = undefined) {
    super();
    this.pid = pid;
  }
  kill(signal: NodeJS.Signals): boolean {
    this.kills.push(signal);
    return true;
  }
  unref(): void {}
  send(...frames: RelayFrame[]): void {
    for (const frame of frames) this.stdout.emit('data', Buffer.from(encodeFrame(frame)));
  }
  end(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
  }
}

const hostEnv = { PATH: 'host path', TEMP: 'host temp', TMP: 'host tmp', NODE_OPTIONS: '--private', SECRET: 'private' };
const request: BoundedCommand = {
  command: 'tool', args: ['', 'two words', 'a&b'], cwd: 'work', env: { KEY: 'value' }, timeoutMs: 500, maxBuffer: 64,
};
const ready: RelayFrame = { type: 'ready' };
const output = (channel: 'stdout' | 'stderr', data: Buffer | string): RelayFrame =>
  ({ type: 'output', channel, data: Buffer.from(data) });

function start(supervisor = new FakeSupervisor(77)) {
  const timers = new Map<number, () => void>();
  const host: BoundedHost = {
    spawn: (command) => spawnOwned(command, () => ({ child: supervisor, retireScratch: () => undefined }), hostEnv),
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
  return { supervisor, done, fire };
}

test('a Windows command is sent once, after readiness retires the scratch directory', () => {
  const send = (overrides: Partial<BoundedCommand>) => {
    const supervisor = new FakeSupervisor(77);
    let retired = 0;
    const retireScratch = (): void => {
      assert.deepEqual(supervisor.stdin.written, []);
      retired += 1;
    };
    spawnOwned({ ...request, ...overrides }, () => ({ child: supervisor, retireScratch }), hostEnv);
    assert.equal(retired, 0);
    supervisor.send(ready);
    assert.equal(retired, 1);
    assert.equal(supervisor.stdin.written.length, 1);
    return createRequestReader().push(Buffer.from(supervisor.stdin.written.join('')));
  };
  assert.deepEqual(send({ windowsVerbatimArguments: true }), {
    command: 'tool', args: ['', 'two words', 'a&b'], cwd: resolve('work'), windowsVerbatimArguments: true,
    env: { KEY: 'value', PATH: 'host path', TEMP: 'host temp', TMP: 'host tmp' },
  });
  const env = { Path: 'own path', temp: '', Tmp: 'own tmp', NODE_OPTIONS: '--own' };
  assert.deepEqual(send({ env })?.env, env);
});

test('a Windows result waits for the supervisor to close and keeps its exit code and both outputs', async () => {
  for (const code of [0, 7, 137, 4_294_967_295]) {
    const { supervisor, done } = start();
    const character = Buffer.from('é');
    supervisor.send(
      ready, output('stdout', character.subarray(0, 1)), output('stderr', 'warn'),
      output('stdout', character.subarray(1)), { type: 'exit', code },
    );
    supervisor.end(0);
    assert.deepEqual(await done, { exitCode: code, stdout: 'é', stderr: 'warn' });
    assert.deepEqual(supervisor.kills, []);
  }

  const supervisor = new FakeSupervisor(77);
  const child = spawnOwned(request, () => ({ child: supervisor, retireScratch: () => undefined }), hostEnv);
  const closes: unknown[][] = [];
  child.on('close', (...result: unknown[]) => { closes.push(result); });
  supervisor.send(ready, { type: 'exit', code: 0 });
  supervisor.emit('exit', 0, null);
  assert.deepEqual(closes, []);
  supervisor.emit('close', 0, null);
  assert.deepEqual(closes, [[0, null]]);
});

test('a Windows command signal and launch error keep their distinct failures', async () => {
  const cases: readonly (readonly [RelayFrame, string])[] = [
    [{ type: 'signal', signal: 'SIGTERM' }, 'Command ended by SIGTERM'],
    [{ type: 'error', code: 'ENOENT' }, 'Command could not start (ENOENT)'],
    [{ type: 'error', code: 'private value' }, 'Command could not start (unknown error)'],
    [{ type: 'error', code: null }, 'Command could not start (unknown error)'],
  ];
  for (const [frame, failure] of cases) {
    const { supervisor, done } = start();
    supervisor.send(ready, frame);
    supervisor.end(0);
    assert.equal((await done).failure, failure);
  }
});

test('a Windows supervisor failure is never reported as a command result', async () => {
  const truncated = Buffer.from(encodeFrame({ type: 'exit', code: 0 })).subarray(0, -1);
  const cases: readonly (readonly [string, (supervisor: FakeSupervisor) => void])[] = [
    ['START_125', (job) => { job.end(125); }],
    ['LOST_1', (job) => { job.send(ready, { type: 'exit', code: 0 }); job.end(1); }],
    ['LOST_SIGKILL', (job) => { job.send(ready); job.end(null, 'SIGKILL'); }],
    ['PROTOCOL', (job) => { job.end(0); }],
    ['PROTOCOL', (job) => { job.send(ready); job.end(0); }],
    ['PROTOCOL', (job) => { job.send(ready); job.stdout.emit('data', truncated); job.end(0); }],
    ['PROTOCOL', (job) => { job.stdout.emit('data', Buffer.from('private-value\n')); job.end(1); }],
    ['OUTPUT', (job) => { job.send(ready); job.stdout.emit('error', new Error('private-value')); job.end(1); }],
  ];
  for (const [code, act] of cases) {
    const { supervisor, done } = start();
    supervisor.stderr.emit('data', Buffer.from('private-value'));
    act(supervisor);
    assert.deepEqual(await done, {
      exitCode: null, stopped: 'launch', failure: `Command could not start (WINDOWS_JOB_${code})`, stdout: '', stderr: '',
    });
  }

  const missing = start(new FakeSupervisor());
  missing.supervisor.emit('error', Object.assign(new Error('private-value'), { code: 'ENOENT' }));
  assert.equal((await missing.done).failure, 'Command could not start (WINDOWS_JOB_START_ENOENT)');
  assert.deepEqual(missing.supervisor.kills, []);

  const refuse = (error: Error) => () => spawnOwned(request, () => { throw error; }, hostEnv);
  assert.throws(refuse(Object.assign(new Error('private-value'), { code: 'EACCES' })), { code: 'WINDOWS_JOB_START_EACCES' });
  assert.throws(refuse(new Error('private-value')), { code: 'WINDOWS_JOB_START' });
});

test('a held Windows output times out through its own live supervisor and leaves other runs alone', async () => {
  const held = start();
  const sibling = start();
  for (const { supervisor } of [held, sibling]) supervisor.send(ready, output('stdout', 'held'));
  held.fire(500);
  assert.deepEqual(held.supervisor.kills, ['SIGKILL']);
  held.supervisor.send(output('stdout', ' tail'));
  held.supervisor.end(1);
  assert.deepEqual(await held.done, {
    exitCode: null, stopped: 'timeout', failure: 'Timed out after 500ms', stdout: 'held tail', stderr: '',
  });

  const restarted = start();
  restarted.supervisor.send(ready);
  for (const { supervisor, done } of [sibling, restarted]) {
    supervisor.send({ type: 'exit', code: 0 });
    supervisor.end(0);
    assert.equal((await done).exitCode, 0);
    assert.deepEqual(supervisor.kills, []);
  }

  const reaped = start();
  reaped.supervisor.send(ready);
  reaped.supervisor.emit('exit', 0, null);
  reaped.fire(500);
  assert.equal((await reaped.done).stopped, 'timeout');
  assert.deepEqual(reaped.supervisor.kills, []);
});

test('a Windows command stopped before readiness is never sent, and late errors are harmless', async () => {
  const { supervisor, done, fire } = start();
  fire(500);
  supervisor.send(ready);
  assert.deepEqual(supervisor.stdin.written, []);
  fire(2_000);
  assert.equal((await done).stopped, 'timeout');
  for (const source of [supervisor.stdin, supervisor.stdout, supervisor.stderr, supervisor]) {
    assert.doesNotThrow(() => source.emit('error', new Error('late')));
  }
  assert.doesNotThrow(() => { supervisor.end(1); });
});
